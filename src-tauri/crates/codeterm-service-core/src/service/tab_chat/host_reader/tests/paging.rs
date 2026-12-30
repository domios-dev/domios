use super::*;
use crate::agent::{
    chat_types::{MessageBlock, RichMessage},
    provider::{AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery},
};
use crate::service::test_fixture::ServiceFixture;
use std::{path::PathBuf, time::Duration};

struct Provider {
    path: PathBuf,
    stored: bool,
}

impl AgentProvider for Provider {
    fn id(&self) -> &str {
        "page-fixture"
    }
    fn display_name(&self) -> &str {
        "Page fixture"
    }
    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        panic!("a history read cannot launch")
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::FixedDelay {
            duration: Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> TaskDelivery {
        TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        panic!("a history read cannot resume")
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<PathBuf> {
        Some(self.path.clone())
    }
    fn session_jsonl_path(&self, _: &str, _: &str) -> Option<PathBuf> {
        Some(self.path.clone())
    }
    fn agent_runtime(&self) -> Option<codeterm_plugin::agent_runtime::AgentRuntimeCapability> {
        self.stored.then(|| {
            serde_json::from_value(serde_json::json!({
                "storedHistory":true, "runtime":"stdio-jsonrpc",
                "command":{"binary":"never-launched-page-fixture","args":[]},
                "requestMethods":{"initialize":["fixture/initialize"]},"notificationMethods":[]
            }))
            .unwrap()
        })
    }
    fn runtime_stored_history(&self, _: &str, records: &str) -> Result<Vec<ChatMsg>, String> {
        records
            .lines()
            .map(|line| {
                let value: serde_json::Value =
                    serde_json::from_str(line).map_err(|error| error.to_string())?;
                Ok(ChatMsg {
                    id: value["id"].as_str().ok_or("missing id")?.into(),
                    kind: "user".into(),
                    content: "opaque input".into(),
                    ..Default::default()
                })
            })
            .collect()
    }
}

fn fixture(stored: bool) -> (ServiceFixture, String, PathBuf) {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let current = mux.get_tab_mut(&tab).unwrap();
    current.agent_type = Some("page-fixture".into());
    current.agent_session_id = Some("own-session".into());
    current.session_binding_nonce = None;
    let fixture = ServiceFixture::new(mux);
    let path = fixture.temp.path().join("own-source.jsonl");
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(Provider {
            path: path.clone(),
            stored,
        }));
    (fixture, tab, path)
}

#[test]
fn cold_stored_after_an_older_physical_window_cannot_prove_the_source_tail() {
    use std::io::Write;
    let (fixture, tab, path) = fixture(true);
    let mut file = std::fs::File::create(path).unwrap();
    for index in 0..120 {
        writeln!(
            file,
            "{}",
            serde_json::json!({"id":format!("input-{index}"), "padding":"x".repeat(8192)})
        )
        .unwrap();
    }
    drop(file);
    let HostTranscriptRead::Page { page: tail } =
        read(&fixture.service, &tab, "reader", false, None).unwrap()
    else {
        panic!("expected cold owning tail")
    };
    let first = tail.rows.first().unwrap();
    let HostTranscriptPageResult::Page { page: older } = page(
        &fixture.service,
        &tab,
        &tail.epoch,
        &HostTranscriptTarget::Before {
            id: first.id.clone(),
        },
    )
    .unwrap() else {
        panic!("expected older physical window")
    };
    assert!(!older.rows.is_empty());
    assert!(older.rows.last().unwrap().seq < first.seq);
    assert_eq!(older.epoch, tail.epoch);
    let result = page(
        &fixture.service,
        &tab,
        &tail.epoch,
        &HostTranscriptTarget::After {
            id: older.rows.last().unwrap().id.clone(),
        },
    )
    .unwrap();
    assert!(
        matches!(
            result,
            HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::HistoryUnavailable
            }
        ),
        "a remembered window edge is not an authoritative empty forward page"
    );
    let HostTranscriptPageResult::Page { page: actual_end } = page(
        &fixture.service,
        &tab,
        &tail.epoch,
        &HostTranscriptTarget::After {
            id: tail.rows.last().unwrap().id.clone(),
        },
    )
    .unwrap() else {
        panic!("expected certified actual file end")
    };
    assert!(actual_end.rows.is_empty());
    assert_eq!(actual_end.epoch, tail.epoch);
    assert!(engine::for_tab(&tab).is_none());
}

fn message(start: u64, ordinal: u32) -> RichMessage {
    RichMessage {
        role: "user".into(),
        record_start: Some(start),
        record_row: ordinal,
        blocks: vec![MessageBlock {
            kind: "text".into(),
            data: serde_json::json!({"text":format!("input-{start}-{ordinal}")}),
        }],
        ..Default::default()
    }
}

#[test]
fn a_partially_evicted_record_reports_a_gap_before_its_first_retained_member() {
    use crate::service::tab_chat::registry::SourceObservation;
    use crate::service::tab_chat::tailer::SourceRange;
    let (fixture, tab, path) = fixture(false);
    std::fs::write(&path, "{}\n".repeat(9000)).unwrap();
    let SourceObservation::Present {
        incarnation: Some(incarnation),
        ..
    } = fixture
        .service
        .chat_registry
        .jsonl_source(&tab)
        .observe("own-session", &path, None, 0)
    else {
        panic!("expected file incarnation")
    };
    let cut = host::cut(&fixture.service, &tab);
    let initial = host::seed_sourced(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &[message(0, 0), message(0, 1), message(0, 2)],
        &SourceRange {
            start_offset: 0,
            offset: 3,
            incarnation: Some(incarnation.clone()),
        },
        HostTranscriptOlder::Complete,
        &cut,
    )
    .unwrap();
    let padding: Vec<_> = (1..8192).map(|index| message(index * 3, 0)).collect();
    host::publish_sourced(
        &fixture.service,
        &tab,
        "own-session",
        None,
        &padding,
        &SourceRange {
            start_offset: 3,
            offset: 8192 * 3,
            incarnation: Some(incarnation),
        },
    )
    .unwrap();
    let (_, Some(first_seq), _) =
        host::reader::boundary(&fixture.service, &tab, "own-session", None, None).unwrap()
    else {
        panic!("expected retained source boundary")
    };
    assert_eq!(
        first_seq, 2,
        "real row retention cuts inside the original record"
    );
    let original = crate::service::tab_chat::rich_to_chat_msgs_at(
        &message(0, 2),
        crate::service::tab_chat::RowOrigin::at(0, 0),
    );
    let result = page(
        &fixture.service,
        &tab,
        &initial.epoch,
        &HostTranscriptTarget::Before {
            id: original[0].id.clone(),
        },
    )
    .unwrap();
    assert!(
        matches!(
            result,
            HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::HistoryUnavailable
            }
        ),
        "earlier members cannot be silently skipped by an exclusive record-start cut"
    );
    assert!(engine::for_tab(&tab).is_none());
}

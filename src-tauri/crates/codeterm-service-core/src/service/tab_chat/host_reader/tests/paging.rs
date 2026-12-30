use super::*;
use crate::agent::{
    chat_types::{MessageBlock, RichMessage, SessionDelta},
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
            .filter(|line| !line.contains("\"visible\":false"))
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
    fn parse_session_delta_bounded(
        &self,
        path: &std::path::Path,
        from: u64,
        budget: u64,
    ) -> Option<SessionDelta> {
        let chunk = codeterm_plugin::jsonl_window::read_records_from(path, from, budget).ok()?;
        let mut start = from;
        let mut messages = Vec::new();
        for line in chunk.bytes.split_inclusive(|byte| *byte == b'\n') {
            let value: serde_json::Value = serde_json::from_slice(line).ok()?;
            for ordinal in 0..value["rows"].as_u64()? {
                messages.push(message(start, ordinal as u32));
            }
            start += line.len() as u64;
        }
        Some(SessionDelta {
            new_offset: chunk.new_offset,
            messages,
        })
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
fn cold_stored_pages_recover_the_tail_after_three_windows_and_client_retention() {
    use std::io::Write;
    let (fixture, tab, path) = fixture(true);
    let mut file = std::fs::File::create(path).unwrap();
    let expected: Vec<_> = (0..1000)
        .filter(|index| !(300..460).contains(index))
        .map(|index| format!("input-{index}"))
        .collect();
    for index in 0..1000 {
        writeln!(file, "{}", serde_json::json!({"id":format!("input-{index}"), "padding":"x".repeat(2048), "visible":!(300..460).contains(&index)})).unwrap();
    }
    drop(file);
    let HostTranscriptRead::Page { page: tail } =
        read(&fixture.service, &tab, "reader", false, None).unwrap()
    else {
        panic!("expected cold owning tail")
    };
    let epoch = tail.epoch.clone();
    let mut up = tail.rows.clone();
    let mut oldest = tail;
    let mut windows = 1;
    for _ in 0..128 {
        if oldest.older == HostTranscriptOlder::Complete {
            break;
        }
        let HostTranscriptPageResult::Page { page: older } = page(
            &fixture.service,
            &tab,
            &epoch,
            &HostTranscriptTarget::Before {
                id: up[0].id.clone(),
            },
        )
        .unwrap() else {
            panic!("expected older physical window")
        };
        assert_eq!(older.epoch, epoch);
        assert!(
            !older.rows.is_empty(),
            "empty physical projections must advance to a known canonical row"
        );
        assert!(older.rows.last().unwrap().seq < up[0].seq);
        up.splice(0..0, older.rows.iter().cloned());
        oldest = older;
        windows += 1;
    }
    assert!(windows >= 3);
    assert_eq!(oldest.older, HostTranscriptOlder::Complete);
    assert_eq!(
        up.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
        expected
    );
    drop(up);
    let retained = oldest.rows;
    let around_id = retained[0].id.clone();
    let HostTranscriptPageResult::Page { page: around } = page(
        &fixture.service,
        &tab,
        &epoch,
        &HostTranscriptTarget::Around {
            id: around_id.clone(),
        },
    )
    .unwrap() else {
        panic!("expected known around window")
    };
    assert!(around.rows.iter().any(|row| row.id == around_id));
    let mut seen: Vec<_> = retained.iter().map(|row| row.id.clone()).collect();
    let mut last = retained.last().unwrap().clone();
    let mut reached_tail = false;
    for _ in 0..128 {
        let HostTranscriptPageResult::Page { page: newer } = page(
            &fixture.service,
            &tab,
            &epoch,
            &HostTranscriptTarget::After {
                id: last.id.clone(),
            },
        )
        .unwrap() else {
            panic!("known physical neighbours must be readable after client retention")
        };
        assert_eq!(newer.epoch, epoch);
        if newer.rows.is_empty() {
            reached_tail = true;
            break;
        }
        assert!(newer.rows[0].seq > last.seq);
        seen.extend(newer.rows.iter().map(|row| row.id.clone()));
        last = newer.rows.last().unwrap().clone();
    }
    assert!(
        reached_tail,
        "the walk must reach the actual frozen source tail"
    );
    assert_eq!(
        seen, expected,
        "every canonical row returns once and in source order"
    );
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
fn whole_record_retention_reads_back_every_projected_member_once() {
    use crate::service::tab_chat::registry::SourceObservation;
    use crate::service::tab_chat::tailer::SourceRange;
    for (members, later_records) in [(3_u32, 8191_u64), (500, 7694), (500, 16384)] {
        let (fixture, tab, path) = fixture(false);
        let first_record = format!("{{\"rows\":{members}}}\n");
        let later_record = "{\"rows\":1}\n";
        let first_bytes = first_record.len() as u64;
        let record_bytes = later_record.len() as u64;
        std::fs::write(
            &path,
            format!(
                "{first_record}{}",
                later_record.repeat(later_records as usize)
            ),
        )
        .unwrap();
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
        let original: Vec<_> = (0..members).map(|ordinal| message(0, ordinal)).collect();
        let initial = host::seed_sourced(
            &fixture.service,
            &tab,
            "own-session",
            None,
            &original,
            &SourceRange {
                start_offset: 0,
                offset: first_bytes,
                incarnation: Some(incarnation.clone()),
            },
            HostTranscriptOlder::Complete,
            &cut,
        )
        .unwrap();
        let padding: Vec<_> = (1..=later_records)
            .map(|index| message(first_bytes + (index - 1) * record_bytes, 0))
            .collect();
        let expected: Vec<_> = original
            .iter()
            .chain(&padding)
            .flat_map(|row| {
                crate::service::tab_chat::rich_to_chat_msgs_at(
                    row,
                    crate::service::tab_chat::RowOrigin::at(row.record_start.unwrap(), 0),
                )
            })
            .map(|row| row.id)
            .collect();
        host::publish_sourced(
            &fixture.service,
            &tab,
            "own-session",
            None,
            &padding,
            &SourceRange {
                start_offset: first_bytes,
                offset: first_bytes + later_records * record_bytes,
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
            first_seq,
            ((first_bytes + later_records.saturating_sub(8192) * record_bytes) * 1024) as i64,
            "row retention drops the entire three-member record"
        );
        let Some(HostTranscriptRead::Page { page: tail }) =
            host::reader::read(&fixture.service, &tab, "own-session", None, None).unwrap()
        else {
            panic!("expected retained tail")
        };
        let mut rows = tail.rows;
        let mut older = tail.older;
        for _ in 0..128 {
            if older == HostTranscriptOlder::Complete {
                break;
            }
            let HostTranscriptPageResult::Page { page: previous } = page(
                &fixture.service,
                &tab,
                &initial.epoch,
                &HostTranscriptTarget::Before {
                    id: rows[0].id.clone(),
                },
            )
            .unwrap() else {
                panic!("a whole evicted record must be recoverable")
            };
            assert_eq!(previous.epoch, initial.epoch);
            assert!(!previous.rows.is_empty());
            assert!(previous.rows.len() <= 200);
            assert!(previous.rows.last().unwrap().seq < rows[0].seq);
            older = previous.older;
            rows.splice(0..0, previous.rows);
        }
        assert_eq!(older, HostTranscriptOlder::Complete);
        assert_eq!(
            rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
            expected,
            "the walk returns every member once without a hole at the retention boundary"
        );
        assert!(engine::for_tab(&tab).is_none());
    }
}

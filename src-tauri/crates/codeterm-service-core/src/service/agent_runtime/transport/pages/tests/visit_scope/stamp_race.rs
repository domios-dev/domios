use crate::agent::{
    chat_types::ChatMsg,
    provider::{AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery},
};
use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
use crate::service::{tab_chat::host_reader, test_fixture::ServiceFixture};
use codeterm_plugin::agent_runtime::AgentRuntimeCapability;
use codeterm_types::host_transcript::{HostTranscriptPage, HostTranscriptRead};
use parking_lot::Mutex;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

struct EditingProvider {
    path: PathBuf,
    edits: Mutex<VecDeque<String>>,
    projections: Arc<AtomicUsize>,
}

impl AgentProvider for EditingProvider {
    fn id(&self) -> &str {
        "stamp-race-fixture"
    }
    fn display_name(&self) -> &str {
        "Stamp race fixture"
    }
    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        panic!("a stored read cannot launch")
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
        panic!("a stored read cannot resume")
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<PathBuf> {
        Some(self.path.clone())
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(
            serde_json::from_value(serde_json::json!({
                "storedHistory":true,"runtime":"stdio-jsonrpc",
                "command":{"binary":"never-launched-stamp-fixture","args":[]},
                "requestMethods":{"initialize":["fixture/initialize"]},"notificationMethods":[]
            }))
            .unwrap(),
        )
    }
    fn runtime_stored_history(&self, _: &str, records: &str) -> Result<Vec<ChatMsg>, String> {
        self.projections.fetch_add(1, Ordering::SeqCst);
        let rows: Vec<ChatMsg> = records
            .lines()
            .map(|line| {
                let value: serde_json::Value =
                    serde_json::from_str(line).map_err(|error| error.to_string())?;
                Ok(ChatMsg {
                    id: value["id"].as_str().unwrap().into(),
                    kind: "user".into(),
                    content: value["content"].as_str().unwrap().into(),
                    ..Default::default()
                })
            })
            .collect::<Result<_, String>>()?;
        if let Some(next) = self.edits.lock().pop_front() {
            let modified = std::fs::metadata(&self.path).unwrap().modified().unwrap();
            assert_eq!(
                std::fs::metadata(&self.path).unwrap().len(),
                next.len() as u64
            );
            std::fs::write(&self.path, next).unwrap();
            std::fs::OpenOptions::new()
                .write(true)
                .open(&self.path)
                .unwrap()
                .set_times(
                    std::fs::FileTimes::new().set_modified(modified + Duration::from_secs(2)),
                )
                .unwrap();
        }
        Ok(rows)
    }
}

fn contents(middle: &str) -> String {
    [
        serde_json::json!({"id":"first","content":"x".repeat(4096)}),
        serde_json::json!({"id":"middle","content":middle}),
        serde_json::json!({"id":"last","content":"z".repeat(4096)}),
    ]
    .into_iter()
    .map(|value| format!("{value}\n"))
    .collect()
}

fn attach(fixture: &ServiceFixture, tab: &str) -> HostTranscriptPage {
    let HostTranscriptRead::Page { page } =
        host_reader::read(&fixture.service, tab, "stamp-reader", false, None).unwrap()
    else {
        panic!("a changing stopped file must still attach")
    };
    page
}

fn middle(page: &HostTranscriptPage) -> &str {
    &page
        .rows
        .iter()
        .find(|row| row.id == "middle")
        .unwrap()
        .content
}

#[test]
fn a_projection_race_retries_once_and_keeps_the_old_stamp_if_changes_continue() {
    for edit_count in [1, 2] {
        let (mut mux, tab) = MultiplexerState::new();
        {
            let target = mux.get_tab_mut(&tab).unwrap();
            target.agent_type = Some("stamp-race-fixture".into());
            target.agent_session_id = Some("own-session".into());
            target.session_binding_nonce = Some("own-binding".into());
            target.backing = TabBacking::ChatBackend {
                plugin_id: "stamp-race-fixture".into(),
                session_id: "own-session".into(),
            };
        }
        let fixture = ServiceFixture::new(mux);
        let path = fixture.temp.path().join("source.jsonl");
        std::fs::write(&path, contents("0000")).unwrap();
        let projections = Arc::new(AtomicUsize::new(0));
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(EditingProvider {
                path,
                edits: Mutex::new(
                    [contents("1111"), contents("2222")]
                        .into_iter()
                        .take(edit_count)
                        .collect(),
                ),
                projections: projections.clone(),
            }));
        let first = attach(&fixture, &tab);
        assert_eq!(middle(&first), "1111");
        assert_eq!(projections.load(Ordering::SeqCst), 2);
        let next = attach(&fixture, &tab);
        if edit_count == 1 {
            assert_eq!(next.epoch, first.epoch);
            assert_eq!(middle(&next), "1111");
            assert_eq!(projections.load(Ordering::SeqCst), 2);
        } else {
            assert_ne!(next.epoch, first.epoch);
            assert_eq!(middle(&next), "2222");
            assert_eq!(projections.load(Ordering::SeqCst), 3);
        }
        let stable = attach(&fixture, &tab);
        assert_eq!(stable.epoch, next.epoch);
        assert_eq!(stable.rows, next.rows);
        assert_eq!(
            projections.load(Ordering::SeqCst),
            if edit_count == 1 { 2 } else { 3 }
        );
    }
}

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::tab_chat::{host_pty_transcript, host_reader, session_window, structured_sink};
use codeterm_types::host_transcript::HostTranscriptRead;
use std::io::Write;
use std::sync::mpsc;

pub(super) const PROVIDER_ID: &str = "fixture";

struct StreamBatch {
    rows: Vec<crate::agent::chat_types::ChatMsg>,
    start: u64,
    end: u64,
}

// Silent byte progress belongs to the tailer; the window receives canonical row changes only.
struct StreamCollector {
    sink: Arc<dyn DeltaSink>,
    batches: mpsc::Sender<StreamBatch>,
}

impl DeltaSink for StreamCollector {
    fn emit(&self, tab: &str, messages: Vec<RichMessage>, start: u64, end: u64) {
        let batch = StreamBatch {
            rows: super::super::rich_rows_to_chat_msgs(&messages, start),
            start,
            end,
        };
        self.sink.emit(tab, messages, start, end);
        let _ = self.batches.send(batch);
    }

    fn emit_sourced(
        &self,
        tab: &str,
        messages: Vec<RichMessage>,
        range: super::super::tailer::SourceRange,
    ) {
        let batch = StreamBatch {
            rows: super::super::rich_rows_to_chat_msgs(&messages, range.start_offset),
            start: range.start_offset,
            end: range.offset,
        };
        self.sink.emit_sourced(tab, messages, range);
        let _ = self.batches.send(batch);
    }
}

pub(super) fn registry_with_provider_at(path: &std::path::Path) -> Arc<AgentRegistry> {
    let registry = AgentRegistry::new();
    registry.register_provider(Box::new(provider_at(path)));
    Arc::new(registry)
}

fn provider_at(path: &std::path::Path) -> crate::plugin::js_runtime::JsProvider {
    let manifest = serde_json::from_value(serde_json::json!({
        "id": PROVIDER_ID,
        "version": "0.1.0",
        "displayName": "Fixture",
        "capabilities": {"recordSources": {"sessionTranscript": {
            "format": "jsonl",
            "filter": {"type": {"path": ["type"], "in": ["user", "assistant"]}}
        }}}
    }))
    .unwrap();
    let source = format!(
        r#"module.exports = {{
            sessionJsonlPath() {{ return {}; }},
            parseSessionRecords(records, meta) {{
                return {{
                    new_offset: meta.newOffset,
                    messages: records.map(record => ({{
                        role: record.value.type,
                        uuid: record.value.uuid,
                        recordIndex: record.row,
                        blocks: [{{kind: "text", data: {{text: record.value.message.content}}}}]
                    }}))
                }};
            }}
        }};"#,
        serde_json::json!(path.to_string_lossy())
    );
    let vm = crate::plugin::js_runtime::PluginVm::from_source(PROVIDER_ID, source).unwrap();
    crate::plugin::js_runtime::JsProvider::new(manifest, Arc::new(vm))
}

fn assert_published(
    fixture: &crate::service::test_fixture::ServiceFixture,
    tab: &str,
    content: &str,
) {
    let Some(HostTranscriptRead::Page { page }) =
        host_pty_transcript::read(&fixture.service, tab, None, None)
    else {
        panic!("the live row must have an authoritative owner")
    };
    assert!(page.rows.iter().any(|row| row.content == content));
    let event_name = format!("tab-chat-msg-{tab}");
    let events = fixture.ui.0.lock();
    assert!(events.iter().any(|(name, value)| name == &event_name
        && value["transcript_change"]["upserts"]
            .as_array()
            .is_some_and(|rows| rows
                .iter()
                .any(|row| row["content"].as_str() == Some(content)))));
    assert!(events
        .iter()
        .filter(|(name, _)| name == &event_name)
        .all(|(_, value)| value.get("start_offset").is_none()
            && value.get("offset").is_none()
            && value.get("messages").is_none()));
}

pub(super) fn append(path: &std::path::Path, bytes: &[u8]) -> u64 {
    let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
    file.write_all(bytes).unwrap();
    file.flush().unwrap();
    file.metadata().unwrap().len()
}

#[test]
fn bounded_large_session_streams_silent_ranges_and_rows_after_reload() {
    session_streams_silent_ranges_and_rows_after_reload(true);
}

#[test]
fn small_session_streams_silent_ranges_and_rows_after_reload() {
    session_streams_silent_ranges_and_rows_after_reload(false);
}

fn session_streams_silent_ranges_and_rows_after_reload(large: bool) {
    let root = TempDir::new().unwrap();
    let directory = root.path().join("-proj-large-session");
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("large-session.jsonl");
    let blob = if large {
        format!(
            "{{\"type\":\"api-request-blob\",\"data\":\"{}\"}}\n",
            "x".repeat(1_300_000)
        )
    } else {
        [
            "attachment",
            "api-request-blob",
            "api-request",
            "mode",
            "permission-mode",
            "atis-latch",
            "last-prompt",
            "ai-title",
            "queue-operation",
            "file-history-snapshot",
            "tools-used",
        ]
        .iter()
        .map(|kind| format!("{{\"type\":\"{kind}\"}}\n"))
        .collect::<String>()
    };
    let history = b"{\"type\":\"user\",\"uuid\":\"history\",\"message\":{\"role\":\"user\",\"content\":\"snapshot row\"}}\n";
    let mut file = std::fs::File::create(&path).unwrap();
    let history_blobs = if large { 16 } else { 1 };
    for _ in 0..history_blobs {
        file.write_all(blob.as_bytes()).unwrap();
    }
    file.write_all(history).unwrap();
    file.flush().unwrap();
    drop(file);

    let (mut mux, tab) = MultiplexerState::new();
    {
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some(PROVIDER_ID.into());
        target.agent_session_id = Some("large-session".into());
        target.session_binding_nonce = Some("stream-binding".into());
        target.reported_session_binding_nonce = Some("stream-binding".into());
        target.cwd = Some("/proj/large-session".into());
    }
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let registry = fixture.service.agent_registry.clone();
    registry.register_provider(Box::new(provider_at(&path)));
    let snapshot = session_window::try_snapshot(&registry, PROVIDER_ID, &path).unwrap();
    if large {
        assert!(snapshot.total > 20_000_000);
        assert!(snapshot.start_offset > 0);
    } else {
        assert!(snapshot.total < 1024);
        assert_eq!(snapshot.start_offset, blob.len() as u64);
    }
    assert_eq!(snapshot.end_offset, snapshot.total);
    assert_eq!(snapshot.messages.len(), 1);
    assert_eq!(snapshot.messages[0].content, "snapshot row");

    let HostTranscriptRead::Page { page: initial } =
        host_reader::read(&fixture.service, &tab, "snapshot", false, None).unwrap()
    else {
        panic!("the initial current transcript must attach")
    };
    assert!(initial.rows.iter().any(|row| row.content == "snapshot row"));
    let (sent, received) = mpsc::channel();
    let sink = Arc::new(StreamCollector {
        sink: structured_sink::make_flatten_sink(
            fixture.service.lifecycle_journal.clone(),
            &fixture.service,
            fixture.service.mux.clone(),
            snapshot.messages.len(),
            Some("large-session".into()),
            Some("stream-binding".into()),
            None,
        ),
        batches: sent,
    });
    let target = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
    let source = fixture
        .service
        .chat_registry
        .bind_current(&fixture.service, &target, "large-session", &path)
        .unwrap();
    let handle = super::super::tailer::spawn_sourced_tailer(
        TailConfig {
            tab_id: tab.clone(),
            provider_id: PROVIDER_ID.into(),
            cwd: "/proj/large-session".into(),
            session_id: "large-session".into(),
            start_offset: snapshot.end_offset,
        },
        Some(source),
        registry.clone(),
        sink,
    );
    let chats = fixture.service.chat_registry.clone();
    assert!(chats.insert_current(
        &fixture.service,
        &target,
        "large-session".into(),
        Some("stream-binding".into()),
        "first".into(),
        handle
    ));

    let mut silent = Vec::new();
    for _ in 0..9 {
        silent.extend_from_slice(blob.as_bytes());
    }
    let silent_end = append(&path, &silent);
    let mut committed = snapshot.end_offset;
    while committed < silent_end {
        let event = received.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(event.start, committed);
        assert!(event.rows.is_empty());
        let next = event.end;
        assert!(next > committed && next <= silent_end);
        committed = next;
    }
    let reply = b"{\"type\":\"assistant\",\"uuid\":\"reply\",\"message\":{\"role\":\"assistant\",\"content\":\"live reply\"}}\n";
    let reply_end = append(&path, reply);
    let event = received.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(event.start, silent_end);
    assert_eq!(event.end, reply_end);
    assert_eq!(event.rows[0].content, "live reply");
    assert_published(&fixture, &tab, "live reply");

    chats.stop(&tab, "first");
    let detached = b"{\"type\":\"user\",\"uuid\":\"detached\",\"message\":{\"role\":\"user\",\"content\":\"while detached\"}}\n";
    let detached_end = append(&path, detached);
    let event = received.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(event.start, reply_end);
    assert_eq!(event.end, detached_end);
    assert_eq!(event.rows[0].content, "while detached");
    assert_published(&fixture, &tab, "while detached");
    let reload = session_window::try_snapshot(&registry, PROVIDER_ID, &path).unwrap();
    assert_eq!(reload.end_offset, detached_end);
    assert!(reload
        .messages
        .iter()
        .any(|row| row.content == "live reply"));
    assert!(reload
        .messages
        .iter()
        .any(|row| row.content == "while detached"));
    assert!(chats.acquire_current(
        &fixture.service,
        &target,
        "large-session",
        Some("stream-binding"),
        "reload"
    ));
    let next = b"{\"type\":\"assistant\",\"uuid\":\"after-reload\",\"message\":{\"role\":\"assistant\",\"content\":\"after reload\"}}\n";
    let next_end = append(&path, next);
    let event = received.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(event.start, detached_end);
    assert_eq!(event.end, next_end);
    assert_eq!(event.rows[0].content, "after reload");
    assert_published(&fixture, &tab, "after reload");
    chats.shutdown_tab(&tab);
}

#[test]
fn acquire_wakes_retained_event_tailer_without_a_file_event() {
    let registry = ChatRegistry::default();
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = stop.clone();
    let (wake, events) = mpsc::sync_channel(1);
    let (observed, observation) = mpsc::channel();
    let handle = super::super::tailer::TailerHandle::event_driven(
        stop,
        Arc::new(std::sync::atomic::AtomicU64::new(42)),
        std::thread::spawn(move || {
            while events.recv().is_ok() {
                if worker_stop.load(Ordering::Acquire) {
                    return;
                }
                observed.send(()).unwrap();
            }
        }),
        wake,
    );
    assert!(registry.insert("tab".into(), "session".into(), None, "old".into(), handle));
    registry.stop("tab", "old");
    assert!(registry.acquire("tab", "session", None, "reload"));
    observation.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(registry.current_offset("tab"), Some(42));
    registry.shutdown_tab("tab");
}

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use codeterm_plugin::agent_runtime::AgentRuntimeCapability;
use codeterm_service_core::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use codeterm_service_core::agent::provider::{
    AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery,
};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::{
    ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport, ExitedChatBinding,
    ProviderSessionVisit, TabBacking,
};
use codeterm_service_core::service::tab_chat::results::ChatOffsetKind;
use codeterm_service_core::service::tab_chat::runtime_stored::INITIAL_MIN_ROWS;
use codeterm_service_core::service::tab_chat::{
    history_gap, registry, session_record_digest, session_segments, tab_chat_snapshot,
};
use codeterm_service_core::service::test_fixture::ServiceFixture;
use codeterm_types::agent::delivery::SourceRecord;

use super::super::{
    chat_backfill_core, chat_start_core, chat_start_core_remote, chat_start_core_with_follow,
};

struct SyntheticRuntimeProvider {
    id: &'static str,
}

impl AgentProvider for SyntheticRuntimeProvider {
    fn id(&self) -> &str {
        self.id
    }

    fn display_name(&self) -> &str {
        self.id
    }

    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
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

    fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        Some(Path::new(cwd).join(format!("{}-{session}.jsonl", self.id)))
    }

    fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.session_file_path(cwd, session)
    }

    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }

    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }

    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(
            serde_json::from_value(serde_json::json!({
                "storedHistory": true,
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "fixture-runtime", "args": [] },
                "requestMethods": { "initialize": ["fixture/initialize"] },
                "notificationMethods": []
            }))
            .unwrap(),
        )
    }

    fn runtime_stored_history_available(&self, cwd: &str, session: &str) -> bool {
        self.session_file_path(cwd, session)
            .is_some_and(|path| path.is_file())
    }

    fn runtime_stored_history(
        &self,
        _session: &str,
        records: &str,
    ) -> Result<Vec<ChatMsg>, String> {
        let mut out = Vec::new();
        for (index, line) in records.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            let record: serde_json::Value =
                serde_json::from_str(line).map_err(|error| error.to_string())?;
            let id = record["uuid"].as_str().unwrap_or("row").to_owned();
            let role = record["role"].as_str().unwrap_or("user").to_owned();
            let text = record["text"].as_str().unwrap_or("").to_owned();
            let offset = record["offset"].as_u64().unwrap_or(0);
            out.push(ChatMsg {
                id,
                kind: role,
                content: text,
                seq: index as i64,
                source_record: Some(SourceRecord::Jsonl {
                    incarnation: String::new(),
                    record_start: offset,
                    record_row: 0,
                }),
                ..Default::default()
            });
        }
        Ok(out)
    }
}

fn write_runtime_jsonl(path: &Path, prefix: &str, count: usize, pad_len: usize) -> Vec<u64> {
    let mut body = String::new();
    let mut offsets = Vec::with_capacity(count);
    let pad = "x".repeat(pad_len);
    for index in 0..count {
        let offset = body.len() as u64;
        offsets.push(offset);
        let id = format!("{prefix}-{index:04}");
        let role = if index % 2 == 0 { "user" } else { "assistant" };
        body.push_str(&format!(
            "{}\n",
            serde_json::json!({
                "uuid": id,
                "role": role,
                "text": id,
                "offset": offset,
                "pad": pad
            })
        ));
    }
    std::fs::write(path, body).unwrap();
    offsets
}

fn conversation_texts(rows: &[ChatMsg]) -> Vec<String> {
    rows.iter()
        .filter(|row| row.system_subtype.is_none())
        .map(|row| row.content.clone())
        .collect()
}

fn make_runtime_service(
    cwd: &str,
) -> (
    ServiceFixture,
    Arc<codeterm_service_core::service::ServiceContext>,
    String,
) {
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some(cwd.into());
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(SyntheticRuntimeProvider { id: "claude-rt" }));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(SyntheticRuntimeProvider { id: "codex-rt" }));
    let svc = Arc::new(fixture.service.clone());
    (fixture, svc, tab_id)
}

fn runtime_visit(
    svc: &codeterm_service_core::service::ServiceContext,
    provider: &str,
    cwd: &str,
    session_id: &str,
    visit_id: &str,
    tab_id: &str,
    end_offset: u64,
    end_record_start: u64,
) -> ContextEpochArchive {
    let path = Path::new(cwd).join(format!("{provider}-{session_id}.jsonl"));
    let durable = registry::durable_file_identity(&path)
        .unwrap()
        .into_string();
    let end_record = SourceRecord::Jsonl {
        incarnation: durable.clone(),
        record_start: end_record_start,
        record_row: 0,
    };
    let end_digest = session_record_digest(svc, provider, cwd, session_id, &end_record)
        .unwrap()
        .unwrap();
    ContextEpochArchive {
        provider: provider.into(),
        cwd: cwd.into(),
        session_id: session_id.into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: visit_id.into(),
            tab_id: tab_id.into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after: None,
            end_at: Some(end_record),
            end_offset: Some(end_offset),
            start_digest: None,
            end_digest: Some(end_digest),
            source_identity: Some(durable),
        }),
        empty: false,
    }
}

#[test]
fn switch_gap_after_runtime_unload_serves_stored_history_for_snapshot_start_and_paging() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-rt-claude-s1.jsonl");
    let codex_path = root.path().join("codex-rt-codex-s1.jsonl");

    let claude_offsets = write_runtime_jsonl(&claude_path, "claude", 420, 4000);
    let codex_offsets = write_runtime_jsonl(&codex_path, "codex", 4, 32);
    let codex_len = std::fs::metadata(&codex_path).unwrap().len();

    let (_fx, svc, tab_id) = make_runtime_service(&cwd);
    let claude_visit = runtime_visit(
        &svc,
        "claude-rt",
        &cwd,
        "claude-s1",
        "visit-claude-1",
        &tab_id,
        claude_offsets[20],
        claude_offsets[19],
    );
    let codex_visit = runtime_visit(
        &svc,
        "codex-rt",
        &cwd,
        "codex-s1",
        "visit-codex-1",
        &tab_id,
        codex_len,
        codex_offsets[3],
    );

    // Exact Gap State A: source runtime unloaded and clear_exited_agent_identity cleared
    // agent_type/agent_session_id while TabBacking::ChatBackend still names installed "claude-rt".
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "claude-rt".into(),
            session_id: "claude-s1".into(),
        };
        tab.agent_type = None;
        tab.agent_session_id = None;
        tab.session_binding_nonce = None;
        tab.restorable_launch.exited_chat_binding = Some(ExitedChatBinding {
            provider_id: "claude-rt".into(),
            nonce: "retired-nonce".into(),
            session_id: "claude-s1".into(),
        });
        tab.context_epoch_archives = vec![claude_visit, codex_visit];
    }

    // 1. Snapshot succeeds (never chat_backend_plugin_removed) and shows archived + current visit without duplicates.
    let (snapshot, total) = tab_chat_snapshot(&svc, &tab_id, 0).unwrap();
    assert!(total > 0);
    let segments: Vec<&[ChatMsg]> = snapshot
        .split(|row| row.system_subtype.as_deref() == Some("provider_handoff"))
        .collect();
    assert_eq!(segments.len(), 3);
    assert_eq!(
        conversation_texts(segments[0]).last().map(String::as_str),
        Some("claude-0019")
    );
    assert_eq!(
        conversation_texts(segments[1]),
        ["codex-0000", "codex-0001", "codex-0002", "codex-0003"]
    );
    assert!(
        conversation_texts(segments[2]).contains(&"claude-0419".to_owned()),
        "current stored tail must remain visible in the unload gap"
    );
    assert!(
        !conversation_texts(segments[2]).contains(&"claude-0019".to_owned()),
        "prior visit rows must not be duplicated into the current segment"
    );

    // 2. Chat start succeeds with stored rows (never chat_backend_plugin_removed and never empty).
    let started =
        chat_start_core_with_follow(&svc, tab_id.clone(), "gap-start".into(), None, true, false)
            .unwrap();
    assert!(!started.pending);
    let start_rows = started.messages.unwrap();
    assert!(start_rows.iter().any(|row| row.content == "claude-0419"));
    let archived = started.archived_messages.unwrap();
    assert!(archived.iter().any(|row| row.content == "codex-0003"));

    // 3. Paging works in the unload gap: current-visit gap, archived-visit gap, and byte backfill.
    let (source, key, before) = start_rows
        .iter()
        .find_map(|row| match &row.timeline_marker {
            Some(ChatTimelineMarker::HistoryGap {
                source,
                session_id,
                before_offset,
                ..
            }) => Some((*source, session_id.clone(), *before_offset)),
            _ => None,
        })
        .expect("oversized current visit must expose a current-visit history gap");
    assert_eq!(key, "visit:current-visit-claude-1:claude-s1");
    let older = history_gap::page(&svc, &tab_id, source, &key, before).unwrap();
    assert!(!conversation_texts(&older).is_empty());
    let archived_page = history_gap::page(
        &svc,
        &tab_id,
        ChatHistorySource::ChatBackend,
        "visit:visit-claude-1:claude-s1",
        claude_offsets[10],
    )
    .unwrap();
    assert!(conversation_texts(&archived_page).contains(&"claude-0000".to_owned()));

    let backfilled = chat_backfill_core(
        &svc,
        tab_id.clone(),
        claude_offsets[60],
        Some(ChatOffsetKind::Bytes),
    )
    .unwrap();
    assert!(!backfilled.messages.is_empty());
    assert!(backfilled
        .messages
        .iter()
        .any(|row| row.content == "claude-0059"));
}

#[test]
fn switch_gap_after_target_reset_before_runtime_register_shows_stored_or_waking_never_error() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let claude_path = root.path().join("claude-rt-claude-s1.jsonl");
    let codex_path = root.path().join("codex-rt-codex-s1.jsonl");

    let claude_offsets = write_runtime_jsonl(&claude_path, "claude", 6, 32);
    let codex_offsets = write_runtime_jsonl(&codex_path, "codex", 10, 32);
    let claude_len = std::fs::metadata(&claude_path).unwrap().len();
    let codex_len = std::fs::metadata(&codex_path).unwrap().len();

    let (_fx, svc, tab_id) = make_runtime_service(&cwd);
    let claude_visit = runtime_visit(
        &svc,
        "claude-rt",
        &cwd,
        "claude-s1",
        "visit-claude-1",
        &tab_id,
        claude_len,
        claude_offsets[5],
    );
    let codex_visit = runtime_visit(
        &svc,
        "codex-rt",
        &cwd,
        "codex-s1",
        "visit-codex-1",
        &tab_id,
        codex_offsets[4],
        codex_offsets[3],
    );

    // Gap State B1: target reset to saved Codex session, booting, runtime not yet registered.
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "codex-rt".into(),
            session_id: "codex-s1".into(),
        };
        tab.agent_type = Some("codex-rt".into());
        tab.agent_session_id = Some("codex-s1".into());
        tab.session_binding_nonce = None;
        tab.agent_booting = true;
        tab.context_epoch_archives = vec![claude_visit.clone(), codex_visit.clone()];
    }

    let (snapshot, _) = tab_chat_snapshot(&svc, &tab_id, 0).unwrap();
    assert!(snapshot.iter().any(|row| row.content == "claude-0005"));
    assert!(snapshot.iter().any(|row| row.content == "codex-0009"));

    let started = chat_start_core(&svc, tab_id.clone(), "gap-b1".into(), None).unwrap();
    assert!(!started.pending);
    assert!(started
        .messages
        .unwrap()
        .iter()
        .any(|row| row.content == "codex-0009"));

    let page =
        chat_backfill_core(&svc, tab_id.clone(), codex_len, Some(ChatOffsetKind::Bytes)).unwrap();
    assert!(page.messages.iter().any(|row| row.content == "codex-0009"));

    // Gap State B2: target reset to a fresh session (no session_id yet), booting, runtime not yet registered.
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "codex-rt".into(),
            session_id: String::new(),
        };
        tab.agent_type = Some("codex-rt".into());
        tab.agent_session_id = None;
        tab.session_binding_nonce = None;
        tab.agent_booting = true;
        tab.context_epoch_archives = vec![claude_visit, codex_visit];
    }

    let (waking_snap, _) = tab_chat_snapshot(&svc, &tab_id, 0).unwrap();
    assert!(
        waking_snap.iter().any(|row| row.content == "claude-0005"),
        "waking snapshot must still show archived history"
    );

    let waking_start =
        chat_start_core_with_follow(&svc, tab_id.clone(), "gap-b2".into(), None, true, false)
            .unwrap();
    assert!(waking_start.pending, "waking fresh target reports pending");
    assert!(waking_start
        .archived_messages
        .unwrap()
        .iter()
        .any(|row| row.content == "claude-0005"));
}

#[test]
fn removed_plugin_error_is_returned_only_when_plugin_is_actually_not_installed() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let (_fx, svc, tab_id) = make_runtime_service(&cwd);

    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "truly-missing-plugin".into(),
            session_id: "missing-s1".into(),
        };
        tab.agent_type = None;
        tab.agent_session_id = None;
    }

    let snap_err: serde_json::Value =
        serde_json::from_str(&tab_chat_snapshot(&svc, &tab_id, 0).unwrap_err()).unwrap();
    assert_eq!(snap_err["code"], "chat_backend_plugin_removed");
    assert_eq!(snap_err["plugin_id"], "truly-missing-plugin");

    let start_err: serde_json::Value = serde_json::from_str(
        &chat_start_core(&svc, tab_id, "missing".into(), None)
            .err()
            .expect("a missing plugin must be refused"),
    )
    .unwrap();
    assert_eq!(start_err["code"], "chat_backend_plugin_removed");
    assert_eq!(start_err["plugin_id"], "truly-missing-plugin");
}

#[test]
fn short_new_segment_loads_one_archived_page_while_full_segment_defers_archives() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let older_path = root.path().join("claude-rt-claude-old.jsonl");
    let prev_path = root.path().join("claude-rt-claude-prev.jsonl");
    let short_path = root.path().join("codex-rt-codex-short.jsonl");
    let full_path = root.path().join("codex-rt-codex-full.jsonl");

    let older_offsets = write_runtime_jsonl(&older_path, "alpha", 4, 32);
    let prev_offsets = write_runtime_jsonl(&prev_path, "alder", 2, 32);
    let _ = write_runtime_jsonl(&short_path, "codex-short", 1, 32);
    let _ = write_runtime_jsonl(&full_path, "codex-full", INITIAL_MIN_ROWS, 32);
    let older_len = std::fs::metadata(&older_path).unwrap().len();
    let prev_len = std::fs::metadata(&prev_path).unwrap().len();

    let (_fx, svc, tab_id) = make_runtime_service(&cwd);
    let older_visit = runtime_visit(
        &svc,
        "claude-rt",
        &cwd,
        "claude-old",
        "visit-old",
        &tab_id,
        older_len,
        older_offsets[3],
    );
    let prev_visit = runtime_visit(
        &svc,
        "claude-rt",
        &cwd,
        "claude-prev",
        "visit-prev",
        &tab_id,
        prev_len,
        prev_offsets[1],
    );

    // 1. Pending start (new Codex provider still starting): returns one bounded page of prev_visit
    //    with the archived_visit gap kept above it for older_visit (never reading older_visit).
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "codex-rt".into(),
            session_id: String::new(),
        };
        tab.agent_type = Some("codex-rt".into());
        tab.agent_session_id = None;
        tab.session_binding_nonce = None;
        tab.agent_booting = true;
        tab.context_epoch_archives = vec![older_visit, prev_visit];
    }
    let pending_start = chat_start_core(&svc, tab_id.clone(), "pending-fill".into(), None).unwrap();
    assert!(pending_start.pending);
    let pending_archived = pending_start.archived_messages.unwrap();
    assert_eq!(
        conversation_texts(&pending_archived),
        ["alder-0000", "alder-0001"]
    );
    assert!(pending_archived
        .iter()
        .all(|row| !row.content.starts_with("alpha-")));
    assert!(matches!(
        &pending_archived[0].timeline_marker,
        Some(ChatTimelineMarker::HistoryGap {
            cursor: Some(cursor),
            ..
        }) if cursor == session_segments::ARCHIVED_VISIT_CURSOR
    ));

    // 2. Short new segment (1 row < INITIAL_MIN_ROWS): returns one page of prev_visit + divider,
    //    and paging the leading gap loads older_visit with zero duplicate IDs.
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "codex-rt".into(),
            session_id: "codex-short".into(),
        };
        tab.agent_session_id = Some("codex-short".into());
        tab.agent_booting = false;
    }
    let short_start = chat_start_core(&svc, tab_id.clone(), "short-fill".into(), None).unwrap();
    assert!(!short_start.pending);
    assert_eq!(
        conversation_texts(&short_start.messages.unwrap()),
        ["codex-short-0000"]
    );
    let short_archived = short_start.archived_messages.unwrap();
    assert_eq!(
        conversation_texts(&short_archived),
        ["alder-0000", "alder-0001"]
    );
    assert!(short_archived
        .iter()
        .any(|row| row.system_subtype.as_deref() == Some("provider_handoff")));
    let (source, key, before) = match &short_archived[0].timeline_marker {
        Some(ChatTimelineMarker::HistoryGap {
            source,
            session_id,
            before_offset,
            cursor: Some(cursor),
        }) if cursor == session_segments::ARCHIVED_VISIT_CURSOR => {
            (*source, session_id.clone(), *before_offset)
        }
        other => panic!("expected archived_visit gap above previous segment, got {other:?}"),
    };
    let older_page =
        session_segments::archived_history_page(&svc, &tab_id, source, &key, before).unwrap();
    assert_eq!(
        conversation_texts(&older_page),
        ["alpha-0000", "alpha-0001", "alpha-0002", "alpha-0003"]
    );
    let archived_ids: std::collections::HashSet<&str> =
        short_archived.iter().map(|row| row.id.as_str()).collect();
    assert!(
        older_page
            .iter()
            .all(|row| !archived_ids.contains(row.id.as_str())),
        "paging the older gap must never duplicate rows already returned by chat_start"
    );

    // 3. Remote start keeps only the bare archived_visit gap so remote_page's 256 KiB envelope stays bounded.
    let remote_start =
        chat_start_core_remote(&svc, tab_id.clone(), "remote-short".into(), None).unwrap();
    let remote_archived = remote_start.archived_messages.unwrap();
    assert_eq!(remote_archived.len(), 1);
    assert!(matches!(
        &remote_archived[0].timeline_marker,
        Some(ChatTimelineMarker::HistoryGap {
            before_offset: 0,
            cursor: Some(cursor),
            ..
        }) if cursor == session_segments::ARCHIVED_VISIT_CURSOR
    ));

    // 4. Full current segment (>= INITIAL_MIN_ROWS): costs zero archive reads (returns only the bare gap
    //    even after deleting the archived transcript file on disk).
    std::fs::remove_file(&prev_path).unwrap();
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "codex-rt".into(),
            session_id: "codex-full".into(),
        };
        tab.agent_session_id = Some("codex-full".into());
    }
    let full_start = chat_start_core(&svc, tab_id, "full-defer".into(), None).unwrap();
    assert_eq!(
        conversation_texts(&full_start.messages.unwrap()).len(),
        INITIAL_MIN_ROWS
    );
    let full_archived = full_start.archived_messages.unwrap();
    assert_eq!(full_archived.len(), 1);
    assert!(matches!(
        &full_archived[0].timeline_marker,
        Some(ChatTimelineMarker::HistoryGap {
            before_offset: 0,
            cursor: Some(cursor),
            ..
        }) if cursor == session_segments::ARCHIVED_VISIT_CURSOR
    ));
    assert!(full_archived
        .iter()
        .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));
}

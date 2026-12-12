use super::*;
use crate::agent::chat_types::{MessageBlock, RichMessage, SessionDelta};
use crate::agent::provider::{
    AgentLaunchParams, AgentProvider, ModelInfo, ReadinessStrategy, TaskDelivery,
};
use crate::chatbackend::{ChatBackendError, ChatBackendProvider};
use crate::multiplexer::{
    state::MultiplexerState,
    types::{ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport, TabBacking},
};
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::agent_runtime::{
    AgentRuntimeCapability, AgentRuntimeCommand, AgentRuntimeProtocol,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[test]
fn selects_exact_source_only_until_own_record_exists() {
    for (missing, source, expected) in [
        (true, Some("source"), Some("source")),
        (false, Some("source"), None),
        (true, None, None),
        (true, Some(""), None),
    ] {
        assert_eq!(inherited_source(missing, source), expected);
    }
}

struct ForkProvider;

#[test]
fn bound_session_without_materialized_transcript_reads_empty_then_its_own_rows() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("not-created-yet");
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("fork-fixture".into());
    tab.agent_session_id = Some("own".into());
    tab.cwd = Some(cwd.to_string_lossy().into_owned());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(ForkProvider));
    assert_eq!(
        super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap(),
        (Vec::new(), 0)
    );
    std::fs::create_dir(&cwd).unwrap();
    write_rows(&cwd.join("sibling.jsonl"), &[("foreign", "wrong")]);
    assert_eq!(
        super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap(),
        (Vec::new(), 0)
    );
    write_rows(&cwd.join("own.jsonl"), &[("own-row", "own content")]);
    let (messages, count) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(count, 1);
    assert_eq!(messages[0].content, "own content");
    std::fs::remove_file(cwd.join("own.jsonl")).unwrap();
    std::fs::create_dir(cwd.join("own.jsonl")).unwrap();
    assert!(super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).is_err());
}

impl AgentProvider for ForkProvider {
    fn id(&self) -> &str {
        "fork-fixture"
    }
    fn display_name(&self) -> &str {
        "Fork fixture"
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
        Some(Path::new(cwd).join(format!("{session}.jsonl")))
    }
    fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.session_file_path(cwd, session)
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        panic!("history must never guess a session")
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn parse_session_delta_bounded(
        &self,
        path: &Path,
        from: u64,
        budget: u64,
    ) -> Option<SessionDelta> {
        let data = std::fs::read(path).ok()?;
        let mut offset = from as usize;
        let end = data.len().min(offset.saturating_add(budget as usize));
        let mut messages = Vec::new();
        for line in data
            .get(offset..end)?
            .split_inclusive(|byte| *byte == b'\n')
        {
            if !line.ends_with(b"\n") {
                break;
            }
            let record: serde_json::Value = serde_json::from_slice(line).ok()?;
            messages.push(RichMessage {
                role: "user".into(),
                uuid: record["uuid"].as_str().map(str::to_owned),
                blocks: vec![MessageBlock {
                    kind: "text".into(),
                    data: serde_json::json!({"text": record["message"]["content"]}),
                }],
                record_start: Some(offset as u64),
                ..Default::default()
            });
            offset += line.len();
        }
        Some(SessionDelta {
            new_offset: offset as u64,
            messages,
        })
    }
}

struct StoredRuntimeProvider;

impl AgentProvider for StoredRuntimeProvider {
    fn id(&self) -> &str {
        "runtime-stored-fixture"
    }
    fn display_name(&self) -> &str {
        "Runtime stored fixture"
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
        let base = codeterm_plugin::provider_account::current_store_environment()
            .and_then(|env| env.get("CLAUDE_CONFIG_DIR").cloned().flatten())
            .filter(|dir| !dir.is_empty());
        Some(Path::new(base.as_deref().unwrap_or(cwd)).join(format!("{session}.stored.jsonl")))
    }
    fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.session_file_path(cwd, session)
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        panic!("history must use the archived session id")
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn parse_session_delta_bounded(&self, _: &Path, _: u64, _: u64) -> Option<SessionDelta> {
        None
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(AgentRuntimeCapability {
            sdk_runtime: None,
            http_sse: None,
            local_image_paths: false,
            host_mcp: None,
            envelope: None,
            interrupt: None,
            client_bridges: None,
            launch_profiles: None,
            registry_defaults: Default::default(),
            restricted_cli: None,
            runtime_modes: Vec::new(),
            host_approvals: false,
            service_tiers: Vec::new(),
            background_processes: false,
            infrastructure_processes: Vec::new(),
            goals: None,
            thread_history: None,
            stored_history: true,
            usage: false,
            reset_credits_min_version: None,
            runtime: AgentRuntimeProtocol::StdioJsonrpc,
            command: AgentRuntimeCommand {
                binary: "fixture".into(),
                args: Vec::new(),
            },
            inherited_environment_exclusions: Vec::new(),
            store_environment: Vec::new(),
            login: None,
            turn_scoped_requests: Vec::new(),
            request_methods: Default::default(),
            notification_methods: Vec::new(),
        })
    }
    fn runtime_stored_history_available(&self, cwd: &str, session_id: &str) -> bool {
        self.session_file_path(cwd, session_id)
            .is_some_and(|path| path.is_file())
    }
    fn runtime_stored_history(
        &self,
        session_id: &str,
        records: &str,
    ) -> Result<Vec<crate::agent::chat_types::ChatMsg>, String> {
        if session_id != "runtime-session" {
            return Err(format!("unexpected stored session {session_id}"));
        }
        records
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).map_err(|error| error.to_string()))
            .collect()
    }
}

fn write_rows(path: &Path, rows: &[(&str, &str)]) {
    let data: String = rows
        .iter()
        .map(|(id, content)| {
            format!(
                "{}\n",
                serde_json::json!({
                    "type": "user", "uuid": id, "message": {"role": "user", "content": content}
                })
            )
        })
        .collect();
    std::fs::write(path, data).unwrap();
}

fn write_stored_runtime_rows(path: &Path, rows: &[(&str, &str)]) {
    let data = rows
        .iter()
        .map(|(id, content)| {
            serde_json::to_string(&crate::agent::chat_types::ChatMsg {
                id: (*id).into(),
                kind: "user".into(),
                content: (*content).into(),
                ..Default::default()
            })
            .unwrap()
        })
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(path, format!("{data}\n")).unwrap();
}

#[test]
fn tab_snapshot_reads_inherited_then_only_fork_without_duplicates_or_evidence() {
    let root = tempfile::tempdir().unwrap();
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("fork-fixture".into());
    tab.agent_session_id = Some("fork".into());
    tab.fork_source_session_id = Some("source".into());
    tab.cwd = Some(root.path().to_string_lossy().into_owned());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(ForkProvider));
    write_rows(&root.path().join("source.jsonl"), &[("inherited", "same")]);
    write_rows(&root.path().join("latest.jsonl"), &[("foreign", "wrong")]);
    let evidence_source = fixture.service.chat_registry.jsonl_source(&tab_id);
    let own_path = root.path().join("fork.jsonl");
    let super::super::registry::SourceCapture::Absent { witness: before } =
        evidence_source.capture("fork", &own_path)
    else {
        panic!("the fork's own transcript must be absent");
    };
    let (rows, count) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(count, 1);
    assert_eq!(rows[0].content, "same");
    assert_eq!(rows[0].inherited_from_session_id.as_deref(), Some("source"));
    let inherited = snapshot(
        &fixture.service,
        &tab_id,
        "fork-fixture",
        root.path().to_str().unwrap(),
        "fork",
        &root.path().join("fork.jsonl"),
    );
    assert_eq!(
        (
            inherited.total,
            inherited.start_offset,
            inherited.end_offset
        ),
        (0, 0, 0)
    );
    assert!(inherited.runtime_observations.is_empty());
    assert!(inherited.context_usage.is_none());
    let super::super::registry::SourceCapture::Absent { witness: after } =
        evidence_source.capture("fork", &own_path)
    else {
        panic!("inherited history must not materialize fork evidence");
    };
    assert_eq!(before, after);
    write_rows(
        &root.path().join("fork.jsonl"),
        &[("inherited", "same"), ("new", "next")],
    );
    let (rows, count) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(count, 2);
    assert_eq!(
        rows.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["same", "next"]
    );
    assert!(rows
        .iter()
        .all(|row| row.inherited_from_session_id.is_none()));
    std::fs::write(root.path().join("fork.jsonl"), "").unwrap();
    let (rows, count) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!((rows.len(), count), (0, 0));
}

struct HandoffBackend {
    messages: Vec<crate::agent::chat_types::ChatMsg>,
}

impl ChatBackendProvider for HandoffBackend {
    fn id(&self) -> &str {
        "provider-switch-projection-test"
    }

    fn open_session(&self, _ctx: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok("current-session".into())
    }

    fn send_message(&self, _session_id: &str, _text: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn poll(
        &self,
        _session_id: &str,
        _cursor: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, ChatBackendError> {
        Ok(crate::agent::chat_types::StructuredChat {
            messages: self.messages.clone(),
            ..Default::default()
        })
    }

    fn close_session(&self, _session_id: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
}

#[test]
fn tab_snapshot_projects_archived_provider_before_current_and_pages_globally() {
    let root = tempfile::tempdir().unwrap();
    let current_session_id = format!("current-session-{}", std::process::id());
    let current_history = super::super::chatbackend_history::session_path(
        "provider-switch-projection-test",
        &current_session_id,
    );
    let _ = std::fs::remove_file(&current_history);
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.cwd = Some(root.path().to_string_lossy().into_owned());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "provider-switch-projection-test".into(),
        session_id: current_session_id.clone(),
    };
    tab.context_epoch_archives.push(ContextEpochArchive {
        provider: "fork-fixture".into(),
        cwd: root.path().to_string_lossy().into_owned(),
        session_id: "previous-session".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: None,
    });
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(ForkProvider));
    fixture.service.chatbackend_registry.register(
        "provider-switch-projection-test",
        Arc::new(HandoffBackend {
            messages: vec![
                crate::agent::chat_types::ChatMsg {
                    id: "handoff-user".into(),
                    kind: "user".into(),
                    content: "context handoff".into(),
                    ..Default::default()
                },
                crate::agent::chat_types::ChatMsg {
                    id: "current-reply".into(),
                    kind: "assistant".into(),
                    content: "continued".into(),
                    ..Default::default()
                },
            ],
        }),
    );
    let previous_history = root.path().join("previous-session.jsonl");
    write_rows(&previous_history, &[("previous-user", "earlier question")]);

    let (all, total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(total, 4);
    assert_eq!(
        all.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        [
            "earlier question",
            "Provider handoff. Earlier conversation remains archived above.",
            "context handoff",
            "continued",
        ]
    );
    assert!(all[0].id.starts_with("provider-session:previous-session:"));
    assert_eq!(all[1].system_subtype.as_deref(), Some("provider_handoff"));

    let (page, page_total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 2).unwrap();
    assert_eq!(page_total, total);
    assert_eq!(
        page.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["context handoff", "continued"]
    );
    let _ = std::fs::remove_file(current_history);
}

#[test]
fn tab_snapshot_restores_a_runtime_stored_middle_segment_between_pty_sessions() {
    let root = tempfile::tempdir().unwrap();
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("fork-fixture".into());
    tab.agent_session_id = Some("current-session".into());
    tab.cwd = Some(root.path().to_string_lossy().into_owned());
    tab.context_epoch_archives.extend([
        ContextEpochArchive {
            provider: "fork-fixture".into(),
            cwd: root.path().to_string_lossy().into_owned(),
            session_id: "previous-session".into(),
            transport: ContextEpochTransport::AgentProvider,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: None,
        },
        ContextEpochArchive {
            provider: "runtime-stored-fixture".into(),
            cwd: root.path().to_string_lossy().into_owned(),
            session_id: "runtime-session".into(),
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: None,
        },
    ]);
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(ForkProvider));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider));
    write_rows(
        &root.path().join("previous-session.jsonl"),
        &[("previous-user", "before runtime session")],
    );
    let runtime_history_path = root.path().join("runtime-session.stored.jsonl");
    write_stored_runtime_rows(
        &runtime_history_path,
        &[
            ("runtime-user-a", "same runtime request"),
            ("runtime-user-b", "same runtime request"),
        ],
    );
    write_rows(
        &root.path().join("current-session.jsonl"),
        &[("current-user", "after runtime session")],
    );

    let (rows, total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(total, 6);
    assert_eq!(
        rows.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        [
            "before runtime session",
            "Provider handoff. Earlier conversation remains archived above.",
            "same runtime request",
            "same runtime request",
            "Provider handoff. Earlier conversation remains archived above.",
            "after runtime session",
        ]
    );
    assert_eq!(
        rows[1].id,
        "session-boundary:previous-session:runtime-session:1"
    );
    assert_eq!(
        rows[4].id,
        "session-boundary:runtime-session:current-session:2"
    );
    assert_eq!(
        [rows[2].id.as_str(), rows[3].id.as_str()],
        [
            "provider-session:runtime-session:runtime-user-a",
            "provider-session:runtime-session:runtime-user-b",
        ]
    );
    assert!(rows[2].interactive.is_empty());
    assert!(rows[3].interactive.is_empty());

    let (page, page_total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 2).unwrap();
    assert_eq!(page_total, total);
    assert_eq!(
        page.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        [
            "same runtime request",
            "same runtime request",
            "Provider handoff. Earlier conversation remains archived above.",
            "after runtime session",
        ]
    );
    std::fs::remove_file(runtime_history_path).unwrap();
    let (rows, total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(total, 5);
    assert_eq!(
        rows[2].content,
        "Archived provider conversation is unavailable: runtime_history_missing: Stored runtime history is unavailable for session runtime-session"
    );
    assert_eq!(rows[3].system_subtype.as_deref(), Some("provider_handoff"));
    assert_eq!(rows[4].content, "after runtime session");
}

#[test]
fn fork_cursor_wire_contract_and_session_capability_have_non_claiming_defaults() {
    use codeterm_plugin::agent_runtime::RuntimeSessionCapabilities;

    let default_msg = ChatMsg::default();
    assert_eq!(default_msg.fork_cursor, None);
    let default_json = serde_json::to_value(&default_msg).unwrap();
    assert!(default_json.get("forkCursor").is_none());

    let with_cursor = ChatMsg {
        id: "msg_b:text:0".into(),
        kind: "assistant".into(),
        content: "Answer B".into(),
        fork_cursor: Some("22222222-2222-4222-8222-222222222222".into()),
        ..Default::default()
    };
    let wire = serde_json::to_value(&with_cursor).unwrap();
    assert_eq!(
        wire.get("forkCursor").and_then(serde_json::Value::as_str),
        Some("22222222-2222-4222-8222-222222222222")
    );
    let roundtrip: ChatMsg = serde_json::from_value(wire).unwrap();
    assert_eq!(roundtrip.fork_cursor, with_cursor.fork_cursor);

    let empty_caps = RuntimeSessionCapabilities::default();
    assert!(empty_caps.is_empty());
    assert!(!empty_caps.assistant_cursor_fork);
    assert_eq!(serde_json::to_value(&empty_caps).unwrap(), serde_json::json!({}));

    let cursor_only: RuntimeSessionCapabilities =
        serde_json::from_value(serde_json::json!({"assistantCursorFork": true})).unwrap();
    assert!(!cursor_only.is_empty());
    assert!(cursor_only.assistant_cursor_fork);
    assert!(!cursor_only.fork);
    assert_eq!(
        serde_json::to_value(&cursor_only).unwrap(),
        serde_json::json!({"assistantCursorFork": true})
    );
}

#[test]
fn slice_inherited_prefix_requires_verified_complete_own_assistant_cursor_with_no_display_id_fallback() {
    const UUID_A: &str = "11111111-1111-4111-8111-111111111111";
    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    const UUID_C: &str = "33333333-3333-4333-8333-333333333333";
    const UUID_MISSING: &str = "99999999-9999-4999-8999-999999999999";

    let row = |id: &str, kind: &str, content: &str, cursor: Option<&str>| ChatMsg {
        id: id.into(),
        kind: kind.into(),
        content: content.into(),
        tool_flow_id: Some("normal-turn-flow".into()),
        fork_cursor: cursor.map(str::to_owned),
        ..Default::default()
    };
    let rows = vec![
        row("u-a", "user", "Prompt A", None),
        row("msg_a:text:0", "assistant", "Reply A", Some(UUID_A)),
        row("u-b", "user", "Prompt B", None),
        row("msg_b:text:0", "assistant", "Reply B", Some(UUID_B)),
        row("u-c", "user", "Prompt C", None),
        row("msg_c:text:0", "assistant", "Reply C", Some(UUID_C)),
    ];

    // Valid inclusive prefix cut at B retains A/B and drops C while keeping tool_flow_id intact.
    let prefix = slice_inherited_prefix_by_cursor(rows.clone(), UUID_B).unwrap();
    assert_eq!(
        prefix.iter().map(|m| m.content.as_str()).collect::<Vec<_>>(),
        ["Prompt A", "Reply A", "Prompt B", "Reply B"]
    );
    assert!(prefix
        .iter()
        .all(|m| m.tool_flow_id.as_deref() == Some("normal-turn-flow")));

    // Invalid opaque cursors ("latest", empty, whitespace, control, >256 bytes) fail closed.
    let oversized = "x".repeat(257);
    for bad in ["", "latest", "bad cursor", "bad\ncursor", oversized.as_str()] {
        assert!(slice_inherited_prefix_by_cursor(rows.clone(), bad)
            .unwrap_err()
            .starts_with("invalid_cursor:"));
    }
    // Missing cursor (and tool_flow_id / synthetic turn ids) fail closed.
    for absent in [UUID_MISSING, "normal-turn-flow", "msg_b:text:0", "turn:1"] {
        assert!(slice_inherited_prefix_by_cursor(rows.clone(), absent)
            .unwrap_err()
            .starts_with("cursor_missing:"));
    }
    // Display id or tool_flow_id equal to cursor must NEVER authorize a cut when fork_cursor is absent.
    let display_and_flow_only = vec![ChatMsg {
        id: UUID_B.into(),
        kind: "assistant".into(),
        content: "Reply B".into(),
        tool_flow_id: Some(UUID_B.into()),
        fork_cursor: None,
        ..Default::default()
    }];
    assert!(slice_inherited_prefix_by_cursor(display_and_flow_only, UUID_B)
        .unwrap_err()
        .starts_with("cursor_missing:"));
    // Non-assistant, empty, system-subtype, and inherited rows cannot serve as assistant cursors.
    for ineligible in [
        row("u-b", "user", "Prompt B", Some(UUID_B)),
        row("msg_b:text:0", "assistant", "", Some(UUID_B)),
        ChatMsg {
            system_subtype: Some("api_error".into()),
            ..row("msg_b:text:0", "assistant", "err", Some(UUID_B))
        },
        ChatMsg {
            inherited_from_session_id: Some("parent".into()),
            ..row("msg_b:text:0", "assistant", "Reply B", Some(UUID_B))
        },
    ] {
        assert!(slice_inherited_prefix_by_cursor(vec![ineligible], UUID_B)
            .unwrap_err()
            .starts_with("cursor_not_assistant:"));
    }
    // Duplicate/ambiguous cursor across assistant or mixed thinking+assistant rows fails closed.
    assert!(slice_inherited_prefix_by_cursor(
        vec![
            row("msg_1:thinking:0", "thinking", "Thought", Some(UUID_B)),
            row("msg_1:text:1", "assistant", "Answer", Some(UUID_B)),
        ],
        UUID_B,
    )
    .unwrap_err()
    .starts_with("cursor_ambiguous:"));
}

#[test]
fn production_fork_staging_two_account_cursor_prefix_store_isolation_and_reload() {
    use crate::multiplexer::types::{
        SessionStoreBinding, SessionStoreEntry, SessionStoreRootRole,
    };
    use crate::service::spawn::{RuntimeForkLaunch, SpawnTabSpec};
    use crate::service::spawn_chatbackend::runtime_launch::{
        with_runtime_fork_scope, RuntimeForkScope,
    };
    use crate::service::SpawnAgentParams;

    const UUID_A: &str = "11111111-1111-4111-8111-111111111111";
    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    const UUID_C: &str = "33333333-3333-4333-8333-333333333333";
    const UUID_MISSING: &str = "99999999-9999-4999-8999-999999999999";

    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let store_a_dir = root.path().join("store-a");
    let store_b_dir = root.path().join("store-b");
    std::fs::create_dir_all(&store_a_dir).unwrap();
    std::fs::create_dir_all(&store_b_dir).unwrap();

    let write_chat_rows = |path: &Path, rows: &[ChatMsg]| {
        let serialized: String = rows
            .iter()
            .map(|row| format!("{}\n", serde_json::to_string(row).unwrap()))
            .collect();
        std::fs::write(path, serialized).unwrap();
    };
    write_chat_rows(
        &store_a_dir.join("runtime-session.stored.jsonl"),
        &[
            ChatMsg { id: "u-a".into(), kind: "user".into(), content: "Prompt A".into(), seq: 1, ..Default::default() },
            ChatMsg { id: "a-a".into(), kind: "assistant".into(), content: "Reply A".into(), seq: 2, fork_cursor: Some(UUID_A.into()), ..Default::default() },
            ChatMsg { id: "u-b".into(), kind: "user".into(), content: "Prompt B".into(), seq: 3, ..Default::default() },
            ChatMsg { id: "a-b".into(), kind: "assistant".into(), content: "Reply B".into(), seq: 4, fork_cursor: Some(UUID_B.into()), ..Default::default() },
            ChatMsg { id: "u-c".into(), kind: "user".into(), content: "Prompt C".into(), seq: 5, ..Default::default() },
            ChatMsg { id: "a-c".into(), kind: "assistant".into(), content: "Reply C".into(), seq: 6, fork_cursor: Some(UUID_C.into()), ..Default::default() },
        ],
    );
    write_chat_rows(
        &store_b_dir.join("runtime-session.stored.jsonl"),
        &[
            ChatMsg { id: "fb-u".into(), kind: "user".into(), content: "Foreign B Prompt".into(), seq: 1, ..Default::default() },
            ChatMsg { id: "fb-a".into(), kind: "assistant".into(), content: "Foreign B Reply".into(), seq: 2, fork_cursor: Some(UUID_B.into()), ..Default::default() },
        ],
    );

    let store_a = SessionStoreBinding {
        provider: "runtime-stored-fixture".into(),
        profile: Some("work".into()),
        entries: vec![SessionStoreEntry {
            variable: "CLAUDE_CONFIG_DIR".into(),
            role: SessionStoreRootRole::Config,
            value: Some(store_a_dir.to_string_lossy().into_owned()),
            resolved_path: Some(store_a_dir.to_string_lossy().into_owned()),
            existed_at_bind: true,
            required: true,
            is_file: false,
        }],
    };
    let (mux, _seed_tab) = MultiplexerState::new();
    let ws_id = mux.list_workspaces()[0].id.clone();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider));

    let stage_fork = |turn_id: &str, assistant_cursor: bool| -> String {
        let params = SpawnAgentParams {
            agent: Some("runtime-stored-fixture".into()),
            account_id: Some("acct-a".into()),
            account_namespace: Some("ns-a".into()),
            launch_profile: Some("work".into()),
            cwd: Some(cwd.clone()),
            workspace_id: Some(ws_id.clone()),
            skip_permissions: Some(false),
            user_created: true,
            ..Default::default()
        };
        let mut spec = SpawnTabSpec::from_agent_params(params);
        spec.chatbackend_launch.as_mut().unwrap().runtime_fork = Some(RuntimeForkLaunch {
            source_thread_id: "runtime-session".into(),
            turn_id: turn_id.into(),
        });
        spec.route_agent_to_chatbackend().unwrap();
        let fork_scope = RuntimeForkScope {
            source_thread_id: "runtime-session".into(),
            turn_id: turn_id.into(),
            assistant_cursor,
            source_account_id: "acct-a".into(),
            source_account_namespace: Some("ns-a".into()),
            source_launch_profile: Some("work".into()),
            source_session_store: Some(store_a.clone()),
            source_installation_id: None,
        };
        let (handle, _launch) = with_runtime_fork_scope(Some(fork_scope), || {
            fixture.service.stage_chatbackend_spawn(spec, false)
        })
        .unwrap();
        handle.tab_id
    };

    // 1. Ordinary whole-session fork staged via production path reads all A/B/C from store_a (never store_b).
    let whole_tab_id = stage_fork("latest", false);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&whole_tab_id).unwrap();
        assert_eq!(tab.fork_source_session_id.as_deref(), Some("runtime-session"));
        assert_eq!(tab.restorable_launch.account_id.as_deref(), Some("acct-a"));
        assert_eq!(tab.restorable_launch.session_store.as_ref(), Some(&store_a));
        assert!(tab_fork_cursor(tab).is_none());
        tab.agent_session_id = Some("whole-child".into());
    }
    let (whole_rows, whole_total) =
        super::super::tab_chat_snapshot(&fixture.service, &whole_tab_id, 0).unwrap();
    assert_eq!(whole_total, 6);
    assert!(whole_rows
        .iter()
        .all(|r| r.inherited_from_session_id.as_deref() == Some("runtime-session")));

    // 2. Assistant-cursor fork at B staged via production path writes durable source, store, account, profile, and forkCursor.
    let child_tab_id = stage_fork(UUID_B, true);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&child_tab_id).unwrap();
        assert_eq!(tab.fork_source_session_id.as_deref(), Some("runtime-session"));
        assert_eq!(tab.restorable_launch.account_id.as_deref(), Some("acct-a"));
        assert_eq!(tab.restorable_launch.account_namespace.as_deref(), Some("ns-a"));
        assert_eq!(tab.restorable_launch.session_store.as_ref(), Some(&store_a));
        assert_eq!(tab_fork_cursor(tab).as_deref(), Some(UUID_B));
        assert_eq!(
            crate::service::agent_runtime::launch_profile::of_tab(tab).as_deref(),
            Some("work")
        );
        tab.agent_session_id = Some("child-session".into());
    }
    // Before D (and across reload), child sees ONLY A/B from store_a — never C, never foreign store_b.
    let (prefix, prefix_total) =
        super::super::tab_chat_snapshot(&fixture.service, &child_tab_id, 0).unwrap();
    assert_eq!(prefix_total, 4);
    assert_eq!(
        prefix.iter().map(|r| r.content.as_str()).collect::<Vec<_>>(),
        ["Prompt A", "Reply A", "Prompt B", "Reply B"]
    );
    // Legacy PTY/JSONL snapshot fallback never leaks full parent history for a cursor fork.
    let legacy = snapshot(
        &fixture.service,
        &child_tab_id,
        "runtime-stored-fixture",
        &cwd,
        "child-session",
        &store_a_dir.join("child-session.stored.jsonl"),
    );
    assert!(legacy.messages.is_empty());

    // 3. Missing or drifted store/profile/cursor fails closed without foreign read or full-parent exposure.
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&child_tab_id)
        .unwrap()
        .restorable_launch
        .session_store = None;
    assert!(super::super::tab_chat_snapshot(&fixture.service, &child_tab_id, 0)
        .unwrap_err()
        .starts_with("store_unavailable:"));

    let mut wrong_provider_store = store_a.clone();
    wrong_provider_store.provider = "foreign-provider".into();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&child_tab_id)
        .unwrap()
        .restorable_launch
        .session_store = Some(wrong_provider_store);
    assert!(super::super::tab_chat_snapshot(&fixture.service, &child_tab_id, 0)
        .unwrap_err()
        .starts_with("store_mismatch:"));

    let mut wrong_profile_store = store_a.clone();
    wrong_profile_store.profile = Some("personal".into());
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&child_tab_id)
        .unwrap()
        .restorable_launch
        .session_store = Some(wrong_profile_store);
    assert!(super::super::tab_chat_snapshot(&fixture.service, &child_tab_id, 0)
        .unwrap_err()
        .starts_with("store_mismatch:"));

    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&child_tab_id).unwrap();
        tab.restorable_launch.session_store = Some(store_a.clone());
        tab.agent_runtime_config = Some(serde_json::json!({
            "launchProfile": "work",
            "forkCursor": UUID_MISSING
        }));
    }
    assert!(super::super::tab_chat_snapshot(&fixture.service, &child_tab_id, 0)
        .unwrap_err()
        .starts_with("cursor_missing:"));

    // 4. Once child's own transcript exists in store_a, inherited source is no longer consulted.
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&child_tab_id).unwrap();
        tab.agent_runtime_config = Some(serde_json::json!({
            "launchProfile": "work",
            "forkCursor": UUID_B
        }));
    }
    write_stored_runtime_rows(
        &store_a_dir.join("child-session.stored.jsonl"),
        &[("u-d", "Child own")],
    );
    // StoredRuntimeProvider rejects session_id != "runtime-session", proving runtime_stored targeted child-session in store_a.
    assert!(super::super::tab_chat_snapshot(&fixture.service, &child_tab_id, 0).is_err());
}

#[test]
fn item_cache_preserves_valid_fork_cursor_and_drops_stale_or_ineligible_cursors() {
    use crate::service::agent_runtime::model::ItemCache;

    const UUID_A: &str = "11111111-1111-4111-8111-111111111111";
    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    let mut cache = ItemCache::default();

    // Backfill preserves valid complete assistant fork_cursor and strips ineligible user/empty cursors.
    cache.reconcile_backfill(vec![
        ChatMsg {
            id: "u-a".into(),
            kind: "user".into(),
            content: "Prompt A".into(),
            fork_cursor: Some(UUID_A.into()),
            ..Default::default()
        },
        ChatMsg {
            id: "a-b".into(),
            kind: "assistant".into(),
            content: "Reply B".into(),
            fork_cursor: Some(UUID_B.into()),
            ..Default::default()
        },
        ChatMsg {
            id: "a-empty".into(),
            kind: "assistant".into(),
            content: String::new(),
            fork_cursor: Some(UUID_A.into()),
            ..Default::default()
        },
    ]);
    assert_eq!(cache.get("u-a").unwrap().fork_cursor, None);
    assert_eq!(cache.get("a-empty").unwrap().fork_cursor, None);
    assert_eq!(cache.get("a-b").unwrap().fork_cursor.as_deref(), Some(UUID_B));

    // Replacing a row with changed content and no cursor never lets the prior cursor survive.
    cache.reconcile_live(
        ChatMsg {
            id: "a-b".into(),
            kind: "assistant".into(),
            content: "Reply B revised".into(),
            fork_cursor: None,
            ..Default::default()
        },
        100,
    );
    assert_eq!(cache.get("a-b").unwrap().fork_cursor, None);
}

#[test]
fn thread_history_scope_and_cursor_guards_reject_mismatched_identity_and_ambiguous_or_display_cursors() {
    use crate::service::agent_runtime::thread_history::{
        has_unique_complete_assistant_cursor, verify_fork_scope, LiveForkScope,
        ThreadHistoryBinding,
    };

    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    let current = ThreadHistoryBinding {
        thread_id: "sess-1".into(),
        binding_nonce: "nonce-1".into(),
        epoch: 7,
        account_id: None,
        launch_profile: None,
        installation_id: None,
    };
    let live = LiveForkScope {
        provider: "claude".into(),
        account_id: "acct-1".into(),
        tab_account_id: Some("acct-1".into()),
        launch_profile: Some("work".into()),
        installation_id: Some("inst-1".into()),
        store_provider: Some("claude".into()),
        store_profile: Some("work".into()),
    };
    let exact_request = ThreadHistoryBinding {
        account_id: Some("acct-1".into()),
        launch_profile: Some("work".into()),
        installation_id: Some("inst-1".into()),
        ..current.clone()
    };

    assert!(verify_fork_scope(&exact_request, &current, &live, true).is_ok());
    // Non-assistant-cursor callers omit optional scope fields and still pass when live state is consistent.
    assert!(verify_fork_scope(&current, &current, &live, false).is_ok());

    // Assistant-cursor callers MUST provide explicit matching account, profile, and installation bindings.
    assert!(verify_fork_scope(&current, &current, &live, true)
        .unwrap_err()
        .starts_with("account_mismatch:"));
    assert!(verify_fork_scope(
        &ThreadHistoryBinding {
            launch_profile: None,
            ..exact_request.clone()
        },
        &current,
        &live,
        true,
    )
    .unwrap_err()
    .starts_with("profile_mismatch:"));
    assert!(verify_fork_scope(
        &ThreadHistoryBinding {
            installation_id: None,
            ..exact_request.clone()
        },
        &current,
        &live,
        true,
    )
    .unwrap_err()
    .starts_with("installation_mismatch:"));

    // Mismatched thread, nonce, epoch, account, profile, installation, or drifted tab/store state all fail closed.
    for (bad_req, bad_live) in [
        (
            ThreadHistoryBinding {
                thread_id: "sess-other".into(),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                binding_nonce: "nonce-stale".into(),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                epoch: 8,
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                account_id: Some("acct-other".into()),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                launch_profile: Some("personal".into()),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                installation_id: Some("inst-other".into()),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            exact_request.clone(),
            LiveForkScope {
                tab_account_id: Some("acct-drifted".into()),
                ..live.clone()
            },
        ),
        (
            exact_request.clone(),
            LiveForkScope {
                store_provider: Some("foreign-provider".into()),
                ..live.clone()
            },
        ),
        (
            exact_request.clone(),
            LiveForkScope {
                store_profile: Some("drifted-profile".into()),
                ..live.clone()
            },
        ),
    ] {
        assert!(verify_fork_scope(&bad_req, &current, &bad_live, true).is_err());
    }

    let assistant_b = ChatMsg {
        id: "msg_b:text:0".into(),
        kind: "assistant".into(),
        content: "Answer B".into(),
        tool_flow_id: Some("sess-1:turn:send-2".into()),
        fork_cursor: Some(UUID_B.into()),
        ..Default::default()
    };
    assert!(has_unique_complete_assistant_cursor(
        &[assistant_b.clone()],
        UUID_B,
    ));
    // Display id / tool_flow_id / "latest" / ambiguous / unverified all fail closed.
    assert!(!has_unique_complete_assistant_cursor(
        &[ChatMsg {
            id: UUID_B.into(),
            tool_flow_id: Some(UUID_B.into()),
            fork_cursor: None,
            ..assistant_b.clone()
        }],
        UUID_B,
    ));
    assert!(!has_unique_complete_assistant_cursor(
        &[ChatMsg {
            fork_cursor: Some("latest".into()),
            ..assistant_b.clone()
        }],
        "latest",
    ));
    assert!(!has_unique_complete_assistant_cursor(
        &[assistant_b.clone(), assistant_b],
        UUID_B,
    ));
}

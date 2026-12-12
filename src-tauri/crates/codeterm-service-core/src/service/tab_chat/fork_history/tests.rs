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
        Some(Path::new(cwd).join(format!("{session}.stored.jsonl")))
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
fn slice_inherited_prefix_requires_verified_complete_own_assistant_cursor_with_no_display_id_fallback() {
    const UUID_A: &str = "11111111-1111-4111-8111-111111111111";
    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    const UUID_C: &str = "33333333-3333-4333-8333-333333333333";
    const UUID_MISSING: &str = "99999999-9999-4999-8999-999999999999";

    let row = |id: &str, kind: &str, content: &str| ChatMsg {
        id: id.into(),
        kind: kind.into(),
        content: content.into(),
        tool_flow_id: Some("normal-turn-flow".into()),
        ..Default::default()
    };
    let rows = vec![
        row("u-a", "user", "Prompt A"),
        row("msg_a:text:0", "assistant", "Reply A"),
        row("u-b", "user", "Prompt B"),
        row("msg_b:text:0", "assistant", "Reply B"),
        row("u-c", "user", "Prompt C"),
        row("msg_c:text:0", "assistant", "Reply C"),
    ];
    let explicit_cursor = |msg: &ChatMsg| -> Option<&str> {
        match msg.id.as_str() {
            "msg_a:text:0" => Some(UUID_A),
            "msg_b:text:0" => Some(UUID_B),
            "msg_c:text:0" => Some(UUID_C),
            _ => None,
        }
    };

    // Valid inclusive prefix cut at B retains A/B and drops C while keeping tool_flow_id intact.
    let prefix = slice_inherited_prefix_by_cursor(rows.clone(), UUID_B, explicit_cursor).unwrap();
    assert_eq!(
        prefix.iter().map(|m| m.content.as_str()).collect::<Vec<_>>(),
        ["Prompt A", "Reply A", "Prompt B", "Reply B"]
    );
    assert!(prefix
        .iter()
        .all(|m| m.tool_flow_id.as_deref() == Some("normal-turn-flow")));

    // Invalid/synthetic cursors fail closed.
    for bad in ["", "latest", "turn:1", "msg_b:text:0", "normal-turn-flow"] {
        assert!(slice_inherited_prefix_by_cursor(rows.clone(), bad, explicit_cursor)
            .unwrap_err()
            .starts_with("invalid_cursor:"));
    }
    // Missing cursor fails closed.
    assert!(
        slice_inherited_prefix_by_cursor(rows.clone(), UUID_MISSING, explicit_cursor)
            .unwrap_err()
            .starts_with("cursor_missing:")
    );
    // Display id equal to UUID must NEVER authorize a cut when verified cursor evidence is absent.
    let display_id_only = vec![row(UUID_B, "assistant", "Reply B")];
    assert!(
        slice_inherited_prefix_by_cursor(display_id_only, UUID_B, verified_row_fork_cursor)
            .unwrap_err()
            .starts_with("cursor_missing:")
    );
    // Non-assistant, empty, system-subtype, and inherited rows cannot serve as assistant cursors.
    for ineligible in [
        row("u-b", "user", "Prompt B"),
        row("msg_b:text:0", "assistant", ""),
        ChatMsg {
            system_subtype: Some("api_error".into()),
            ..row("msg_b:text:0", "assistant", "err")
        },
        ChatMsg {
            inherited_from_session_id: Some("parent".into()),
            ..row("msg_b:text:0", "assistant", "Reply B")
        },
    ] {
        assert!(
            slice_inherited_prefix_by_cursor(vec![ineligible], UUID_B, |_| Some(UUID_B))
                .unwrap_err()
                .starts_with("cursor_not_assistant:")
        );
    }
    // Duplicate/ambiguous cursor across rows fails closed.
    assert!(slice_inherited_prefix_by_cursor(
        vec![
            row("msg_1:text:0", "assistant", "One"),
            row("msg_2:text:0", "assistant", "Two"),
        ],
        UUID_B,
        |_| Some(UUID_B),
    )
    .unwrap_err()
    .starts_with("cursor_ambiguous:"));
}

#[test]
fn stored_inherited_snapshot_uses_bounded_window_fails_closed_on_unverified_cursor_and_switches_to_own_file() {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let source_path = root.path().join("runtime-session.stored.jsonl");
    write_stored_runtime_rows(&source_path, &[("u-a", "Prompt A"), ("u-b", "Prompt B")]);

    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("runtime-stored-fixture".into());
        tab.agent_session_id = Some("child-session".into());
        tab.fork_source_session_id = Some("runtime-session".into());
        tab.cwd = Some(cwd.clone());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "runtime-stored-fixture".into(),
            session_id: "child-session".into(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider));

    // Ordinary whole-session deferred fork reads bounded inherited history until own transcript exists.
    let (rows, total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(total, 2);
    assert_eq!(
        rows.iter().map(|r| r.content.as_str()).collect::<Vec<_>>(),
        ["Prompt A", "Prompt B"]
    );
    assert!(rows
        .iter()
        .all(|r| r.inherited_from_session_id.as_deref() == Some("runtime-session")));

    // With an explicit forkCursor present but unverified on projected rows, snapshot fails closed (never leaks full source).
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_runtime_config =
        Some(serde_json::json!({ "forkCursor": "22222222-2222-4222-8222-222222222222" }));
    assert!(super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0)
        .unwrap_err()
        .starts_with("cursor_missing:"));

    // Once child's own transcript exists, inherited source is no longer consulted.
    let child_path = root.path().join("child-session.stored.jsonl");
    write_stored_runtime_rows(&child_path, &[("u-d", "Child own")]);
    // StoredRuntimeProvider rejects session_id != "runtime-session", proving runtime_stored targeted child-session instead of source.
    assert!(super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).is_err());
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
        ..Default::default()
    };
    assert!(has_unique_complete_assistant_cursor(
        &[assistant_b.clone()],
        UUID_B,
        |row| (row.id == "msg_b:text:0").then_some(UUID_B),
    ));
    // Display id / prefix / "latest" / synthetic / ambiguous / unverified all fail closed.
    assert!(!has_unique_complete_assistant_cursor(
        &[ChatMsg {
            id: UUID_B.into(),
            ..assistant_b.clone()
        }],
        UUID_B,
        verified_row_fork_cursor,
    ));
    assert!(!has_unique_complete_assistant_cursor(
        &[assistant_b.clone()],
        "latest",
        |_| Some("latest"),
    ));
    assert!(!has_unique_complete_assistant_cursor(
        &[assistant_b.clone(), assistant_b],
        UUID_B,
        |_| Some(UUID_B),
    ));
}

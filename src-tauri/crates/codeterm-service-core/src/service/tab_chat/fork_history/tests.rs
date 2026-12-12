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

struct ClaudeCursorStoredProvider;

impl AgentProvider for ClaudeCursorStoredProvider {
    fn id(&self) -> &str {
        "claude-cursor-stored-fixture"
    }
    fn display_name(&self) -> &str {
        "Claude cursor stored fixture"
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
        Some(Path::new(cwd).join(format!("{session}.claude.jsonl")))
    }
    fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.session_file_path(cwd, session)
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        panic!("cursor fork history must never guess a session")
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
        let mut out = Vec::new();
        for (idx, line) in records.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let raw: serde_json::Value =
                serde_json::from_str(trimmed).map_err(|error| error.to_string())?;
            if let Some(sid) = raw.get("sessionId").and_then(serde_json::Value::as_str) {
                if sid != session_id {
                    return Err("Stored Claude session identity differs".into());
                }
            }
            if raw.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true)
                || raw.get("isMeta").and_then(serde_json::Value::as_bool) == Some(true)
            {
                continue;
            }
            let kind = raw
                .get("type")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let uuid = raw
                .get("uuid")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            if kind == "user" {
                let text = raw["message"]["content"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                out.push(crate::agent::chat_types::ChatMsg {
                    id: uuid.to_string(),
                    seq: (idx + 1) as i64,
                    kind: "user".into(),
                    content: text,
                    ..Default::default()
                });
            } else if kind == "assistant" {
                let msg_id = raw["message"]["id"].as_str();
                if let Some(blocks) = raw["message"]["content"].as_array() {
                    for (b, block) in blocks.iter().enumerate() {
                        if block["type"].as_str() == Some("text") {
                            let text = block["text"].as_str().unwrap_or_default().to_string();
                            let id = msg_id
                                .map(|mid| format!("{mid}:text:{b}"))
                                .unwrap_or_else(|| uuid.to_string());
                            out.push(crate::agent::chat_types::ChatMsg {
                                id,
                                seq: (idx + 1) as i64,
                                kind: "assistant".into(),
                                content: text,
                                tool_flow_id: is_native_uuid(uuid).then(|| uuid.to_string()),
                                ..Default::default()
                            });
                        }
                    }
                }
            }
        }
        Ok(out)
    }
}

fn jsonl_lines(records: &[serde_json::Value]) -> String {
    records
        .iter()
        .map(|record| format!("{record}\n"))
        .collect()
}

#[test]
fn verifies_native_assistant_cursor_across_split_blocks_and_compaction_boundaries() {
    const SESSION: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const U_A: &str = "11111111-1111-4111-8111-000000000001";
    const A_THINK: &str = "11111111-1111-4111-8111-000000000002";
    const A_TEXT: &str = "11111111-1111-4111-8111-000000000003";
    const COMPACT: &str = "11111111-1111-4111-8111-000000000004";
    const SUMMARY: &str = "11111111-1111-4111-8111-000000000005";
    const U_B: &str = "22222222-2222-4222-8222-000000000001";
    const A_B: &str = "22222222-2222-4222-8222-000000000002";
    const U_C: &str = "33333333-3333-4333-8333-000000000001";
    const A_C: &str = "33333333-3333-4333-8333-000000000002";

    let jsonl = jsonl_lines(&[
        serde_json::json!({"sessionId": SESSION, "type": "user", "uuid": U_A, "parentUuid": null, "message": {"role": "user", "content": "Prompt A"}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_THINK, "parentUuid": U_A, "message": {"id": "msg_a", "role": "assistant", "content": [{"type": "thinking", "thinking": "hmm"}], "stop_reason": null}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_TEXT, "parentUuid": A_THINK, "message": {"id": "msg_a", "role": "assistant", "content": [{"type": "text", "text": "Reply A"}], "stop_reason": "end_turn"}}),
        serde_json::json!({"sessionId": SESSION, "type": "system", "subtype": "compact_boundary", "uuid": COMPACT, "parentUuid": null, "logicalParentUuid": A_TEXT}),
        serde_json::json!({"sessionId": SESSION, "type": "user", "isCompactSummary": true, "uuid": SUMMARY, "parentUuid": COMPACT, "message": {"role": "user", "content": "Summary"}}),
        serde_json::json!({"sessionId": SESSION, "type": "user", "uuid": U_B, "parentUuid": SUMMARY, "message": {"role": "user", "content": "Prompt B"}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_B, "parentUuid": U_B, "message": {"id": "msg_b", "role": "assistant", "content": [{"type": "text", "text": "Reply B"}], "stop_reason": "end_turn"}}),
        serde_json::json!({"sessionId": SESSION, "type": "user", "uuid": U_C, "parentUuid": A_B, "message": {"role": "user", "content": "Prompt C"}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_C, "parentUuid": U_C, "message": {"id": "msg_c", "role": "assistant", "content": [{"type": "text", "text": "Reply C"}], "stop_reason": "end_turn"}}),
        serde_json::json!({"sessionId": SESSION, "type": "custom-title", "uuid": "44444444-4444-4444-8444-000000000001", "customTitle": "Thread"}),
    ]);

    let verified_a = verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_TEXT).unwrap();
    assert_eq!(verified_a.cursor_uuid, A_TEXT);
    assert_eq!(verified_a.message_id.as_deref(), Some("msg_a"));

    let verified_b = verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_B).unwrap();
    assert_eq!(verified_b.cursor_uuid, A_B);
    assert_eq!(verified_b.prefix_record_count, 7);

    let verified_c = verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_C).unwrap();
    assert_eq!(verified_c.cursor_uuid, A_C);

    // Reject thinking-only block, user message, compaction boundary, and compaction summary.
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_THINK)
        .unwrap_err()
        .starts_with("cursor_partial_or_incomplete:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, U_B)
        .unwrap_err()
        .starts_with("cursor_not_assistant:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, COMPACT)
        .unwrap_err()
        .starts_with("cursor_not_assistant:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, SUMMARY)
        .unwrap_err()
        .starts_with("cursor_not_assistant:"));
}

#[test]
fn rejects_missing_foreign_synthetic_partial_ambiguous_and_off_branch_cursors() {
    const SESSION: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const FOREIGN: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const U1: &str = "10000000-0000-4000-8000-000000000001";
    const A_SYNTH: &str = "10000000-0000-4000-8000-000000000002";
    const A_SIDE: &str = "10000000-0000-4000-8000-000000000003";
    const A_META: &str = "10000000-0000-4000-8000-000000000004";
    const A_TOOL_TEXT: &str = "10000000-0000-4000-8000-000000000005";
    const A_TOOL_USE: &str = "10000000-0000-4000-8000-000000000006";
    const U_TOOL_RES: &str = "10000000-0000-4000-8000-000000000007";
    const A_ORPHAN: &str = "10000000-0000-4000-8000-000000000008";
    const A_FINAL: &str = "10000000-0000-4000-8000-000000000009";
    const A_MISSING: &str = "99999999-9999-4999-8999-999999999999";

    let jsonl = jsonl_lines(&[
        serde_json::json!({"sessionId": SESSION, "type": "user", "uuid": U1, "parentUuid": null, "message": {"role": "user", "content": "Run tool"}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_SYNTH, "parentUuid": U1, "message": {"id": "msg_synth", "model": "<synthetic>", "role": "assistant", "content": [{"type": "text", "text": "Synthetic"}]}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "isSidechain": true, "uuid": A_SIDE, "parentUuid": U1, "message": {"id": "msg_side", "role": "assistant", "content": [{"type": "text", "text": "Sidechain"}]}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "isMeta": true, "uuid": A_META, "parentUuid": U1, "message": {"id": "msg_meta", "role": "assistant", "content": [{"type": "text", "text": "Meta"}]}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_ORPHAN, "parentUuid": U1, "message": {"id": "msg_orphan", "role": "assistant", "content": [{"type": "text", "text": "Abandoned branch"}]}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_TOOL_TEXT, "parentUuid": U1, "message": {"id": "msg_tool", "role": "assistant", "content": [{"type": "text", "text": "Checking..."}], "stop_reason": null}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_TOOL_USE, "parentUuid": A_TOOL_TEXT, "message": {"id": "msg_tool", "role": "assistant", "content": [{"type": "tool_use", "id": "tu_1", "name": "Read", "input": {}}], "stop_reason": "tool_use"}}),
        serde_json::json!({"sessionId": SESSION, "type": "user", "uuid": U_TOOL_RES, "parentUuid": A_TOOL_USE, "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": "ok"}]}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_FINAL, "parentUuid": U_TOOL_RES, "message": {"id": "msg_final", "role": "assistant", "content": [{"type": "text", "text": "Done"}], "stop_reason": "end_turn"}}),
    ]);

    for bad in ["", "latest", "turn:1", "msg_final:text:0", "hist-1"] {
        assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, bad)
            .unwrap_err()
            .starts_with("invalid_cursor:"));
    }
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_MISSING)
        .unwrap_err()
        .starts_with("cursor_missing:"));
    assert!(verify_native_assistant_cursor_jsonl(FOREIGN, &jsonl, A_FINAL)
        .unwrap_err()
        .starts_with("session_mismatch:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_SIDE)
        .unwrap_err()
        .starts_with("cursor_synthetic_or_meta:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_META)
        .unwrap_err()
        .starts_with("cursor_synthetic_or_meta:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_ORPHAN)
        .unwrap_err()
        .starts_with("cursor_stale_or_off_branch:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_SYNTH)
        .unwrap_err()
        .starts_with("cursor_stale_or_off_branch:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_TOOL_TEXT)
        .unwrap_err()
        .starts_with("cursor_partial_or_incomplete:"));
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_TOOL_USE)
        .unwrap_err()
        .starts_with("cursor_partial_or_incomplete:"));
    assert_eq!(
        verify_native_assistant_cursor_jsonl(SESSION, &jsonl, A_FINAL)
            .unwrap()
            .cursor_uuid,
        A_FINAL
    );

    // Duplicate UUID fails closed as ambiguous.
    let dup = jsonl_lines(&[
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_FINAL, "message": {"id": "msg_1", "role": "assistant", "content": [{"type": "text", "text": "One"}]}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_FINAL, "message": {"id": "msg_2", "role": "assistant", "content": [{"type": "text", "text": "Two"}]}}),
    ]);
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &dup, A_FINAL)
        .unwrap_err()
        .starts_with("cursor_ambiguous:"));

    // Synthetic assistant model on the active chain fails closed as synthetic.
    let synth_on_chain = jsonl_lines(&[
        serde_json::json!({"sessionId": SESSION, "type": "user", "uuid": U1, "parentUuid": null, "message": {"role": "user", "content": "Hi"}}),
        serde_json::json!({"sessionId": SESSION, "type": "assistant", "uuid": A_SYNTH, "parentUuid": U1, "message": {"id": "msg_synth", "model": "<synthetic>", "role": "assistant", "content": [{"type": "text", "text": "Synthetic"}]}}),
    ]);
    assert!(verify_native_assistant_cursor_jsonl(SESSION, &synth_on_chain, A_SYNTH)
        .unwrap_err()
        .starts_with("cursor_synthetic_or_meta:"));
}

#[test]
fn stored_fork_snapshot_slices_prefix_inclusive_and_switches_to_child_history_without_mutating_parent() {
    const SOURCE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const CHILD: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const U_A: &str = "11111111-1111-4111-8111-111111111111";
    const A_A: &str = "11111111-1111-4111-8111-111111111112";
    const U_B: &str = "22222222-2222-4222-8222-222222222221";
    const A_B: &str = "22222222-2222-4222-8222-222222222222";
    const U_C: &str = "33333333-3333-4333-8333-333333333331";
    const A_C: &str = "33333333-3333-4333-8333-333333333332";
    const U_D: &str = "44444444-4444-4444-8444-444444444441";
    const A_D: &str = "44444444-4444-4444-8444-444444444442";

    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().to_string_lossy().into_owned();
    let parent_path = root.path().join(format!("{SOURCE}.claude.jsonl"));
    let parent_jsonl = jsonl_lines(&[
        serde_json::json!({"sessionId": SOURCE, "type": "user", "uuid": U_A, "parentUuid": null, "message": {"role": "user", "content": "A prompt"}}),
        serde_json::json!({"sessionId": SOURCE, "type": "assistant", "uuid": A_A, "parentUuid": U_A, "message": {"id": "msg_a", "role": "assistant", "content": [{"type": "text", "text": "A reply"}]}}),
        serde_json::json!({"sessionId": SOURCE, "type": "user", "uuid": U_B, "parentUuid": A_A, "message": {"role": "user", "content": "B prompt"}}),
        serde_json::json!({"sessionId": SOURCE, "type": "assistant", "uuid": A_B, "parentUuid": U_B, "message": {"id": "msg_b", "role": "assistant", "content": [{"type": "text", "text": "B reply"}]}}),
        serde_json::json!({"sessionId": SOURCE, "type": "user", "uuid": U_C, "parentUuid": A_B, "message": {"role": "user", "content": "C prompt"}}),
        serde_json::json!({"sessionId": SOURCE, "type": "assistant", "uuid": A_C, "parentUuid": U_C, "message": {"id": "msg_c", "role": "assistant", "content": [{"type": "text", "text": "C reply"}]}}),
    ]);
    std::fs::write(&parent_path, &parent_jsonl).unwrap();

    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("claude-cursor-stored-fixture".into());
        tab.agent_session_id = Some(CHILD.into());
        tab.fork_source_session_id = Some(SOURCE.into());
        tab.agent_runtime_config = Some(serde_json::json!({ "forkCursor": A_B }));
        tab.cwd = Some(cwd.clone());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "claude-cursor-stored-fixture".into(),
            session_id: CHILD.into(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(ClaudeCursorStoredProvider));

    // Before child transcript materializes, child snapshot retains ONLY prefix A/B inclusive (never C).
    let (rows, total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(total, 4);
    assert_eq!(
        rows.iter().map(|r| r.content.as_str()).collect::<Vec<_>>(),
        ["A prompt", "A reply", "B prompt", "B reply"]
    );
    assert!(rows
        .iter()
        .all(|r| r.inherited_from_session_id.as_deref() == Some(SOURCE)));

    // Missing cursor fails closed instead of leaking full parent transcript.
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_runtime_config = Some(serde_json::json!({ "forkCursor": "99999999-9999-4999-8999-999999999999" }));
    assert!(super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0)
        .unwrap_err()
        .starts_with("cursor_missing:"));

    // Restore valid cursor and materialize child A/B/D transcript; child reads only its own A/B/D and parent remains A/B/C.
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_runtime_config = Some(serde_json::json!({ "forkCursor": A_B }));
    let child_path = root.path().join(format!("{CHILD}.claude.jsonl"));
    let child_jsonl = jsonl_lines(&[
        serde_json::json!({"sessionId": CHILD, "type": "user", "uuid": U_A, "parentUuid": null, "message": {"role": "user", "content": "A prompt"}}),
        serde_json::json!({"sessionId": CHILD, "type": "assistant", "uuid": A_A, "parentUuid": U_A, "message": {"id": "msg_a", "role": "assistant", "content": [{"type": "text", "text": "A reply"}]}}),
        serde_json::json!({"sessionId": CHILD, "type": "user", "uuid": U_B, "parentUuid": A_A, "message": {"role": "user", "content": "B prompt"}}),
        serde_json::json!({"sessionId": CHILD, "type": "assistant", "uuid": A_B, "parentUuid": U_B, "message": {"id": "msg_b", "role": "assistant", "content": [{"type": "text", "text": "B reply"}]}}),
        serde_json::json!({"sessionId": CHILD, "type": "user", "uuid": U_D, "parentUuid": A_B, "message": {"role": "user", "content": "D prompt"}}),
        serde_json::json!({"sessionId": CHILD, "type": "assistant", "uuid": A_D, "parentUuid": U_D, "message": {"id": "msg_d", "role": "assistant", "content": [{"type": "text", "text": "D reply"}]}}),
    ]);
    std::fs::write(&child_path, &child_jsonl).unwrap();

    let (own_rows, own_total) = super::super::tab_chat_snapshot(&fixture.service, &tab_id, 0).unwrap();
    assert_eq!(own_total, 6);
    assert_eq!(
        own_rows.iter().map(|r| r.content.as_str()).collect::<Vec<_>>(),
        ["A prompt", "A reply", "B prompt", "B reply", "D prompt", "D reply"]
    );
    assert!(own_rows.iter().all(|r| r.inherited_from_session_id.is_none()));
    assert_eq!(std::fs::read_to_string(&parent_path).unwrap(), parent_jsonl);
}

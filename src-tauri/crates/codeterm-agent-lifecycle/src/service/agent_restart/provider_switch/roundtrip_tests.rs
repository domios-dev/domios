use super::*;
use crate::agent::chat_types::ChatMsg;
use crate::agent::provider::{
    AgentLaunchParams, AgentProvider, ProviderDescriptor, ReadinessStrategy, TaskDelivery,
};
use crate::agent::test_provider::MockProvider;
use crate::multiplexer::types::{ContextEpochArchive, ContextEpochBoundary, ProviderSessionVisit};
use crate::service::messenger::switch_handoff::SwitchSourceAuthority;
use crate::service::tab_chat::chatbackend_history::{self, ChatBackendHistory};
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::agent_runtime::AgentRuntimeCapability;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use codeterm_types::pty::BootStage;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

pub(super) struct StoredRuntimeProvider(MockProvider);

impl StoredRuntimeProvider {
    pub(super) fn new(id: &str) -> Self {
        Self(MockProvider::new(id))
    }
}

impl AgentProvider for StoredRuntimeProvider {
    fn id(&self) -> &str {
        self.0.id()
    }
    fn display_name(&self) -> &str {
        "Stored Runtime Fixture"
    }
    fn describe(&self) -> ProviderDescriptor {
        let mut descriptor = self.0.describe();
        descriptor.transport = ProviderTransport::ChatBackend;
        descriptor.agent_runtime = self.agent_runtime();
        descriptor
    }
    fn build_launch_command(&self, params: &AgentLaunchParams) -> String {
        self.0.build_launch_command(params)
    }
    fn build_resume_command(&self, session_id: &str, skip_permissions: bool) -> Option<String> {
        self.0.build_resume_command(session_id, skip_permissions)
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        self.0.readiness_strategy()
    }
    fn task_delivery(&self) -> TaskDelivery {
        self.0.task_delivery()
    }
    fn detect_from_title(&self, title: &str) -> bool {
        self.0.detect_from_title(title)
    }
    fn detect_from_output(&self, text: &str) -> bool {
        self.0.detect_from_output(text)
    }
    fn detect_session_id(
        &self,
        cwd: &str,
        exclude: &[String],
        max_age: Option<Duration>,
    ) -> Option<String> {
        self.0.detect_session_id(cwd, exclude, max_age)
    }
    fn session_file_path(&self, cwd: &str, session_id: &str) -> Option<PathBuf> {
        Some(PathBuf::from(cwd).join(format!("{session_id}.runtime")))
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(
            serde_json::from_value(serde_json::json!({
                "storedHistory": true,
                "runtime": "stdio-jsonrpc",
                "command": {"binary": "git", "args": []},
                "requestMethods": {"initialize": ["initialize"]},
                "notificationMethods": []
            }))
            .unwrap(),
        )
    }
    fn runtime_stored_history_available(&self, cwd: &str, session_id: &str) -> bool {
        self.session_file_path(cwd, session_id)
            .is_some_and(|path| path.is_file())
    }
    fn runtime_stored_history(
        &self,
        session_id: &str,
        records: &str,
    ) -> Result<Vec<ChatMsg>, String> {
        let mut out = Vec::new();
        for line in records.lines().filter(|line| !line.trim().is_empty()) {
            let value: serde_json::Value =
                serde_json::from_str(line).map_err(|error| error.to_string())?;
            if value["session"].as_str() != Some(session_id) {
                return Err("Stored runtime transcript belongs to another session".into());
            }
            let batch: Vec<ChatMsg> = serde_json::from_value(value["messages"].clone())
                .map_err(|error| error.to_string())?;
            out.extend(batch);
        }
        Ok(out)
    }
}

fn register_profile_runtime(svc: &ServiceContext, provider_id: &str) {
    // Manifest validation forbids shell binaries; use a real non-shell executable on PATH.
    let binary = "git";
    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id": provider_id,
            "version": "1.0.0",
            "displayName": "Profile Runtime Fixture",
            "binaryName": binary,
            "capabilities": {
                "agentProvider": true,
                "chatBackend": {
                    "enabled": true,
                    "spawnable": true,
                    "sessionConfig": true,
                    "agentTasks": false
                },
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "command": {"binary": binary, "args": []},
                    "launchProfiles": {
                        "profile-a": {
                            "binary": binary,
                            "args": []
                        }
                    },
                    "requestMethods": {"initialize": ["initialize"]},
                    "notificationMethods": []
                }
            },
            "permissions": {
                "subprocess": {"allow": [binary]}
            }
        })
        .to_string(),
    )
    .unwrap();
    svc.agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(provider_id, "module.exports = {};".into()).unwrap()),
        )));
}

#[test]
fn roundtrip_stored_runtime_to_profile_runtime_and_back_preserves_handoff_and_reentry() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let id = mux.resolve_tab_id("general").unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_provider = format!("stored-rt-{}", uuid::Uuid::new_v4());
    let profile_provider = format!("profile-rt-{}", uuid::Uuid::new_v4());
    let stored_session = "stored-session-1";
    let profile_session = format!("profile-session-{}", uuid::Uuid::new_v4());

    let stored_record = serde_json::json!({
        "session": stored_session,
        "messages": [
            {
                "id": "m-1",
                "type": "user",
                "content": "initial general prompt",
                "runtimeSourceItemId": "item-1"
            }
        ]
    });
    std::fs::write(
        cwd.path().join(format!("{stored_session}.runtime")),
        format!("{stored_record}\n"),
    )
    .unwrap();

    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.cwd = Some(cwd_str);
        tab.agent_type = Some(stored_provider.clone());
        tab.agent_session_id = Some(stored_session.into());
        tab.session_binding_nonce = Some("stored-nonce-1".into());
        tab.reported_session_binding_nonce = Some("stored-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: stored_provider.clone(),
            session_id: stored_session.into(),
        };
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_provider)));
    register_profile_runtime(&fixture.service, &profile_provider);

    // Phase 1: stored_provider -> profile_provider/profile-a (retire + archive stored visit).
    let stored_snapshot = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let stored_authority = SwitchSourceAuthority::admitted(&stored_snapshot);
    fixture
        .service
        .finish_provider_switch_source_exit(&stored_authority, false)
        .unwrap();
    fixture
        .service
        .archive_provider_switch_source(&id, &stored_snapshot)
        .unwrap();
    let after_forward = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    assert_eq!(after_forward.context_epoch_archives.len(), 1);
    assert!(after_forward.context_epoch_archives[0].visit.is_some());

    // Phase 2: profile_provider/profile-a is active with a retained turn, then switches back to stored_provider.
    let profile_archive_path =
        chatbackend_history::archive_path(&profile_provider, &profile_session);
    let _ = std::fs::remove_file(&profile_archive_path);
    ChatBackendHistory::open_at(profile_archive_path.clone())
        .try_upsert(&[
            ChatMsg {
                id: "handoff".into(),
                seq: 0,
                kind: "user".into(),
                content: format!(
                    "<domios from=\"system\" context=\"{}\">forward handoff</domios>",
                    crate::service::provider_handoff::input::HANDOFF_CONTEXT
                ),
                from_context: Some(crate::service::provider_handoff::input::HANDOFF_CONTEXT.into()),
                ..Default::default()
            },
            ChatMsg {
                id: "turn-1".into(),
                seq: 1,
                kind: "assistant".into(),
                content: "opaque profile-runtime reply".into(),
                ..Default::default()
            },
        ])
        .unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some(profile_provider.clone());
        tab.agent_session_id = Some(profile_session.clone());
        tab.session_binding_nonce = Some("profile-nonce-1".into());
        tab.reported_session_binding_nonce = Some("profile-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: profile_provider.clone(),
            session_id: profile_session.clone(),
        };
        tab.agent_runtime_config = Some(serde_json::json!({"launchProfile": "profile-a"}));
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    let profile_snapshot = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let selection =
        model::resolve_return(&fixture.service, &profile_snapshot, &stored_provider, None).unwrap();
    let return_target = model::return_visit(
        &profile_snapshot.context_epoch_archives,
        &selection.context(&profile_snapshot, &stored_provider, None, None),
    )
    .unwrap()
    .cloned()
    .expect("prior stored-history visit must be selected on return");
    crate::service::tab_chat::session_segments::validate_resume_visit(
        &fixture.service,
        &id,
        &return_target,
    )
    .unwrap();
    let profile_authority = SwitchSourceAuthority::admitted(&profile_snapshot);
    fixture
        .service
        .finish_provider_switch_source_exit(&profile_authority, false)
        .unwrap();
    let handoff = finalize_retired_source_handoff(
        &fixture.service,
        &profile_snapshot,
        &profile_authority,
        &stored_provider,
        None,
        std::path::Path::new("archive-token"),
        SwitchHandoffMode::Return(&return_target),
        None,
    )
    .expect("switch-back after host-retained profile runtime must succeed");
    let frame = codeterm_wire::message_markers::parse_host_injected(&handoff.text()).unwrap();
    let parts: Vec<_> = frame.payload.split("\n\n").collect();
    let context: serde_json::Value = serde_json::from_str(parts[1]).unwrap();
    assert_eq!(context["intervening_history"]["intervening_visits"], 1);
    assert_eq!(
        context["intervening_history"]["visits"][0]["session_id"],
        profile_session
    );
    assert!(context["intervening_history"]["visits"][0]["before_offset"].is_null());
    assert!(frame.payload.contains("opaque profile-runtime reply"));
    assert!(!frame.payload.contains("forward handoff"));

    // Phase 3: back on stored_provider, re-entering profile_provider/profile-a sees no unverified resume error.
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        assert_eq!(tab.context_epoch_archives.len(), 2);
        assert!(tab.context_epoch_archives[1].visit.is_none());
        tab.agent_type = Some(stored_provider.clone());
        tab.agent_session_id = Some(stored_session.into());
        tab.session_binding_nonce = Some("stored-nonce-2".into());
        tab.reported_session_binding_nonce = Some("stored-nonce-2".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: stored_provider.clone(),
            session_id: stored_session.into(),
        };
        tab.agent_runtime_config = None;
        tab.boot_stage = Some(BootStage::AgentReady);
    }
    assert!(!model::has_resumable_visit_history(
        &fixture.service,
        &profile_provider,
        ContextEpochTransport::ChatBackend
    ));
    let reentry_sessions = fixture
        .service
        .provider_switch_sessions(&id, &profile_provider, Some("profile-a"))
        .expect("re-entering a host-retained profile runtime must not fail on prior visit: None");
    assert!(reentry_sessions.is_empty());

    let _ = std::fs::remove_file(profile_archive_path);
}

#[test]
fn source_retirement_failure_rolls_back_main_cleanly_without_leaving_half_retired_state() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let id = mux.resolve_tab_id("general").unwrap();
    let stored_provider = format!("stored-rb-{}", uuid::Uuid::new_v4());
    let profile_provider = format!("profile-rb-{}", uuid::Uuid::new_v4());
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();

    let return_target = ContextEpochArchive {
        provider: stored_provider.clone(),
        cwd: cwd_str.clone(),
        session_id: "stored-session-1".into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: "visit-stored".into(),
            tab_id: id.clone(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 1,
            start_after: None,
            end_at: None,
            end_offset: Some(10),
            start_digest: None,
            end_digest: None,
            source_identity: Some("structured:stored-session-1".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    let foreign_intervening = ContextEpochArchive {
        provider: "foreign-provider".into(),
        cwd: cwd_str.clone(),
        session_id: "foreign-session".into(),
        transport: ContextEpochTransport::AgentProvider,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: "visit-foreign".into(),
            tab_id: "other-tab".into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 2,
            start_after: None,
            end_at: None,
            end_offset: None,
            start_digest: None,
            end_digest: None,
            source_identity: Some("identity".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };
    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.cwd = Some(cwd_str);
        tab.agent_type = Some(profile_provider.clone());
        tab.agent_type_locked = true;
        tab.agent_session_id = Some("profile-session-1".into());
        tab.session_binding_nonce = Some("profile-nonce-1".into());
        tab.reported_session_binding_nonce = Some("profile-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: profile_provider.clone(),
            session_id: "profile-session-1".into(),
        };
        tab.agent_runtime_config = Some(serde_json::json!({"launchProfile": "profile-a"}));
        tab.context_epoch_archives = vec![return_target.clone(), foreign_intervening];
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_provider)));
    register_profile_runtime(&fixture.service, &profile_provider);

    let before = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let authority = SwitchSourceAuthority::admitted(&before);
    fixture
        .service
        .finish_provider_switch_source_exit(&authority, false)
        .unwrap();

    // Confirm retirement wiped identity before finalize_retired_source_handoff fails.
    {
        let retired = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
        assert!(retired.agent_type.is_none());
        assert_eq!(retired.boot_stage, Some(BootStage::ShellReady));
    }

    let error = finalize_retired_source_handoff(
        &fixture.service,
        &before,
        &authority,
        &stored_provider,
        None,
        std::path::Path::new("archive-token"),
        SwitchHandoffMode::Return(&return_target),
        None,
    )
    .unwrap_err();
    assert!(
        error.starts_with("provider_switch_history_unverified:"),
        "{error}"
    );

    let rolled_back = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    assert_eq!(
        rolled_back.agent_type.as_deref(),
        Some(profile_provider.as_str())
    );
    assert_eq!(
        rolled_back.agent_session_id.as_deref(),
        Some("profile-session-1")
    );
    assert_eq!(rolled_back.backing, before.backing);
    assert_eq!(
        crate::service::agent_runtime::launch_profile::of_tab(&rolled_back).as_deref(),
        Some("profile-a")
    );
    assert_eq!(rolled_back.boot_stage, Some(BootStage::SpawnFailed));
    assert!(rolled_back
        .boot_failure_reason
        .as_deref()
        .is_some_and(|reason| reason.starts_with("provider_switch_history_unverified:")));
    assert!(!rolled_back.launch_session_authenticated());
    assert_eq!(
        rolled_back.context_epoch_archives,
        before.context_epoch_archives
    );
    assert!(crate::service::agent_runtime::liveness::revivable(
        &fixture.service,
        &id
    ));
    assert!(crate::service::agent_runtime::authority::verifies(
        &fixture.service,
        &id,
        &profile_provider,
        "profile-nonce-1"
    ));

    // A superseded tab must never be overwritten by rollback.
    let superseded_authority = SwitchSourceAuthority::admitted(&before);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some("replacement-provider".into());
        tab.agent_session_id = Some("replacement-session".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "replacement-provider".into(),
            session_id: "replacement-session".into(),
        };
    }
    assert!(!model::rollback_failed_source_retirement(
        &fixture.service,
        &superseded_authority,
        "stale error"
    ));
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .agent_type
            .as_deref(),
        Some("replacement-provider")
    );
}

#[test]
fn stored_runtime_rows_without_explicit_source_cursor_roundtrip_and_slice_cleanly() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let id = mux.resolve_tab_id("general").unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_provider = format!("stored-cursorless-{}", uuid::Uuid::new_v4());
    let profile_provider = format!("profile-cursorless-{}", uuid::Uuid::new_v4());
    let stored_session = "stored-session-cursorless";
    let profile_session = format!("profile-session-{}", uuid::Uuid::new_v4());
    let pre_switch_id = "msg_03bee4c66d0d006c016b15864e9bbc87d28761676fe0948c8c";

    // Real target_b runtime_stored_records rows carry id + seq with source_record=None and runtime_source_item_id=None.
    let initial_transcript = serde_json::json!({
        "session": stored_session,
        "messages": [
            {
                "id": pre_switch_id,
                "type": "assistant",
                "seq": 12,
                "content": "target_b pre-switch reply"
            }
        ]
    });
    let transcript_path = cwd.path().join(format!("{stored_session}.runtime"));
    std::fs::write(&transcript_path, format!("{initial_transcript}\n")).unwrap();

    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.cwd = Some(cwd_str);
        tab.agent_type = Some(stored_provider.clone());
        tab.agent_session_id = Some(stored_session.into());
        tab.session_binding_nonce = Some("stored-nonce-1".into());
        tab.reported_session_binding_nonce = Some("stored-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: stored_provider.clone(),
            session_id: stored_session.into(),
        };
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_provider)));
    register_profile_runtime(&fixture.service, &profile_provider);

    // Leg 1: stored_provider -> profile_provider/profile-a derives Structured cursor from row.id.
    let stored_snapshot = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let stored_authority = SwitchSourceAuthority::admitted(&stored_snapshot);
    fixture
        .service
        .finish_provider_switch_source_exit(&stored_authority, false)
        .unwrap();
    fixture
        .service
        .archive_provider_switch_source(&id, &stored_snapshot)
        .expect("stored runtime rows with stable id must produce a valid visit cursor");
    let archived = fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(archived.len(), 1);
    let visit = archived[0].visit.as_ref().unwrap();
    assert_eq!(
        visit.end_at,
        Some(codeterm_types::agent::delivery::SourceRecord::Structured {
            thread_id: stored_session.into(),
            item_id: pre_switch_id.into(),
        })
    );
    assert_eq!(
        visit.source_identity.as_deref(),
        Some("structured:stored-session-cursorless")
    );

    // Leg 2: profile_provider/profile-a -> stored_provider succeeds cleanly.
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some(profile_provider.clone());
        tab.agent_session_id = Some(profile_session.clone());
        tab.session_binding_nonce = Some("profile-nonce-1".into());
        tab.reported_session_binding_nonce = Some("profile-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: profile_provider.clone(),
            session_id: profile_session,
        };
        tab.agent_runtime_config = Some(serde_json::json!({"launchProfile": "profile-a"}));
        tab.boot_stage = Some(BootStage::AgentReady);
    }
    let profile_snapshot = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let selection =
        model::resolve_return(&fixture.service, &profile_snapshot, &stored_provider, None).unwrap();
    let return_target = model::return_visit(
        &profile_snapshot.context_epoch_archives,
        &selection.context(&profile_snapshot, &stored_provider, None, None),
    )
    .unwrap()
    .cloned()
    .expect("prior stored runtime visit must be resumable");
    crate::service::tab_chat::session_segments::validate_resume_visit(
        &fixture.service,
        &id,
        &return_target,
    )
    .unwrap();
    let profile_authority = SwitchSourceAuthority::admitted(&profile_snapshot);
    fixture
        .service
        .finish_provider_switch_source_exit(&profile_authority, false)
        .unwrap();
    finalize_retired_source_handoff(
        &fixture.service,
        &profile_snapshot,
        &profile_authority,
        &stored_provider,
        None,
        std::path::Path::new("archive-token"),
        SwitchHandoffMode::Return(&return_target),
        None,
    )
    .expect("switch-back after profile runtime must succeed");

    // Post-return: append a new stored record line so pre-switch offset stays valid and
    // current_visit_messages slices strictly after pre_switch_id with zero duplication or loss.
    let post_return_record = serde_json::json!({
        "session": stored_session,
        "messages": [
            {
                "id": "msg_post_return",
                "type": "assistant",
                "seq": 13,
                "content": "target_b post-return reply"
            }
        ]
    });
    std::fs::write(
        &transcript_path,
        format!("{initial_transcript}\n{post_return_record}\n"),
    )
    .unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some(stored_provider.clone());
        tab.agent_session_id = Some(stored_session.into());
        tab.session_binding_nonce = Some("stored-nonce-2".into());
        tab.reported_session_binding_nonce = Some("stored-nonce-2".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: stored_provider,
            session_id: stored_session.into(),
        };
        tab.agent_runtime_config = None;
        tab.boot_stage = Some(BootStage::AgentReady);
    }
    let returned_tab = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let archives = returned_tab.context_epoch_archives.clone();
    let archived_rows = crate::service::tab_chat::session_segments::archived_provider_sessions(
        &fixture.service,
        &id,
        &archives,
        stored_session,
    );
    assert!(archived_rows
        .iter()
        .any(|row| row.content == "target_b pre-switch reply"));
    assert!(!archived_rows
        .iter()
        .any(|row| row.content == "target_b post-return reply"));

    let current_rows = crate::service::tab_chat::session_segments::current_visit_messages(
        &fixture.service,
        &archives,
        &returned_tab,
        Vec::new(),
    )
    .unwrap();
    assert_eq!(
        current_rows
            .iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["target_b post-return reply"]
    );
}

#[test]
fn roundtrip_short_reentered_visit_emits_zero_history_gap_between_acp_and_target_b() {
    use std::io::Write;

    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let id = mux.resolve_tab_id("general").unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_provider = format!("stored-gap-{}", uuid::Uuid::new_v4());
    let profile_provider = format!("profile-gap-{}", uuid::Uuid::new_v4());
    let stored_session = "stored-session-large";
    let profile_session = format!("profile-session-{}", uuid::Uuid::new_v4());
    let transcript_path = cwd.path().join(format!("{stored_session}.runtime"));

    // Build a >1 MiB Visit 0 transcript so read_window returns start > 0.
    let pad = "p".repeat(100_000);
    let mut file = std::fs::File::create(&transcript_path).unwrap();
    for index in 0..16 {
        let line = serde_json::json!({
            "session": stored_session,
            "messages": [
                {
                    "id": format!("v0-msg-{index:02}"),
                    "type": "assistant",
                    "seq": index,
                    "content": format!("visit-0-{index:02} {pad}")
                }
            ]
        });
        writeln!(file, "{line}").unwrap();
    }
    drop(file);
    assert!(
        std::fs::metadata(&transcript_path).unwrap().len() > 1024 * 1024,
        "Visit 0 fixture must exceed 1 MiB window so start > 0"
    );

    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.cwd = Some(cwd_str);
        tab.agent_type = Some(stored_provider.clone());
        tab.agent_session_id = Some(stored_session.into());
        tab.session_binding_nonce = Some("stored-nonce-1".into());
        tab.reported_session_binding_nonce = Some("stored-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: stored_provider.clone(),
            session_id: stored_session.into(),
        };
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_provider)));
    register_profile_runtime(&fixture.service, &profile_provider);

    // Leg 1: Visit 0 (TargetB >1 MiB) -> Visit 1 (ACP/profile).
    let stored_snapshot = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let stored_authority = SwitchSourceAuthority::admitted(&stored_snapshot);
    fixture
        .service
        .finish_provider_switch_source_exit(&stored_authority, false)
        .unwrap();
    fixture
        .service
        .archive_provider_switch_source(&id, &stored_snapshot)
        .unwrap();

    let profile_archive_path =
        chatbackend_history::archive_path(&profile_provider, &profile_session);
    let _ = std::fs::remove_file(&profile_archive_path);
    ChatBackendHistory::open_at(profile_archive_path.clone())
        .try_upsert(&[ChatMsg {
            id: "acp-turn-1".into(),
            seq: 0,
            kind: "assistant".into(),
            content: "acp middle visit reply".into(),
            ..Default::default()
        }])
        .unwrap();

    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some(profile_provider.clone());
        tab.agent_session_id = Some(profile_session.clone());
        tab.session_binding_nonce = Some("profile-nonce-1".into());
        tab.reported_session_binding_nonce = Some("profile-nonce-1".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: profile_provider.clone(),
            session_id: profile_session,
        };
        tab.agent_runtime_config = Some(serde_json::json!({"launchProfile": "profile-a"}));
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    // Leg 2: Visit 1 (ACP/profile) -> Visit 2 (TargetB, short 3-message return).
    let profile_snapshot = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let profile_authority = SwitchSourceAuthority::admitted(&profile_snapshot);
    fixture
        .service
        .finish_provider_switch_source_exit(&profile_authority, false)
        .unwrap();
    fixture
        .service
        .archive_provider_switch_source(&id, &profile_snapshot)
        .unwrap();

    let mut append = std::fs::OpenOptions::new()
        .append(true)
        .open(&transcript_path)
        .unwrap();
    for (seq, text) in [
        (11, "visit-2-handoff"),
        (12, "visit-2-reply-1"),
        (13, "visit-2-reply-2"),
    ] {
        let line = serde_json::json!({
            "session": stored_session,
            "messages": [
                {
                    "id": format!("v2-msg-{seq}"),
                    "type": "assistant",
                    "seq": seq,
                    "content": text
                }
            ]
        });
        writeln!(append, "{line}").unwrap();
    }
    drop(append);

    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some(stored_provider.clone());
        tab.agent_session_id = Some(stored_session.into());
        tab.session_binding_nonce = Some("stored-nonce-2".into());
        tab.reported_session_binding_nonce = Some("stored-nonce-2".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: stored_provider,
            session_id: stored_session.into(),
        };
        tab.agent_runtime_config = None;
        tab.boot_stage = Some(BootStage::AgentReady);
    }

    let (timeline, _) =
        crate::service::tab_chat::tab_chat_snapshot(&fixture.service, &id, 0).unwrap();
    let acp_index = timeline
        .iter()
        .position(|row| row.content == "acp middle visit reply")
        .expect("ACP Visit 1 must be present in timeline");
    let visit2_first_index = timeline
        .iter()
        .position(|row| row.content == "visit-2-handoff")
        .expect("TargetB Visit 2 must be present in timeline");
    assert!(acp_index < visit2_first_index);
    // Visit 0 itself is >1 MiB so its top gap exists before Visit 1, proving start > 0.
    assert!(
        timeline[..acp_index].iter().any(|row| {
            row.system_subtype.as_deref() == Some(crate::service::tab_chat::history_gap::SUBTYPE)
        }),
        "Visit 0 (>1 MiB) should retain its own top history_gap"
    );
    // Between Visit 1 (ACP) and Visit 2 (TargetB) — and throughout Visit 2 — ZERO history_gap rows!
    let gaps_after_acp: Vec<_> = timeline[acp_index..]
        .iter()
        .filter(|row| {
            row.system_subtype.as_deref() == Some(crate::service::tab_chat::history_gap::SUBTYPE)
        })
        .collect();
    assert!(
        gaps_after_acp.is_empty(),
        "short re-entered Visit 2 must emit zero history_gap markers after ACP: {gaps_after_acp:?}"
    );
    assert_eq!(
        timeline[visit2_first_index..]
            .iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["visit-2-handoff", "visit-2-reply-1", "visit-2-reply-2"]
    );

    let _ = std::fs::remove_file(profile_archive_path);
}

#[test]
fn source_without_a_turn_retires_without_history_and_used_source_still_needs_it() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let id = mux.resolve_tab_id("general").unwrap();
    let provider = format!("stored-unused-{}", uuid::Uuid::new_v4());
    let cwd = tempfile::tempdir().unwrap();
    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.cwd = Some(cwd.path().to_string_lossy().to_string());
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some("unused-session".into());
        tab.session_binding_nonce = Some("nonce".into());
        tab.reported_session_binding_nonce = Some("nonce".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: "unused-session".into(),
        };
        tab.agent_runtime_config = Some(serde_json::json!({"unusedThreadId": "unused-session"}));
        tab.boot_stage = Some(BootStage::AgentReady);
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&provider)));
    let unused = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let authority = SwitchSourceAuthority::admitted(&unused);
    fixture
        .service
        .finish_provider_switch_source_exit(&authority, false)
        .unwrap();
    fixture
        .service
        .archive_provider_switch_source(&id, &unused)
        .unwrap();
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .context_epoch_archives
        .is_empty());

    let mut used = unused;
    used.agent_runtime_config = Some(serde_json::json!({}));
    assert!(fixture
        .service
        .archive_provider_switch_source(&id, &used)
        .is_err());
}

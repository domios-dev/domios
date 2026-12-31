use super::roundtrip_tests::StoredRuntimeProvider;
use super::*;
use crate::agent::chat_types::{ChatMsg, ChatTimelineMarker};
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{ContextEpochArchive, ContextEpochBoundary, ProviderSessionVisit};
use crate::service::messenger::switch_handoff::SwitchSourceAuthority;
use crate::service::tab_chat::chatbackend_history::{self, ChatBackendHistory};
use crate::service::tab_chat::session_segments;
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use codeterm_types::pty::BootStage;
use std::path::PathBuf;
use std::sync::Arc;

mod structured_cuts;

struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn register_read_history_runtime(svc: &ServiceContext, provider_id: &str) {
    let binary = "git";
    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id": provider_id,
            "version": "1.0.0",
            "displayName": "Mirror Runtime Fixture",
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
                    "requestMethods": {
                        "initialize": ["initialize"],
                        "readHistory": ["session.messages"]
                    },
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

fn write_stored_session(
    cwd: &std::path::Path,
    session_id: &str,
    user_text: &str,
    assistant_text: &str,
) {
    let path = cwd.join(format!("{session_id}.runtime"));
    let line = serde_json::json!({
        "session": session_id,
        "messages": [
            {
                "id": format!("{session_id}-u1"),
                "type": "user",
                "content": user_text,
                "runtimeSourceItemId": format!("{session_id}-u1")
            },
            {
                "id": format!("{session_id}-a1"),
                "type": "assistant",
                "content": assistant_text,
                "runtimeSourceItemId": format!("{session_id}-a1")
            }
        ]
    });
    std::fs::write(path, format!("{line}\n")).unwrap();
}

fn write_fallback_mirror(
    provider: &str,
    session_id: &str,
    user_text: &str,
    assistant_text: &str,
) -> RemoveOnDrop {
    let path = chatbackend_history::runtime_fallback_path(provider, session_id);
    let _ = std::fs::remove_file(&path);
    let mut history = ChatBackendHistory::open_at(path.clone());
    history
        .snapshot(vec![
            ChatMsg {
                id: format!("{session_id}-handoff"),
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
                id: format!("{session_id}-u1"),
                seq: 1,
                kind: "user".into(),
                content: user_text.into(),
                ..Default::default()
            },
            ChatMsg {
                id: format!("{session_id}-a1"),
                seq: 2,
                kind: "assistant".into(),
                content: assistant_text.into(),
                ..Default::default()
            },
        ])
        .unwrap();
    RemoveOnDrop(path)
}

fn framed_handoff(body: &str) -> crate::service::messenger::AgentInput {
    prepare_handoff(&format!(
        "<domios from=\"system\" context=\"{}\">{body}</domios>",
        crate::service::provider_handoff::input::HANDOFF_CONTEXT
    ))
    .unwrap()
}

fn set_active_chat_backend(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &str,
    session_id: &str,
    nonce: &str,
) {
    let mut mux = svc.mux.write();
    let tab = mux.get_tab_mut(tab_id).unwrap();
    tab.agent_type = Some(provider.into());
    tab.agent_type_locked = true;
    tab.agent_session_id = Some(session_id.into());
    tab.session_binding_nonce = Some(nonce.into());
    tab.reported_session_binding_nonce = Some(nonce.into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: provider.into(),
        session_id: session_id.into(),
    };
    tab.boot_stage = Some(BootStage::AgentReady);
}

#[test]
fn stored_mirror_stored_writes_owned_retained_visit_and_returns_with_mirror_rows() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_a = format!("stored-a-fix-{}", uuid::Uuid::new_v4());
    let mirror_rt = format!("mirror-fix-{}", uuid::Uuid::new_v4());
    let stored_a_session = "stored-a-s1";
    let mirror_session = format!("mirror-s1-{}", uuid::Uuid::new_v4());
    write_stored_session(cwd.path(), stored_a_session, "stored_a q1", "stored_a a1");
    let _mirror = write_fallback_mirror(
        &mirror_rt,
        &mirror_session,
        "mirror_rt user turn",
        "mirror_rt assistant reply",
    );

    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str);
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
    register_read_history_runtime(&fixture.service, &mirror_rt);

    // Phase 1: provider-a -> mirror runtime archives provider-a with a stored visit.
    set_active_chat_backend(&fixture.service, &tab_id, &stored_a, stored_a_session, "n1");
    let before_forward = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let forward_auth = SwitchSourceAuthority::admitted(&before_forward);
    fixture
        .service
        .finish_provider_switch_source_exit(&forward_auth, false)
        .unwrap();
    finalize_retired_source_handoff(
        &fixture.service,
        &before_forward,
        &forward_auth,
        &mirror_rt,
        None,
        std::path::Path::new("archive-forward"),
        SwitchHandoffMode::Fresh(framed_handoff("forward-handoff")),
        None,
    )
    .unwrap();
    let stored_a_target = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives[0]
        .clone();

    // Phase 2: mirror runtime -> provider-a writes an owned retained visit and includes mirror runtime mirror rows.
    set_active_chat_backend(&fixture.service, &tab_id, &mirror_rt, &mirror_session, "n2");
    let before_return = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let return_auth = SwitchSourceAuthority::admitted(&before_return);
    fixture
        .service
        .finish_provider_switch_source_exit(&return_auth, false)
        .unwrap();
    let handoff = finalize_retired_source_handoff(
        &fixture.service,
        &before_return,
        &return_auth,
        &stored_a,
        None,
        std::path::Path::new("archive-return"),
        SwitchHandoffMode::Return(&stored_a_target),
        Some(agent_runtime::SwitchFallbackMirror::Flushed(
            agent_runtime::FallbackMirrorFlush { truncated: false },
        )),
    )
    .expect("returning to provider-a after mirror runtime must succeed");

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(archives.len(), 2);
    let mirror_visit = archives[1]
        .visit
        .as_ref()
        .expect("mirror runtime archive must record an owned ProviderSessionVisit");
    assert_eq!(mirror_visit.tab_id, tab_id);
    assert_eq!(
        mirror_visit.source_identity.as_deref(),
        Some(format!("retained:{mirror_session}").as_str())
    );
    assert!(mirror_visit.end_offset.is_none());

    // Reader 1: incremental_handoff / handoff payload contains the actual mirror runtime messages.
    let frame = codeterm_wire::message_markers::parse_host_injected(&handoff.text()).unwrap();
    assert!(frame.payload.contains("mirror_rt user turn"));
    assert!(frame.payload.contains("mirror_rt assistant reply"));
    assert!(!frame.payload.contains("forward handoff"));

    // Reader 2: archived_provider_sessions includes both provider-a and mirror runtime rows.
    let materialized = session_segments::archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        stored_a_session,
    );
    assert!(materialized
        .iter()
        .any(|row| row.content == "mirror_rt user turn"));
    assert!(materialized
        .iter()
        .any(|row| row.content == "mirror_rt assistant reply"));
    assert!(materialized
        .iter()
        .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));

    // Reader 3: initial_archived_page loads mirror runtime rows and keeps the older provider-a gap.
    let page = session_segments::initial_archived_page(&fixture.service, &tab_id, &archives);
    assert!(page.iter().any(|row| row.content == "mirror_rt user turn"));
    assert!(page
        .iter()
        .any(|row| row.content == "mirror_rt assistant reply"));
    assert!(matches!(
        page[0].timeline_marker.as_ref(),
        Some(ChatTimelineMarker::HistoryGap { .. })
    ));

    // mirror runtime stays non-resumable on a later switch back to mirror runtime.
    set_active_chat_backend(&fixture.service, &tab_id, &stored_a, stored_a_session, "n3");
    assert!(fixture
        .service
        .provider_switch_sessions(&tab_id, &mirror_rt, None)
        .unwrap()
        .is_empty());
}

#[test]
fn stored_a_stored_b_mirror_stored_a_three_provider_return_includes_both_intervening_visits() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_a = format!("stored-a-3p-{}", uuid::Uuid::new_v4());
    let stored_b = format!("stored-b-3p-{}", uuid::Uuid::new_v4());
    let mirror_rt = format!("mirror-3p-{}", uuid::Uuid::new_v4());
    let mirror_session = format!("mirror-3p-s-{}", uuid::Uuid::new_v4());
    write_stored_session(cwd.path(), "stored-a-s1", "stored_a q1", "stored_a a1");
    write_stored_session(cwd.path(), "stored-b-s1", "stored_b q2", "stored_b a2");
    let _mirror =
        write_fallback_mirror(&mirror_rt, &mirror_session, "mirror_rt q3", "mirror_rt a3");

    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str);
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_b)));
    register_read_history_runtime(&fixture.service, &mirror_rt);

    // 1. provider-a -> provider-b
    set_active_chat_backend(&fixture.service, &tab_id, &stored_a, "stored-a-s1", "n1");
    let s1 = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let a1 = SwitchSourceAuthority::admitted(&s1);
    fixture
        .service
        .finish_provider_switch_source_exit(&a1, false)
        .unwrap();
    finalize_retired_source_handoff(
        &fixture.service,
        &s1,
        &a1,
        &stored_b,
        None,
        std::path::Path::new("a1"),
        SwitchHandoffMode::Fresh(framed_handoff("h1")),
        None,
    )
    .unwrap();
    let stored_a_target = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives[0]
        .clone();

    // 2. provider-b -> mirror runtime
    set_active_chat_backend(&fixture.service, &tab_id, &stored_b, "stored-b-s1", "n2");
    let s2 = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let a2 = SwitchSourceAuthority::admitted(&s2);
    fixture
        .service
        .finish_provider_switch_source_exit(&a2, false)
        .unwrap();
    finalize_retired_source_handoff(
        &fixture.service,
        &s2,
        &a2,
        &mirror_rt,
        None,
        std::path::Path::new("a2"),
        SwitchHandoffMode::Fresh(framed_handoff("h2")),
        None,
    )
    .unwrap();

    // 3. mirror runtime -> provider-a
    set_active_chat_backend(&fixture.service, &tab_id, &mirror_rt, &mirror_session, "n3");
    let s3 = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let a3 = SwitchSourceAuthority::admitted(&s3);
    fixture
        .service
        .finish_provider_switch_source_exit(&a3, false)
        .unwrap();
    let handoff = finalize_retired_source_handoff(
        &fixture.service,
        &s3,
        &a3,
        &stored_a,
        None,
        std::path::Path::new("a3"),
        SwitchHandoffMode::Return(&stored_a_target),
        Some(agent_runtime::SwitchFallbackMirror::Flushed(
            agent_runtime::FallbackMirrorFlush { truncated: false },
        )),
    )
    .expect("provider-a -> provider-b -> mirror runtime -> provider-a must succeed");

    let frame = codeterm_wire::message_markers::parse_host_injected(&handoff.text()).unwrap();
    let parts: Vec<_> = frame.payload.split("\n\n").collect();
    let context: serde_json::Value = serde_json::from_str(parts[1]).unwrap();
    assert_eq!(context["intervening_history"]["intervening_visits"], 2);
    let stored_b_pos = frame
        .payload
        .find("stored_b a2")
        .expect("provider-b reply present");
    let mirror_pos = frame
        .payload
        .find("mirror_rt a3")
        .expect("mirror runtime reply present");
    assert!(stored_b_pos < mirror_pos);

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    let materialized = session_segments::archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "stored-a-s1",
    );
    assert!(materialized.iter().any(|row| row.content == "stored_b a2"));
    assert!(materialized.iter().any(|row| row.content == "mirror_rt a3"));
    let page = session_segments::initial_archived_page(&fixture.service, &tab_id, &archives);
    assert!(page.iter().any(|row| row.content == "mirror_rt a3"));
}

#[test]
fn foreign_tab_id_legacy_unvisited_and_missing_mirror_are_refused() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_a = format!("stored-a-ref-{}", uuid::Uuid::new_v4());
    let mirror_rt = format!("mirror-ref-{}", uuid::Uuid::new_v4());
    let mirror_session = format!("mirror-ref-s-{}", uuid::Uuid::new_v4());
    let unflushed_session = format!("mirror-unflushed-{}", uuid::Uuid::new_v4());
    write_stored_session(cwd.path(), "stored-a-s1", "stored_a q1", "stored_a a1");
    let _mirror = write_fallback_mirror(&mirror_rt, &mirror_session, "secret q", "secret a");

    let stored_a_target = ContextEpochArchive {
        provider: stored_a.clone(),
        cwd: cwd_str.clone(),
        session_id: "stored-a-s1".into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: "v-stored-a".into(),
            tab_id: tab_id.clone(),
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
            source_identity: Some("structured:stored-a-s1".into()),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    };

    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str.clone());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
    register_read_history_runtime(&fixture.service, &mirror_rt);

    // 1. Foreign tab_id on a retained mirror runtime visit is refused.
    let foreign_archives = vec![
        stored_a_target.clone(),
        ContextEpochArchive {
            provider: mirror_rt.clone(),
            cwd: cwd_str.clone(),
            session_id: mirror_session.clone(),
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: Some(ProviderSessionVisit {
                id: "v-foreign".into(),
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
                source_identity: Some(format!("retained:{mirror_session}")),
            }),
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        },
    ];
    let foreign_err = session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &foreign_archives,
        &stored_a_target,
    )
    .unwrap_err();
    assert!(
        foreign_err.starts_with("provider_switch_history_unverified:"),
        "{foreign_err}"
    );

    // 2. Legacy visit: None mirror runtime archive keeps refusing without weakening ownership.
    let legacy_archives = vec![
        stored_a_target.clone(),
        ContextEpochArchive {
            provider: mirror_rt.clone(),
            cwd: cwd_str,
            session_id: mirror_session,
            transport: ContextEpochTransport::ChatBackend,
            boundary: ContextEpochBoundary::ProviderHandoff,
            visit: None,
            empty: false,
            cut_off_user: None,
            cut_off_answer: None,
        },
    ];
    let legacy_err = session_segments::incremental_handoff(
        &fixture.service,
        &tab_id,
        &legacy_archives,
        &stored_a_target,
    )
    .unwrap_err();
    assert!(
        legacy_err.starts_with("provider_switch_history_unverified:"),
        "{legacy_err}"
    );

    // 3. Stale mirror file on disk without proof of this final flush still refuses and marks source_stopped.
    let _stale_mirror =
        write_fallback_mirror(&mirror_rt, &unflushed_session, "yesterday q", "yesterday a");
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .context_epoch_archives = vec![stored_a_target.clone()];
    set_active_chat_backend(
        &fixture.service,
        &tab_id,
        &mirror_rt,
        &unflushed_session,
        "n-unflushed",
    );
    // Preflight catches an unauthenticated active source BEFORE stopping anything.
    let mut unauth_tab = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    unauth_tab.reported_session_binding_nonce = None;
    let preflight_err =
        model::preflight_source_archive(&fixture.service, &unauth_tab, true).unwrap_err();
    assert!(
        preflight_err.starts_with("provider_switch_history_unverified:"),
        "{preflight_err}"
    );
    assert!(!preflight_err.contains("[source_stopped]"));

    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let authority = SwitchSourceAuthority::admitted(&before);
    fixture
        .service
        .finish_provider_switch_source_exit(&authority, false)
        .unwrap();
    let missing_err = finalize_retired_source_handoff(
        &fixture.service,
        &before,
        &authority,
        &stored_a,
        None,
        std::path::Path::new("a-missing"),
        SwitchHandoffMode::Return(&stored_a_target),
        None,
    )
    .unwrap_err();
    assert!(
        missing_err.starts_with("provider_switch_history_unavailable:"),
        "{missing_err}"
    );
    assert!(
        missing_err.contains("[source_stopped]"),
        "post-stop rollback must disclose stopped source: {missing_err}"
    );
    let rolled_back = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    assert_eq!(rolled_back.agent_type.as_deref(), Some(mirror_rt.as_str()));
    assert_eq!(
        rolled_back.agent_session_id.as_deref(),
        Some(unflushed_session.as_str())
    );
    assert_eq!(
        rolled_back.context_epoch_archives,
        before.context_epoch_archives
    );

    // 4. Post-stop fallback mirror write failure rolls back and reports [source_stopped] with the write error.
    set_active_chat_backend(
        &fixture.service,
        &tab_id,
        &mirror_rt,
        &unflushed_session,
        "n-post-stop-fail",
    );
    let before_post_fail = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let post_fail_auth = SwitchSourceAuthority::admitted(&before_post_fail);
    fixture
        .service
        .finish_provider_switch_source_exit(&post_fail_auth, false)
        .unwrap();
    let post_fail_err = finalize_retired_source_handoff(
        &fixture.service,
        &before_post_fail,
        &post_fail_auth,
        &stored_a,
        None,
        std::path::Path::new("a-post-fail"),
        SwitchHandoffMode::Return(&stored_a_target),
        Some(agent_runtime::SwitchFallbackMirror::PostStopFailed(
            "provider_switch_history_unavailable: source transcript mirror flush failed: disk full"
                .into(),
        )),
    )
    .unwrap_err();
    assert!(
        post_fail_err.starts_with(
            "provider_switch_history_unavailable: source transcript mirror flush failed: disk full"
        ),
        "{post_fail_err}"
    );
    assert!(
        post_fail_err.contains("[source_stopped]"),
        "post-stop flush failure must report [source_stopped]: {post_fail_err}"
    );
    let rolled_back_post = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    assert_eq!(rolled_back_post.boot_stage, Some(BootStage::SpawnFailed));
    assert_eq!(
        rolled_back_post.agent_type.as_deref(),
        Some(mirror_rt.as_str())
    );
}

#[test]
fn truncated_fallback_mirror_shows_gap_row_and_omission_sentence_in_handoff() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_a = format!("stored-a-trunc-{}", uuid::Uuid::new_v4());
    let mirror_rt = format!("mirror-trunc-{}", uuid::Uuid::new_v4());
    let mirror_session = format!("mirror-trunc-s-{}", uuid::Uuid::new_v4());
    write_stored_session(cwd.path(), "stored-a-s1", "stored_a q1", "stored_a a1");
    let _mirror = write_fallback_mirror(
        &mirror_rt,
        &mirror_session,
        "mirror_rt tail q",
        "mirror_rt tail a",
    );

    mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str);
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
    register_read_history_runtime(&fixture.service, &mirror_rt);

    set_active_chat_backend(&fixture.service, &tab_id, &stored_a, "stored-a-s1", "t1");
    let s1 = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let a1 = SwitchSourceAuthority::admitted(&s1);
    fixture
        .service
        .finish_provider_switch_source_exit(&a1, false)
        .unwrap();
    finalize_retired_source_handoff(
        &fixture.service,
        &s1,
        &a1,
        &mirror_rt,
        None,
        std::path::Path::new("t-a1"),
        SwitchHandoffMode::Fresh(framed_handoff("t-h1")),
        None,
    )
    .unwrap();
    let stored_a_target = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives[0]
        .clone();

    set_active_chat_backend(&fixture.service, &tab_id, &mirror_rt, &mirror_session, "t2");
    let s2 = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .cloned()
        .unwrap();
    let a2 = SwitchSourceAuthority::admitted(&s2);
    fixture
        .service
        .finish_provider_switch_source_exit(&a2, false)
        .unwrap();
    let handoff = finalize_retired_source_handoff(
        &fixture.service,
        &s2,
        &a2,
        &stored_a,
        None,
        std::path::Path::new("t-a2"),
        SwitchHandoffMode::Return(&stored_a_target),
        Some(agent_runtime::SwitchFallbackMirror::Flushed(
            agent_runtime::FallbackMirrorFlush { truncated: true },
        )),
    )
    .expect("long truncated mirror runtime chat must still return to provider-a");

    let archives = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .context_epoch_archives
        .clone();
    assert_eq!(
        archives[1]
            .visit
            .as_ref()
            .and_then(|visit| visit.source_identity.as_deref()),
        Some(format!("retained-truncated:{mirror_session}").as_str())
    );

    // Agent handoff includes the retained tail and one plain English omission sentence.
    let frame = codeterm_wire::message_markers::parse_host_injected(&handoff.text()).unwrap();
    let parts: Vec<_> = frame.payload.split("\n\n").collect();
    assert!(parts[0].contains(
        "Earlier messages from one or more intervening sessions were not retained in the local mirror and are omitted."
    ));
    let context: serde_json::Value = serde_json::from_str(parts[1]).unwrap();
    assert_eq!(context["intervening_history"]["truncated_visits"], 1);
    assert_eq!(
        context["intervening_history"]["visits"][0]["truncated"],
        true
    );
    assert!(frame.payload.contains("mirror_rt tail a"));
    assert!(!parts[2].contains("were not kept in the local archive"));

    // Person sees the truncation gap row before the mirror runtime tail, and can still page provider-a above it.
    let materialized = session_segments::archived_provider_sessions(
        &fixture.service,
        &tab_id,
        &archives,
        "stored-a-s1",
    );
    let trunc_pos = materialized
        .iter()
        .position(|row| row.system_subtype.as_deref() == Some("archived_visit_truncated"))
        .expect("truncation gap row must appear in materialized archive");
    let tail_pos = materialized
        .iter()
        .position(|row| row.content == "mirror_rt tail q")
        .expect("mirror runtime tail must appear after truncation gap row");
    assert!(trunc_pos < tail_pos);

    let page = session_segments::initial_archived_page(&fixture.service, &tab_id, &archives);
    let (source, gap_key, before_offset) = match page[0].timeline_marker.as_ref() {
        Some(ChatTimelineMarker::HistoryGap {
            source,
            session_id,
            before_offset,
            ..
        }) => (*source, session_id.clone(), *before_offset),
        other => panic!(
            "expected clickable provider-a gap above truncated mirror runtime page, got {other:?}"
        ),
    };
    assert_eq!(
        page[1].system_subtype.as_deref(),
        Some("archived_visit_truncated")
    );
    assert!(page.iter().any(|row| row.content == "mirror_rt tail a"));
    let older = session_segments::archived_history_page(
        &fixture.service,
        &tab_id,
        source,
        &gap_key,
        before_offset,
    )
    .unwrap();
    assert!(older.iter().any(|row| row.content == "stored_a a1"));
}

#[test]
fn daemon_restart_between_visits_preserves_return_handoff_and_archived_paging() {
    let cwd = tempfile::tempdir().unwrap();
    let cwd_str = cwd.path().to_string_lossy().to_string();
    let stored_a = format!("stored-a-rst-{}", uuid::Uuid::new_v4());
    let mirror_rt = format!("mirror-rst-{}", uuid::Uuid::new_v4());
    let mirror_session = format!("mirror-rst-s-{}", uuid::Uuid::new_v4());
    write_stored_session(
        cwd.path(),
        "stored-a-s1",
        "stored_a before restart",
        "stored_a reply",
    );
    let _mirror = write_fallback_mirror(
        &mirror_rt,
        &mirror_session,
        "mirror_rt before restart",
        "mirror_rt persisted reply",
    );

    // Boot 1: provider-a -> mirror runtime, then persist session snapshot before daemon restart.
    let (tab_id, snapshot_after_boot1) = {
        let (mut mux, tab_id) = MultiplexerState::new();
        mux.get_tab_mut(&tab_id).unwrap().cwd = Some(cwd_str);
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
        register_read_history_runtime(&fixture.service, &mirror_rt);

        set_active_chat_backend(
            &fixture.service,
            &tab_id,
            &stored_a,
            "stored-a-s1",
            "boot1-n1",
        );
        let before = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .cloned()
            .unwrap();
        let auth = SwitchSourceAuthority::admitted(&before);
        fixture
            .service
            .finish_provider_switch_source_exit(&auth, false)
            .unwrap();
        finalize_retired_source_handoff(
            &fixture.service,
            &before,
            &auth,
            &mirror_rt,
            None,
            std::path::Path::new("boot1-a1"),
            SwitchHandoffMode::Fresh(framed_handoff("boot1-h1")),
            None,
        )
        .unwrap();
        set_active_chat_backend(
            &fixture.service,
            &tab_id,
            &mirror_rt,
            &mirror_session,
            "boot1-n2",
        );
        let snapshot = fixture.service.mux.read().to_session_snapshot();
        (tab_id, serde_json::to_string(&snapshot).unwrap())
    };

    // Boot 2: fresh daemon restores the session snapshot on mirror runtime and switches back to provider-a.
    let snapshot_after_boot2 = {
        let mux = MultiplexerState::from_session_snapshot(
            &serde_json::from_str(&snapshot_after_boot1).unwrap(),
        );
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
        register_read_history_runtime(&fixture.service, &mirror_rt);

        let before = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .cloned()
            .unwrap();
        let stored_a_target = before.context_epoch_archives[0].clone();
        let auth = SwitchSourceAuthority::admitted(&before);
        fixture
            .service
            .finish_provider_switch_source_exit(&auth, false)
            .unwrap();
        let handoff = finalize_retired_source_handoff(
            &fixture.service,
            &before,
            &auth,
            &stored_a,
            None,
            std::path::Path::new("boot2-a2"),
            SwitchHandoffMode::Return(&stored_a_target),
            Some(agent_runtime::SwitchFallbackMirror::Flushed(
                agent_runtime::FallbackMirrorFlush { truncated: false },
            )),
        )
        .expect("mirror runtime -> provider-a after daemon restart must succeed");
        let frame = codeterm_wire::message_markers::parse_host_injected(&handoff.text()).unwrap();
        assert!(frame.payload.contains("mirror_rt persisted reply"));

        set_active_chat_backend(
            &fixture.service,
            &tab_id,
            &stored_a,
            "stored-a-s1",
            "boot2-n3",
        );
        let snapshot = fixture.service.mux.read().to_session_snapshot();
        serde_json::to_string(&snapshot).unwrap()
    };

    // Boot 3: another fresh daemon reads the archived mirror runtime retained visit and pages back to provider-a.
    {
        let mux = MultiplexerState::from_session_snapshot(
            &serde_json::from_str(&snapshot_after_boot2).unwrap(),
        );
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(StoredRuntimeProvider::new(&stored_a)));
        register_read_history_runtime(&fixture.service, &mirror_rt);

        let archives = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .context_epoch_archives
            .clone();
        assert_eq!(archives.len(), 2);

        // Reader 1 + 2: archived_provider_sessions materializes both provider-a and mirror runtime visits.
        let materialized = session_segments::archived_provider_sessions(
            &fixture.service,
            &tab_id,
            &archives,
            "stored-a-s1",
        );
        assert!(materialized
            .iter()
            .any(|row| row.content == "mirror_rt persisted reply"));
        assert!(materialized
            .iter()
            .all(|row| row.system_subtype.as_deref() != Some("archived_session_unavailable")));

        // Reader 3: initial_archived_page loads mirror runtime's mirror rows and leaves a gap for provider-a.
        let page = session_segments::initial_archived_page(&fixture.service, &tab_id, &archives);
        assert!(page
            .iter()
            .any(|row| row.content == "mirror_rt persisted reply"));
        let (source, gap_key, before_offset) = match page[0].timeline_marker.as_ref() {
            Some(ChatTimelineMarker::HistoryGap {
                source,
                session_id,
                before_offset,
                ..
            }) => (*source, session_id.clone(), *before_offset),
            other => panic!("expected older provider-a history gap, got {other:?}"),
        };
        let older = session_segments::archived_history_page(
            &fixture.service,
            &tab_id,
            source,
            &gap_key,
            before_offset,
        )
        .unwrap();
        assert!(older.iter().any(|row| row.content == "stored_a reply"));
    }
}

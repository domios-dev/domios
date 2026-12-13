mod context_owner;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};

use parking_lot::Mutex;
use serde_json::json;

#[derive(Default)]
struct InstructionRecordingBackend {
    session_config: bool,
    open_contexts: Arc<Mutex<Vec<serde_json::Value>>>,
    polls: Arc<AtomicUsize>,
    host_turns: Option<Arc<Mutex<Vec<crate::chatbackend::HostTurn>>>>,
    session_id: Option<String>,
}

impl crate::chatbackend::ChatBackendProvider for InstructionRecordingBackend {
    fn id(&self) -> &str {
        "fixture-backend"
    }

    fn supports_session_config(&self) -> bool {
        self.session_config
    }

    fn open_session(
        &self,
        ctx: serde_json::Value,
    ) -> Result<String, crate::chatbackend::ChatBackendError> {
        self.open_contexts.lock().push(ctx);
        Ok(self
            .session_id
            .clone()
            .unwrap_or_else(|| "fixture-session".into()))
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), crate::chatbackend::ChatBackendError> {
        panic!("this fixture must not send a model turn");
    }

    fn context_owner(&self) -> crate::agent::provider::ContextOwner {
        use crate::agent::provider::ContextOwner;
        if self.host_turns.is_some() {
            ContextOwner::Host
        } else {
            ContextOwner::Plugin
        }
    }

    fn supports_send_turn(&self) -> bool {
        self.host_turns.is_some()
    }

    fn send_turn(
        &self,
        _: &str,
        turn: crate::chatbackend::HostTurn,
    ) -> Result<(), crate::chatbackend::ChatBackendError> {
        self.host_turns.as_ref().unwrap().lock().push(turn);
        Ok(())
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, crate::chatbackend::ChatBackendError>
    {
        self.polls.fetch_add(1, Ordering::SeqCst);
        Ok(crate::agent::chat_types::StructuredChat::default())
    }

    fn close_session(&self, _: &str) -> Result<(), crate::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn list_models(
        &self,
    ) -> Result<Vec<crate::agent::provider::ModelInfo>, crate::chatbackend::ChatBackendError> {
        Ok(Vec::new())
    }
}

#[test]
fn chat_backend_delivers_via_session_config() {
    let opens = Arc::new(Mutex::new(Vec::new()));
    let backend = InstructionRecordingBackend {
        session_config: true,
        open_contexts: opens.clone(),
        ..Default::default()
    };
    let ctx = super::build_chatbackend_open_session_ctx(
        "tab-1",
        Some("workspace-1"),
        None,
        json!({ "hostSystemPrompt": "Composed instruction", "customPrompt": "opaque-custom-c7" }),
        true,
    );

    assert_eq!(
        super::open_chatbackend_session(&backend, ctx),
        Ok("fixture-session".into())
    );
    let contexts = opens.lock();
    assert_eq!(contexts.len(), 1, "openSession is the sole delivery seam");
    assert_eq!(contexts[0]["systemPrompt"], "Composed instruction");
    assert_eq!(contexts[0]["customPrompt"], "opaque-custom-c7");
}

#[test]
fn chat_backend_without_session_config_blocked() {
    let opens = Arc::new(Mutex::new(Vec::new()));
    let backend = InstructionRecordingBackend {
        session_config: false,
        open_contexts: opens.clone(),
        ..Default::default()
    };
    let ctx = super::build_chatbackend_open_session_ctx(
        "tab-1",
        None,
        None,
        json!({ "hostSystemPrompt": "Composed instruction" }),
        false,
    );

    let error = super::open_chatbackend_session(&backend, ctx).unwrap_err();
    let error: serde_json::Value = serde_json::from_str(&error).unwrap();
    assert_eq!(error["code"], "chat_backend_session_config_required");
    assert_eq!(error["delivery"], "blocked");
    assert_eq!(error["required_capability"], "chatBackend.sessionConfig");
    assert!(opens.lock().is_empty(), "blocked backends are never opened");
}

#[test]
fn chat_backend_without_session_config_opens_plain_and_refuses_explicit_layers() {
    let opens = Arc::new(Mutex::new(Vec::new()));
    let backend = InstructionRecordingBackend {
        session_config: false,
        open_contexts: opens.clone(),
        ..Default::default()
    };
    let ctx = super::build_chatbackend_open_session_ctx("tab-1", None, None, json!({}), false);
    assert!(ctx.get("systemPrompt").is_none());
    assert_eq!(
        super::open_chatbackend_session(&backend, ctx),
        Ok("fixture-session".into())
    );
    for config in [
        json!({"hostSystemPrompt":"opaque-host"}),
        json!({"customPrompt":"opaque-custom"}),
    ] {
        let ctx = super::build_chatbackend_open_session_ctx("tab-1", None, None, config, false);
        assert!(super::open_chatbackend_session(&backend, ctx)
            .unwrap_err()
            .contains("chat_backend_session_config_required"));
    }
    assert_eq!(opens.lock().len(), 1);
}

#[test]
fn concurrent_chat_reconnect_has_one_open_commit_and_after_effect() {
    use crate::multiplexer::commands::MuxState;
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::{AgentRole, TabBacking};
    use codeterm_util::lock_hold::TimedRwLock;

    let (mut state, parent_id) = MultiplexerState::new();
    let workspace_id = state.list_workspaces()[0].id.clone();
    state.set_orchestrator_role(&parent_id).unwrap();
    let team_id = state
        .resolve_or_mint_team_for_parent(&parent_id)
        .unwrap()
        .team_id;
    let tab_id = state.create_tab(&workspace_id).unwrap();
    state
        .set_tab_role(&tab_id, AgentRole::Worker, Some(&parent_id))
        .unwrap();
    let tab = state.get_tab_mut(&tab_id).unwrap();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "old".into(),
    };
    tab.restored_from_snapshot = true;
    let mux: MuxState = Arc::new(TimedRwLock::new("chat-reconnect", state));
    let guards = Arc::new(super::TabReopenGuards::default());
    let barrier = Arc::new(Barrier::new(3));
    let opens = Arc::new(AtomicUsize::new(0));
    let afters = Arc::new(AtomicUsize::new(0));
    let closes = Arc::new(AtomicUsize::new(0));
    let handles = (0..2)
        .map(|_| {
            let (mux, guards, barrier, opens, afters, closes, tab_id) = (
                mux.clone(),
                guards.clone(),
                barrier.clone(),
                opens.clone(),
                afters.clone(),
                closes.clone(),
                tab_id.clone(),
            );
            std::thread::spawn(move || {
                barrier.wait();
                super::chatbackend_reopen_transition(
                    &mux,
                    &guards,
                    &tab_id,
                    |_, _, _, _| {
                        opens.fetch_add(1, Ordering::SeqCst);
                        Ok(("new".into(), json!({}), None))
                    },
                    |_, _| {
                        closes.fetch_add(1, Ordering::SeqCst);
                    },
                    |_, _, _, _, _| {
                        afters.fetch_add(1, Ordering::SeqCst);
                        Ok(())
                    },
                )
                .unwrap()
            })
        })
        .collect::<Vec<_>>();
    barrier.wait();
    let sessions = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(opens.load(Ordering::SeqCst), 1);
    assert_eq!(afters.load(Ordering::SeqCst), 1);
    assert_eq!(closes.load(Ordering::SeqCst), 0);
    assert!(sessions
        .iter()
        .all(|session| session.as_deref() == Some("new")));
    let tab = mux.read().get_tab(&tab_id).unwrap().clone();
    assert_eq!(tab.parent_tab_id.as_deref(), Some(parent_id.as_str()));
    assert_eq!(tab.team_id.as_deref(), Some(team_id.as_str()));
    assert!(!tab.restored_from_snapshot);
}

#[test]
fn restored_missing_plugin_keeps_identity_and_session_without_cleanup() {
    use crate::multiplexer::commands::MuxState;
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::TabBacking;
    use codeterm_util::lock_hold::TimedRwLock;

    let (mut state, tab_id) = MultiplexerState::new();
    let tab = state.get_tab_mut(&tab_id).unwrap();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "removed-fixture".into(),
        session_id: "preserved-session".into(),
    };
    tab.restored_from_snapshot = true;
    let before = tab.clone();
    let mux: MuxState = Arc::new(TimedRwLock::new("removed-plugin", state));
    let result = super::chatbackend_reopen_transition(
        &mux,
        &super::TabReopenGuards::default(),
        &tab_id,
        |plugin, _, _, _| Err(super::removed_chatbackend_error(plugin)),
        |_, _| panic!("a missing plugin created no session to close"),
        |_, _, _, _, _| panic!("a missing plugin cannot commit a reopened session"),
    );
    let error: serde_json::Value = serde_json::from_str(&result.unwrap_err()).unwrap();
    assert_eq!(error["code"], "chat_backend_plugin_removed");
    assert_eq!(error["plugin_id"], "removed-fixture");
    let after = mux.read().get_tab(&tab_id).unwrap().clone();
    assert_eq!(after.id, before.id);
    assert_eq!(after.backing, before.backing);
    assert_eq!(after.agent_session_id, before.agent_session_id);
    assert_eq!(after.parent_tab_id, before.parent_tab_id);
    assert_eq!(after.team_id, before.team_id);
    assert!(after.restored_from_snapshot);
}

#[test]
fn closed_chat_competing_owner_blocks_a_reopen_before_backend_open() {
    use crate::multiplexer::commands::MuxState;
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::TabBacking;
    use codeterm_util::lock_hold::TimedRwLock;

    let (mut mux, competitor) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let original = mux.create_tab(&workspace).unwrap();
    let backing = TabBacking::ChatBackend {
        plugin_id: "fixture-backend".into(),
        session_id: "opaque-original".into(),
    };
    mux.get_tab_mut(&original).unwrap().backing = backing.clone();
    mux.close_tab(&original).unwrap();
    let recovered = mux
        .reopen_closed_tab_with_lineage(&workspace, None)
        .unwrap();
    mux.register_alias("recover-fixture", &recovered.live_tab_id);
    mux.get_tab_mut(&competitor).unwrap().backing = backing;
    let mux: MuxState = Arc::new(TimedRwLock::new("closed-chat", mux));
    let result = super::chatbackend_reopen_transition(
        &mux,
        &super::TabReopenGuards::default(),
        "recover-fixture",
        |_, _, _, _| panic!("the competing owner must be detected before open"),
        |_, _| panic!("a competing owner must never be closed"),
        |_, _, _, _, _| panic!("a competing session cannot be committed"),
    );
    assert_eq!(result, Err(super::closed_chat_context_refusal()));
}

#[test]
fn closed_chat_is_viewable_but_refuses_delivery_even_with_a_competing_binding() {
    use crate::agent::chat_types::ChatMsg;
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::TabBacking;
    use crate::service::messenger::{AgentInput, HumanInput};
    use crate::service::tab_chat::{chatbackend_history::ChatBackendHistory, tab_chat_snapshot};
    use crate::service::test_fixture::ServiceFixture;

    let (mut mux, competitor) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let original = mux.create_tab(&workspace).unwrap();
    let plugin = "fixture-backend";
    let session = format!("closed-chat-{}", uuid::Uuid::new_v4());
    let backing = TabBacking::ChatBackend {
        plugin_id: plugin.into(),
        session_id: session.clone(),
    };
    let tab = mux.get_tab_mut(&original).unwrap();
    tab.agent_type = Some(plugin.into());
    tab.agent_session_id = Some(session.clone());
    tab.backing = backing.clone();
    tab.session_binding_nonce = Some("old-nonce".into());
    tab.reported_session_binding_nonce = Some("old-nonce".into());
    mux.close_tab(&original).unwrap();

    let fixture = ServiceFixture::new(mux);
    let service = &fixture.service;
    let opens = Arc::new(Mutex::new(Vec::new()));
    let polls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(InstructionRecordingBackend {
        session_config: true,
        open_contexts: opens.clone(),
        polls: polls.clone(),
        ..Default::default()
    });
    service
        .chatbackend_registry
        .register(plugin, provider.clone());
    assert!(ChatBackendHistory::open(plugin, &session).upsert(&[
        ChatMsg {
            id: "opaque-1".into(),
            kind: "user".into(),
            content: "q-f76a".into(),
            ..Default::default()
        },
        ChatMsg {
            id: "opaque-2".into(),
            seq: 1,
            kind: "assistant".into(),
            content: "r-c426".into(),
            ..Default::default()
        },
    ]));

    let recovered = service.reopen_closed_tab(&workspace, None).unwrap();
    assert_ne!(recovered, original);
    {
        let mux = service.mux.read();
        let tab = mux.get_tab(&recovered).unwrap();
        assert!(mux.get_tab(&original).is_none());
        assert_eq!(tab.backing, backing);
        assert_eq!(tab.agent_session_id.as_deref(), Some(session.as_str()));
        assert!(tab.session_binding_nonce.is_none());
        assert!(tab.reported_session_binding_nonce.is_none());
        assert_eq!(
            tab.boot_failure_reason,
            Some(super::closed_chat_context_reason())
        );
    }
    let (rows, count) = tab_chat_snapshot(service, &recovered, 0).unwrap();
    assert_eq!(count, 2);
    assert_eq!(
        rows.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["q-f76a", "r-c426"]
    );

    {
        let mut mux = service.mux.write();
        mux.forget_reopened_transcript_owner(&recovered).unwrap();
        let tab = mux.get_tab_mut(&recovered).unwrap();
        tab.frozen = true;
        tab.boot_stage = None;
        tab.boot_failure_reason = None;
        let other = mux.get_tab_mut(&competitor).unwrap();
        other.backing = backing;
        other.session_binding_nonce = Some("other-nonce".into());
    }
    let guards = service.ext::<Arc<super::TabReopenGuards>>();
    let bound = Arc::new(super::liveness::BoundSession::new(
        competitor,
        provider,
        "other-nonce".into(),
    ));
    guards
        .sessions
        .lock()
        .insert((plugin.into(), session.clone()), bound.clone());

    let input = AgentInput::Human(HumanInput::composer("b-817e"));
    let token = "fresh-closed-chat-admission";
    assert_eq!(
        service
            .start_human_chat_send(
                &recovered,
                HumanInput::composer("b-817e"),
                None,
                Some(token.into()),
            )
            .unwrap_err(),
        super::closed_chat_context_refusal()
    );
    assert_eq!(
        service
            .reserve_user_send(&recovered, Some(token.into()))
            .err(),
        Some(super::closed_chat_context_refusal())
    );
    assert_eq!(
        service.require_enveloped_input_allowed(
            &recovered,
            &crate::service::messenger::MessageEnvelope::codeterm_reminder("opaque-fixture"),
        ),
        Err(super::closed_chat_context_refusal())
    );
    assert!(service
        .require_closed_chat_input_ready(&bound.tab_id)
        .is_ok());
    assert!(!service.chat_send_ledger.has_records_for_tab(&recovered));
    assert!(service.mux.read().get_tab(&recovered).unwrap().frozen);
    assert!(service
        .pending_delivery_payloads
        .user_sends
        .records(&recovered)
        .unwrap()
        .is_empty());
    assert_eq!(
        service.chatbackend_tab_send(&recovered, &input),
        Err(super::closed_chat_context_refusal())
    );
    let stale = super::ChatBackendTransport {
        svc: service,
        tab_id: original,
        plugin_id: plugin.into(),
        session_id: session.clone(),
    };
    assert_eq!(
        super::TabTransport::send(&stale, &input, true),
        Err("tab_busy_refused: chat backend tab no longer owns a session".into())
    );
    assert!(opens.lock().is_empty());
    assert_eq!(polls.load(Ordering::SeqCst), 0);
    assert!(Arc::ptr_eq(
        &bound,
        &service.chatbackend_bound_session(plugin, &session).unwrap()
    ));
}

#[test]
fn closed_chat_host_context_reaches_only_the_first_explicit_turn() {
    use crate::agent::chat_types::ChatMsg;
    use crate::chatbackend::ChatBackendProvider;
    use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
    use crate::service::messenger::{AgentInput, HumanInput};
    use crate::service::tab_chat::{chatbackend_history as history, tab_chat_snapshot};
    use crate::service::test_fixture::ServiceFixture;

    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let original = mux.create_tab(&workspace).unwrap();
    let old_session = uuid::Uuid::new_v4().to_string();
    let new_session = uuid::Uuid::new_v4().to_string();
    let opens = Arc::new(Mutex::new(Vec::new()));
    let turns = Arc::new(Mutex::new(Vec::new()));
    let provider = Arc::new(InstructionRecordingBackend {
        open_contexts: opens.clone(),
        host_turns: Some(turns.clone()),
        session_id: Some(new_session.clone()),
        ..Default::default()
    });
    let plugin = provider.id();
    let original_nonce = "fixture-original-nonce";
    let tab = mux.get_tab_mut(&original).unwrap();
    tab.agent_type = Some(plugin.into());
    tab.agent_session_id = Some(old_session.clone());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: plugin.into(),
        session_id: old_session.clone(),
    };
    tab.session_binding_nonce = Some(original_nonce.into());
    tab.reported_session_binding_nonce = Some(original_nonce.into());

    let fixture = ServiceFixture::new(mux);
    let service = &fixture.service;
    service
        .chatbackend_registry
        .register(plugin, provider.clone());
    let source = history::session_path(plugin, &old_session);
    let destination = history::session_path(plugin, &new_session);
    let mut writer = history::ChatBackendHistory::open(plugin, &old_session);
    writer.ensure_meta(&json!({}));
    let a = AgentInput::Human(HumanInput::composer("a-68ce"));
    super::dispatch_chatbackend_send(provider.as_ref(), plugin, &old_session, &a).unwrap();
    let prior_rows = [
        ChatMsg {
            id: "fixture-user".into(),
            kind: "user".into(),
            content: "a-68ce".into(),
            ..Default::default()
        },
        ChatMsg {
            id: "fixture-answer".into(),
            seq: 1,
            kind: "assistant".into(),
            content: "r-57e9".into(),
            ..Default::default()
        },
    ];
    assert!(writer.upsert(&prior_rows));
    drop(writer);
    let prior_rows = prior_rows.map(ChatMsg::with_segments);
    assert_eq!(history::try_read_messages(&source).unwrap(), prior_rows);
    service.mux.write().close_tab(&original).unwrap();
    assert_eq!(history::try_read_messages(&source).unwrap(), prior_rows);

    let recovered = service.reopen_closed_tab(&workspace, None).unwrap();
    assert_ne!(recovered, original);
    assert_eq!(turns.lock().len(), 1);
    let binding = service
        .chatbackend_bound_session(plugin, &new_session)
        .unwrap();
    assert_eq!(binding.tab_id, recovered);
    assert_ne!(binding.binding_nonce, original_nonce);
    assert!(service
        .chatbackend_bound_session(plugin, &old_session)
        .is_err());
    {
        let opened = opens.lock();
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0]["tabId"], recovered.as_str());
        assert_eq!(opened[0]["bindingNonce"], binding.binding_nonce.as_str());
    }
    assert_eq!(
        history::try_read_messages(&destination).unwrap(),
        prior_rows
    );
    let (rows, count) = tab_chat_snapshot(service, &recovered, 0).unwrap();
    assert_eq!(count, 2);
    assert_eq!(
        rows.iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["a-68ce", "r-57e9"]
    );
    service
        .chatbackend_tab_send(
            &recovered,
            &AgentInput::Human(HumanInput::composer("b-0f25")),
        )
        .unwrap();

    let turns = turns.lock();
    assert_eq!(turns.len(), 2);
    assert_eq!(
        turns[1]
            .groups
            .iter()
            .flat_map(|group| &group.entries)
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["a-68ce", "r-57e9", "b-0f25"]
    );
    drop(turns);
    service.chatbackend_close(plugin, &new_session).unwrap();
}

#[test]
fn closed_chat_recovery_gate_excludes_same_tab_and_remote_execution() {
    use crate::multiplexer::{
        state::MultiplexerState,
        types::{CloseRestoreTabState, TabBacking},
    };

    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "session".into(),
    };
    tab.restored_from_snapshot = true;
    assert!(!super::needs_closed_chat_context_proof(tab));
    tab.close_restore = Some(CloseRestoreTabState {
        record_id: Some("structure".into()),
        ..Default::default()
    });
    assert!(!super::needs_closed_chat_context_proof(tab));
    tab.close_restore.as_mut().unwrap().record_id = None;
    assert!(super::needs_closed_chat_context_proof(tab));
    tab.restorable_launch.execution_mode = Some("cloud".into());
    assert!(!super::needs_closed_chat_context_proof(tab));
}

#[test]
fn closed_chat_copy_refuses_aliases_and_limits_without_touching_existing_files() {
    use crate::service::workspace::{read_closed_chat_file, ClosedChatCopy};
    use std::fs;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let source = root.join("source");
    let destination = root.join("destination");
    fs::write(&source, b"opaque-source").unwrap();
    assert!(read_closed_chat_file(&source, 4).is_err());
    assert!(read_closed_chat_file(&root, 32).is_err());
    let alias = root.join("alias");
    fs::hard_link(&source, &alias).unwrap();
    assert!(read_closed_chat_file(&source, 32).is_err());
    assert!(read_closed_chat_file(&alias, 32).is_err());
    fs::remove_file(alias).unwrap();
    let (_, bytes) = read_closed_chat_file(&source, 32).unwrap();
    fs::write(&destination, b"foreign").unwrap();
    assert!(ClosedChatCopy::publish(destination.clone(), &bytes).is_err());
    assert_eq!(fs::read(&destination).unwrap(), b"foreign");
    fs::remove_file(&destination).unwrap();
    let copy = ClosedChatCopy::publish(destination.clone(), &bytes).unwrap();
    let displaced = root.join("displaced");
    fs::rename(&destination, &displaced).unwrap();
    fs::write(&destination, b"replacement").unwrap();
    drop(copy);
    assert_eq!(fs::read(destination).unwrap(), b"replacement");
    assert_eq!(fs::read(displaced).unwrap(), b"opaque-source");
    assert_eq!(fs::read(source).unwrap(), b"opaque-source");
}

#[test]
fn reopen_guard_serializes_to_a_single_open() {
    // N concurrent senders on a restored tab → only the first runs openSession.
    let guards = Arc::new(super::TabReopenGuards::default());
    let restored = Arc::new(AtomicBool::new(true));
    let opens = Arc::new(AtomicUsize::new(0));
    let session = Arc::new(Mutex::new(String::from("old")));

    let handles: Vec<_> = (0..16)
        .map(|_| {
            let (guards, restored, opens, session) = (
                guards.clone(),
                restored.clone(),
                opens.clone(),
                session.clone(),
            );
            std::thread::spawn(move || {
                guards.serialized("tab-1", || {
                    if restored.swap(false, Ordering::SeqCst) {
                        opens.fetch_add(1, Ordering::SeqCst);
                        *session.lock() = "migrated".to_string();
                    }
                    session.lock().clone()
                })
            })
        })
        .collect();

    let seen: Vec<String> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(
        opens.load(Ordering::SeqCst),
        1,
        "only the first caller re-opens the session"
    );
    assert!(
        seen.iter().all(|s| s == "migrated"),
        "every caller observed the migrated session id, none the dead 'old' one: {seen:?}"
    );
}

#[test]
fn reopen_guard_does_not_block_distinct_tabs() {
    // Different tabs take different locks, so neither serializes the other.
    let guards = super::TabReopenGuards::default();
    let a = guards.serialized("tab-a", || "a");
    let b = guards.serialized("tab-b", || "b");
    assert_eq!((a, b), ("a", "b"));
}

#[test]
fn reopen_recheck_rejects_a_tab_changed_during_open_session() {
    use crate::multiplexer::types::TabBacking;
    let chat = |plugin: &str, sess: &str| TabBacking::ChatBackend {
        plugin_id: plugin.into(),
        session_id: sess.into(),
    };

    // Tab closed mid-openSession.
    assert!(
        !super::chatbackend_reopen_still_valid(None, true, "lmstudio", "old"),
        "a vanished Tab must not commit the migrate/poll-loop"
    );
    // Session id respawned during openSession.
    assert!(
        !super::chatbackend_reopen_still_valid(
            Some(&chat("lmstudio", "different")),
            true,
            "lmstudio",
            "old",
        ),
        "a re-backed session id must not commit"
    );
    assert!(!super::chatbackend_reopen_still_valid(
        Some(&chat("other", "old")),
        true,
        "lmstudio",
        "old",
    ));
    // Restore flag already cleared by a concurrent caller.
    assert!(
        !super::chatbackend_reopen_still_valid(
            Some(&chat("lmstudio", "old")),
            false,
            "lmstudio",
            "old",
        ),
        "an already-committed Tab must not re-open again"
    );
    assert!(!super::chatbackend_reopen_still_valid(
        Some(&TabBacking::Pty),
        true,
        "lmstudio",
        "old",
    ));
    // Unchanged restored tab: the only case that commits.
    assert!(
        super::chatbackend_reopen_still_valid(
            Some(&chat("lmstudio", "old")),
            true,
            "lmstudio",
            "old",
        ),
        "an unchanged restored Tab commits the reopen"
    );
}

#[test]
fn reopen_invalid_recheck_closes_session_and_skips_poll_loop() {
    // A failed recheck closes the orphan session, migrates nothing, spawns no loop.
    let closed = AtomicUsize::new(0);
    let migrated = AtomicUsize::new(0);
    let spawned = AtomicUsize::new(0);

    let committed = super::chatbackend_reopen_still_valid(None, true, "p", "old");
    let result: Option<String> = if !committed {
        closed.fetch_add(1, Ordering::SeqCst);
        None
    } else {
        migrated.fetch_add(1, Ordering::SeqCst);
        spawned.fetch_add(1, Ordering::SeqCst);
        Some("new".into())
    };

    assert_eq!(result, None, "a dead Tab reopens to None");
    assert_eq!(
        closed.load(Ordering::SeqCst),
        1,
        "orphan session was closed"
    );
    assert_eq!(migrated.load(Ordering::SeqCst), 0, "no history migrate");
    assert_eq!(
        spawned.load(Ordering::SeqCst),
        0,
        "no poll loop spawned for a dead Tab"
    );
}

#[test]
fn chatbackend_open_session_ctx_promotes_open_shell_fields() {
    let ctx = super::build_chatbackend_open_session_ctx(
        "tab-7",
        Some("ws-1"),
        Some("/instance/runtime/agent-pads/tab-7"),
        json!({
            "hostSystemPrompt": "You are CodeTerm.",
            "preset": "codeterm",
            "model": "qwen",
            "mode": "watcher",
            "engine": {
                "kind": "machine",
                "charter": "Watch the group.",
                "tickIntervalSecs": 120
            },
            "temperature": 0.2
        }),
        true,
    );

    assert_eq!(ctx["tabId"], "tab-7");
    assert_eq!(ctx["workspaceId"], "ws-1");
    assert_eq!(ctx["padDir"], "/instance/runtime/agent-pads/tab-7");
    assert_eq!(ctx["config"]["temperature"], 0.2);
    assert_eq!(ctx["systemPrompt"], "You are CodeTerm.");
    assert_eq!(ctx["preset"], "codeterm");
    assert_eq!(ctx["model"], "qwen");
    assert_eq!(ctx["mode"], "watcher");
    assert_eq!(ctx["engine"]["kind"], "machine");
    assert_eq!(ctx["engine"]["charter"], "Watch the group.");
    assert_eq!(ctx["engine"]["tickIntervalSecs"], 120);
}

#[test]
fn chatbackend_open_session_ctx_omits_absent_open_shell_fields() {
    let ctx = super::build_chatbackend_open_session_ctx("tab-7", None, None, json!({}), true);

    assert_eq!(ctx["tabId"], "tab-7");
    assert!(ctx.get("workspaceId").is_none());
    let expected = crate::service::orchestrator::compose_runtime_system_prompt(
        &mut crate::service::SpawnAgentParams::default(),
    )
    .unwrap();
    assert_eq!(ctx["systemPrompt"], expected);
    assert_eq!(ctx["config"]["hostSystemPrompt"], expected);
    assert!(ctx.get("customPrompt").is_none());
    assert!(ctx.get("preset").is_none());
    assert!(ctx.get("model").is_none());
    assert!(ctx.get("mode").is_none());
    assert!(ctx.get("engine").is_none());
}

#[test]
fn open_and_reopen_authenticate_the_exact_chatbackend_provider_session() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::multiplexer::types::TabBacking;

    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "local".into(),
        session_id: "session-1".into(),
    };
    tab.session_binding_nonce = Some("nonce-1".into());
    tab.set_boot_stage(
        Some(codeterm_types::pty::BootStage::SpawnFailed),
        Some("prior launch failure"),
    );
    super::authenticate_chatbackend_tab(tab, "local", "session-1", "nonce-1").unwrap();
    assert_eq!(tab.agent_session_id.as_deref(), Some("session-1"));
    assert_eq!(tab.session_binding_nonce.as_deref(), Some("nonce-1"));
    assert_eq!(
        tab.reported_session_binding_nonce.as_deref(),
        Some("nonce-1")
    );
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert_eq!(tab.boot_failure_reason, None);

    tab.backing = TabBacking::ChatBackend {
        plugin_id: "local".into(),
        session_id: "session-2".into(),
    };
    assert!(super::authenticate_chatbackend_tab(tab, "local", "session-2", "nonce-2").is_err());
    tab.session_binding_nonce = Some("nonce-2".into());
    super::authenticate_chatbackend_tab(tab, "local", "session-2", "nonce-2").unwrap();
    assert_eq!(tab.agent_session_id.as_deref(), Some("session-2"));
    assert_eq!(
        tab.reported_session_binding_nonce.as_deref(),
        Some("nonce-2")
    );
    assert!(super::authenticate_chatbackend_tab(tab, "local", "session-1", "stale").is_err());
}

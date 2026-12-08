// WHAT: confirmed chat closure through the pinned adapter and runtime process.
// WHY: a removed session binding or best-effort close is not an exit acknowledgement.
// ORACLE: receipts follow exact-session adapter success and the host process exit event.
use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

fn runtime_fixture() -> (
    ServiceFixture,
    String,
    crate::service::agent_runtime::engine::test_support::LiveRuntime,
) {
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let id = mux.create_tab(&workspace).unwrap();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("fixture".into());
    tab.agent_session_id = Some("thread".into());
    tab.session_binding_nonce = Some("nonce".into());
    tab.reported_session_binding_nonce = Some("nonce".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture".into(),
        session_id: "thread".into(),
    };
    let prepared = tab.clone();
    let fixture = ServiceFixture::new(mux);
    let live = engine::test_support::live_runtime(&prepared);
    (fixture, id, live)
}

#[test]
fn confirmed_runtime_close_waits_for_the_pinned_process_exit() {
    let (fixture, id, _live) = runtime_fixture();
    let session = engine::for_tab(&id).unwrap();
    let process = session.process.lock().clone().unwrap();
    fixture
        .service
        .runtime_turn_starts(&id, "nonce", 1)
        .observe("turn");
    let receipt = fixture.service.chatbackend_close_confirmed(&id).unwrap();
    let guards = fixture.service.ext::<Arc<TabReopenGuards>>();
    assert!(!guards.turn_starts.lock().contains_key(&id));
    assert!(!guards.locks.lock().contains_key(&id));
    assert_eq!(receipt.tab_id, id);
    assert_eq!(receipt.session_id, "thread");
    assert_eq!(receipt.evidence, ChatBackendCloseEvidence::Witnessed);
    assert!(matches!(
        *process.ended.borrow(),
        Some(RuntimeFailure::ProcessExited { .. })
    ));
    assert!(engine::for_tab(&id).is_none());
}

#[test]
fn changed_runtime_nonce_refuses_without_stopping_another_session() {
    let (fixture, id, _live) = runtime_fixture();
    let session = engine::for_tab(&id).unwrap();
    let process = session.process.lock().clone().unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.restored_from_snapshot = true;
        tab.session_binding_nonce = Some("foreign".into());
    }
    assert!(fixture.service.chatbackend_close_confirmed(&id).is_err());
    assert!(process.ended.borrow().is_none());
    assert!(engine::for_tab(&id).is_some());
}

#[test]
fn missing_runtime_and_adapter_cannot_mint_a_receipt() {
    let (fixture, id, live) = runtime_fixture();
    drop(live);
    let error = fixture
        .service
        .chatbackend_close_confirmed(&id)
        .err()
        .unwrap();
    assert!(error.contains("absence is unproven"));
    assert!(error.contains(&format!("domios agent restart --tab {id}")));
}

#[test]
fn restored_runtime_absence_has_distinct_exact_binding_evidence() {
    let (fixture, id, live) = runtime_fixture();
    drop(live);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .restored_from_snapshot = true;
    let receipt = fixture.service.chatbackend_close_confirmed(&id).unwrap();
    assert_eq!(receipt.tab_id, id);
    assert_eq!(receipt.session_id, "thread");
    assert_eq!(receipt.binding_nonce.as_deref(), Some("nonce"));
    assert_eq!(
        receipt.evidence,
        ChatBackendCloseEvidence::RestoredRuntimeAbsent
    );
}

#[test]
fn close_lock_deadline_refuses_before_entering_the_transition() {
    let guards = TabReopenGuards::default();
    let lock = guards.lock_for("tab");
    let _held = lock.lock();
    let result =
        guards.serialized_until::<()>("tab", Instant::now(), || panic!("close lock is held"));
    assert!(result.is_err());
}

#[test]
fn stale_pinned_runtime_refuses_the_new_runtime() {
    let (fixture, id, _old_live) = runtime_fixture();
    let old = engine::for_tab(&id).unwrap();
    let old_process = old.process.lock().clone().unwrap();
    let prepared = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let _new_live = engine::test_support::live_runtime(&prepared);
    let new_process = engine::for_tab(&id)
        .unwrap()
        .process
        .lock()
        .clone()
        .unwrap();
    assert!(engine::stop_confirmed_blocking(&fixture.service, &id, old).is_err());
    assert!(new_process.ended.borrow().is_none());
    crate::async_runtime::block_on(old_process.finish()).unwrap();
}

#[test]
fn plugin_close_receipt_is_required_before_removing_the_bound_adapter() {
    for (source, accepted) in [
        ("module.exports.default = { closeSession(id) { return {sessionId:id, processExited:true}; } };", true),
        ("module.exports.default = { closeSession() { throw new Error('close failed'); } };", false),
        ("module.exports.default = { closeSession() { return {sessionId:'foreign', processExited:true}; } };", false),
        ("module.exports.default = { closeSession(id) { return {sessionId:id, processExited:false}; } };", false),
    ] {
        let (mut mux, _) = MultiplexerState::new();
        let workspace = mux.list_workspaces()[0].id.clone();
        let id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.restored_from_snapshot = true;
        tab.backing = TabBacking::ChatBackend { plugin_id: "plugin-fixture".into(), session_id: "thread".into() };
        tab.agent_session_id = Some("thread".into());
        tab.session_binding_nonce = Some("nonce".into());
        let fixture = ServiceFixture::new(mux);
        let vm = codeterm_plugin::js_runtime::PluginVm::from_source("plugin-fixture", source.into()).unwrap();
        let adapter = codeterm_plugin::js_runtime::JsChatBackend::new(Arc::new(vm), "plugin-fixture");
        let bound = Arc::new(super::super::liveness::BoundSession::new(id.clone(), Arc::new(adapter), "nonce".into()));
        let key = ("plugin-fixture".into(), "thread".into());
        let guards = fixture.service.ext::<Arc<TabReopenGuards>>();
        guards.sessions.lock().insert(key.clone(), bound.clone());
        let result = fixture.service.chatbackend_close_confirmed(&id);
        assert_eq!(result.is_ok(), accepted);
        assert_eq!(guards.sessions.lock().contains_key(&key), !accepted);
        assert!(bound.current().is_err());
        assert!(fixture.service.mux.read().get_tab(&id).is_some());
    }
}

#[test]
fn owner_tab_close_retires_session_and_closes_tab_on_invalid_close_session_reply() {
    for source in [
        "module.exports.default = { closeSession() {} };",
        "module.exports.default = { closeSession() { return null; } };",
        "module.exports.default = { closeSession() { return {error:'not closed'}; } };",
        "module.exports.default = { closeSession() { throw new Error('close failed'); } };",
        "module.exports.default = { closeSession() { return {sessionId:'foreign', processExited:true}; } };",
    ] {
        let (mut mux, _) = MultiplexerState::new();
        let workspace = mux.list_workspaces()[0].id.clone();
        let id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.role = Some(crate::multiplexer::types::AgentRole::Worker);
        tab.agent_type = Some("plugin-fixture".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "plugin-fixture".into(),
            session_id: "thread".into(),
        };
        tab.agent_session_id = Some("thread".into());
        tab.session_binding_nonce = Some("nonce".into());
        tab.reported_session_binding_nonce = Some("nonce".into());
        let fixture = ServiceFixture::new(mux);
        let vm = codeterm_plugin::js_runtime::PluginVm::from_source("plugin-fixture", source.into())
            .unwrap();
        let adapter =
            codeterm_plugin::js_runtime::JsChatBackend::new(Arc::new(vm), "plugin-fixture");
        let bound = Arc::new(super::super::liveness::BoundSession::new(
            id.clone(),
            Arc::new(adapter),
            "nonce".into(),
        ));
        let key = ("plugin-fixture".into(), "thread".into());
        let guards = fixture.service.ext::<Arc<TabReopenGuards>>();
        guards.sessions.lock().insert(key.clone(), bound.clone());

        fixture
            .service
            .close_tab_as_owner(&id)
            .unwrap_or_else(|error| panic!("owner close must succeed for {source}: {error}"));
        assert!(
            !guards.sessions.lock().contains_key(&key),
            "bound session must be retired for {source}"
        );
        assert!(
            fixture.service.mux.read().get_tab(&id).is_none(),
            "tab must be closed for {source}"
        );
    }
}

#[test]
fn owner_tab_close_retires_adapter_and_orphan_keys_when_bound_key_is_absent() {
    use codeterm_plugin::chatbackend_provider::{ChatBackendError, ChatBackendProvider};
    use codeterm_plugin::provider::ModelInfo;
    use codeterm_types::agent::chat_types::StructuredChat;
    use parking_lot::Mutex;

    struct RetireSpy {
        retired: Mutex<Vec<String>>,
    }

    impl ChatBackendProvider for RetireSpy {
        fn id(&self) -> &str {
            "plugin-fixture"
        }
        fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
            unreachable!()
        }
        fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
            unreachable!()
        }
        fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
            unreachable!()
        }
        fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
            panic!("retire path must not call close_session")
        }
        fn retire_session(&self, session_id: &str) {
            self.retired.lock().push(session_id.to_string());
        }
        fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
            unreachable!()
        }
    }

    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let id = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.role = Some(crate::multiplexer::types::AgentRole::Worker);
        tab.agent_type = Some("plugin-fixture".into());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "plugin-fixture".into(),
            session_id: "current-thread".into(),
        };
        tab.agent_session_id = Some("current-thread".into());
        tab.session_binding_nonce = Some("nonce".into());
        tab.reported_session_binding_nonce = Some("nonce".into());
    }
    let fixture = ServiceFixture::new(mux);
    let spy = Arc::new(RetireSpy {
        retired: Mutex::new(Vec::new()),
    });
    fixture
        .service
        .chatbackend_registry
        .register("plugin-fixture", spy.clone());

    let orphan_key = ("plugin-fixture".to_string(), "stale-thread".to_string());
    let orphan_bound = Arc::new(super::super::liveness::BoundSession::new(
        id.clone(),
        spy.clone(),
        "stale-nonce".into(),
    ));
    let guards = fixture.service.ext::<Arc<TabReopenGuards>>();
    guards
        .sessions
        .lock()
        .insert(orphan_key.clone(), orphan_bound);

    fixture.service.close_tab_as_owner(&id).unwrap();
    assert!(fixture.service.mux.read().get_tab(&id).is_none());
    assert!(
        !guards
            .sessions
            .lock()
            .values()
            .any(|session| session.tab_id == id),
        "all guards.sessions entries for the closed tab must be removed"
    );
    let retired = spy.retired.lock().clone();
    assert!(
        retired.contains(&"current-thread".to_string()),
        "{retired:?}"
    );
    assert!(retired.contains(&"stale-thread".to_string()), "{retired:?}");
}

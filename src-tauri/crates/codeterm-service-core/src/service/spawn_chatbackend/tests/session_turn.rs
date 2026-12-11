use std::sync::Arc;

use serde_json::json;

use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::TabBacking;
use crate::service::spawn::SpawnTabSpec;
use crate::service::spawn_capability::test_backend::RecordingChatBackend;
use crate::service::test_fixture::ServiceFixture;

const PROVIDER: &str = "opaque-session-backend";
const BRIEF: &str = "opaque-brief-fragment-41";

fn fixture(backend: Arc<RecordingChatBackend>) -> (ServiceFixture, String) {
    let mut mux = MultiplexerState::empty();
    let workspace = mux.create_workspace("Session turns".into(), None).id;
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .chatbackend_registry
        .register(PROVIDER, backend);
    (fixture, workspace)
}

fn spawn(fixture: &ServiceFixture, workspace: &str, task: Option<&str>) -> String {
    let registry = &fixture.service.chatbackend_registry;
    let mut params = crate::service::SpawnAgentParams {
        agent: Some(PROVIDER.into()),
        workspace_id: Some(workspace.into()),
        task: task.map(str::to_owned),
        ..Default::default()
    };
    crate::service::orchestrator::move_chatbackend_task_to_system_prompt(
        registry,
        PROVIDER,
        &mut params,
    );
    let spec = SpawnTabSpec::from_agent_params_with_chatbackends(registry, params);
    fixture
        .service
        .spawn_chatbackend_impl_with_state_change(spec, false)
        .unwrap()
        .tab_id
}

#[test]
fn fresh_task_spawn_delivers_one_starter_and_restore_delivers_none() {
    let backend = Arc::new(RecordingChatBackend::default());
    let (fixture, workspace) = fixture(backend.clone());
    let svc = &fixture.service;

    let tab = spawn(&fixture, &workspace, Some(BRIEF));
    let session = svc.tab_chat_backing(&tab).unwrap().1;
    {
        let sends = backend.sends.lock();
        assert_eq!(sends.len(), 1, "a fresh task launch sends one first turn");
        assert_eq!(sends[0].0, session);
        let prefix = crate::agent::provider::StarterPrompt::AssignedTask
            .system_prefix()
            .expect("assigned-task starter is system-framed");
        assert!(sends[0].1.starts_with(prefix.as_str()));
        assert!(
            !sends[0].1.contains(BRIEF),
            "the brief stays in the session prompt"
        );
    }

    let bare = spawn(&fixture, &workspace, None);
    assert_eq!(backend.sends.lock().len(), 1, "a taskless spawn opens bare");

    let restored = svc.mux.write().create_tab(&workspace).unwrap();
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&restored).unwrap();
        target.backing = TabBacking::ChatBackend {
            plugin_id: PROVIDER.into(),
            session_id: String::new(),
        };
        target.chat_view = true;
    }
    svc.chatbackend_launch(PROVIDER.into(), restored.clone(), json!({}), json!({}))
        .unwrap();
    assert!(svc
        .tab_chat_backing(&restored)
        .is_some_and(|(_, session)| !session.is_empty()));
    assert_eq!(
        backend.sends.lock().len(),
        1,
        "a restored session reopens without a starter"
    );
    for tab in [tab, bare, restored] {
        svc.close_tab(&tab).unwrap();
    }
}

#[test]
fn stop_cancels_only_the_bound_session_turn() {
    for cancel_result in [true, false] {
        let backend = Arc::new(RecordingChatBackend::cancelling(cancel_result));
        let (fixture, workspace) = fixture(backend.clone());
        let svc = &fixture.service;
        let tab = spawn(&fixture, &workspace, None);
        let other = spawn(&fixture, &workspace, None);
        let session = svc.tab_chat_backing(&tab).unwrap().1;

        let receipt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(crate::service::stop_execution::stop_agent_turn(
                svc.clone(),
                tab.clone(),
            ))
            .unwrap();
        assert_eq!(receipt["stopped"], json!(cancel_result));
        assert_eq!(receipt["route"], json!("chat_backend"));
        assert_eq!(*backend.cancels.lock(), vec![session]);
        for tab in [tab, other] {
            svc.close_tab(&tab).unwrap();
        }
    }
}

use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::TabBacking;
use crate::prelude::*;
use crate::service::agent_restart::{AgentRestartError, RestartAttemptError, RestartOptions};
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::chatbackend_provider::{ChatBackendError, ChatBackendProvider};
use codeterm_types::agent::chat_types::StructuredChat;
use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

const PLUGIN: &str = "opaque-restart-backend";

#[derive(Default)]
struct Backend {
    opened: AtomicUsize,
    busy: AtomicBool,
    closed: Mutex<Vec<String>>,
}

impl ChatBackendProvider for Backend {
    fn id(&self) -> &str {
        PLUGIN
    }

    fn supports_session_config(&self) -> bool {
        true
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok(format!(
            "session-{}",
            self.opened.fetch_add(1, Ordering::SeqCst) + 1
        ))
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        Ok(StructuredChat {
            done: Some(!self.busy.load(Ordering::SeqCst)),
            ..Default::default()
        })
    }

    fn close_session(&self, session: &str) -> Result<(), ChatBackendError> {
        self.closed.lock().push(session.to_owned());
        Ok(())
    }

    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
}

fn backing_session(fixture: &ServiceFixture, tab_id: &str) -> Option<String> {
    fixture
        .service
        .tab_chat_backing(tab_id)
        .map(|(_, session)| session)
}

#[test]
fn restart_reopens_an_idle_chatbackend_session_and_refuses_a_working_one_without_force() {
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let tab_id = mux.create_tab(&workspace).unwrap();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: PLUGIN.into(),
        session_id: "persisted".into(),
    };
    tab.agent_type = Some(PLUGIN.into());
    tab.restored_from_snapshot = true;
    let fixture = ServiceFixture::new(mux);
    let backend = Arc::new(Backend::default());
    fixture
        .service
        .chatbackend_registry
        .register(PLUGIN, backend.clone());
    assert_eq!(
        fixture.service.chatbackend_reopen_if_restored(&tab_id),
        Ok(Some("session-1".into()))
    );

    backend.busy.store(true, Ordering::SeqCst);
    let refused = fixture
        .service
        .agent_restart_observed_with_options(&tab_id, RestartOptions::default());
    assert!(
        matches!(&refused, Err(RestartAttemptError::Request(AgentRestartError::BadRequest(reason)))
            if reason.contains("chat_backend_turn_active")),
        "{refused:?}"
    );
    assert_eq!(
        backing_session(&fixture, &tab_id).as_deref(),
        Some("session-1")
    );
    assert!(
        backend.closed.lock().is_empty(),
        "a refused restart writes and closes nothing"
    );

    backend.busy.store(false, Ordering::SeqCst);
    let outcome = fixture
        .service
        .agent_restart_observed_with_options(&tab_id, RestartOptions::default())
        .expect("an idle chat backend restarts in place");
    assert!(outcome.agent_ready);
    assert_eq!(outcome.session_id.as_deref(), Some("session-2"));
    assert_eq!(outcome.session_action(), "resumed");
    assert_eq!(
        backing_session(&fixture, &tab_id).as_deref(),
        Some("session-2")
    );
    assert_eq!(*backend.closed.lock(), vec!["session-1".to_string()]);
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&tab_id).unwrap();
    assert!(!tab.restored_from_snapshot);
    assert!(tab.pty_id.is_none());
    assert_eq!(tab.agent_session_id.as_deref(), Some("session-2"));
}

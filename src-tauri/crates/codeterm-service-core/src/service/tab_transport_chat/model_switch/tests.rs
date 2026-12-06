use std::sync::Arc;

use parking_lot::Mutex;

use super::super::liveness::BoundSession;
use super::super::TabReopenGuards;
use crate::agent::chat_types::StructuredChat;
use crate::agent::provider::{ModelInfo, ModelSwitchMode};
use crate::chatbackend::{ChatBackendError, ChatBackendProvider, ChatSessionInfo};
use crate::multiplexer::types::TabBacking;
use crate::service::agent_lifecycle::{
    ModelSwitchConfirmation, ModelSwitchError, ModelSwitchEvidence,
};
use crate::service::agent_runtime::model::ModelSwitchOptions;
use crate::service::test_fixture::ServiceFixture;

struct SwitchableChatBackend {
    id: &'static str,
    mode: ModelSwitchMode,
    models: Vec<ModelInfo>,
    active_model: Mutex<String>,
    calls: Mutex<Vec<String>>,
}

impl ChatBackendProvider for SwitchableChatBackend {
    fn id(&self) -> &str {
        self.id
    }

    fn spawnable(&self) -> bool {
        true
    }

    fn model_switch(&self) -> ModelSwitchMode {
        self.mode
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok("s1".into())
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn poll(&self, _: &str, _: Option<&str>) -> Result<StructuredChat, ChatBackendError> {
        Ok(StructuredChat::default())
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        Ok(self.models.clone())
    }

    fn session_info(&self, _: &str) -> Result<ChatSessionInfo, ChatBackendError> {
        Ok(ChatSessionInfo {
            model: Some(self.active_model.lock().clone()),
            context: None,
        })
    }

    fn set_model(&self, _: &str, model: &str) -> Result<(), ChatBackendError> {
        self.calls.lock().push(model.to_string());
        *self.active_model.lock() = model.to_string();
        Ok(())
    }
}

fn chat_model(id: &str) -> ModelInfo {
    ModelInfo {
        id: id.into(),
        display_name: id.into(),
        ..Default::default()
    }
}

#[test]
fn chatbackend_tab_model_switch_invokes_set_model_updates_tab_and_excludes_unlisted_models() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let backend = Arc::new(SwitchableChatBackend {
        id: "chat-switch-fixture",
        mode: ModelSwitchMode::Live,
        models: vec![chat_model("qwen-a"), chat_model("qwen-b")],
        active_model: Mutex::new("qwen-a".into()),
        calls: Mutex::new(Vec::new()),
    });
    let svc = &fixture.service;
    svc.chatbackend_registry
        .register_and_wait("chat-switch-fixture", backend.clone());
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some("chat-switch-fixture".into());
        target.agent_session_id = Some("s1".into());
        target.agent_session_model = Some("qwen-a".into());
        target.session_binding_nonce = Some("nonce-1".into());
        target.reported_session_binding_nonce = Some("nonce-1".into());
        target.backing = TabBacking::ChatBackend {
            plugin_id: "chat-switch-fixture".into(),
            session_id: "s1".into(),
        };
    }
    svc.ext::<Arc<TabReopenGuards>>().sessions.lock().insert(
        ("chat-switch-fixture".into(), "s1".into()),
        Arc::new(BoundSession::new(
            tab.clone(),
            backend.clone(),
            "nonce-1".into(),
        )),
    );

    let outcome = svc
        .agent_switch_model_with_restart_fallback(
            &tab,
            "qwen-b",
            None,
            None,
            ModelSwitchOptions {
                service_tier: None,
                force: false,
                restart_resume: false,
            },
        )
        .unwrap();
    assert_eq!(outcome.mechanism, ModelSwitchMode::Live);
    assert_eq!(outcome.previous_model.as_deref(), Some("qwen-a"));
    assert_eq!(outcome.launched_model, "qwen-b");
    assert_eq!(
        outcome.confirmation,
        ModelSwitchConfirmation::Observed {
            model: "qwen-b".into(),
            evidence: ModelSwitchEvidence::LiveSessionRecord,
        }
    );
    assert_eq!(*backend.calls.lock(), vec!["qwen-b".to_string()]);
    {
        let mux = svc.mux.read();
        let updated = mux.get_tab(&tab).unwrap();
        assert_eq!(updated.agent_session_model.as_deref(), Some("qwen-b"));
        assert_eq!(updated.agent_requested_model.as_deref(), Some("qwen-b"));
        assert_eq!(
            updated.agent_provider_resolved_model.as_deref(),
            Some("qwen-b")
        );
        assert_eq!(
            updated.restorable_launch.requested_model.as_deref(),
            Some("qwen-b")
        );
    }

    let rejected = svc.agent_switch_model_with_restart_fallback(
        &tab,
        "decision-only-model",
        None,
        None,
        ModelSwitchOptions {
            service_tier: None,
            force: false,
            restart_resume: false,
        },
    );
    assert!(matches!(rejected, Err(ModelSwitchError::InvalidModel(_))));
    assert_eq!(
        *backend.calls.lock(),
        vec!["qwen-b".to_string()],
        "unlisted decision-only model must be rejected before calling setModel"
    );
}

#[test]
fn chatbackend_tab_model_switch_reports_unsupported_when_provider_lacks_set_model() {
    let (mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let backend = Arc::new(SwitchableChatBackend {
        id: "chat-fixed-fixture",
        mode: ModelSwitchMode::Unsupported,
        models: vec![chat_model("qwen-a")],
        active_model: Mutex::new("qwen-a".into()),
        calls: Mutex::new(Vec::new()),
    });
    let svc = &fixture.service;
    svc.chatbackend_registry
        .register_and_wait("chat-fixed-fixture", backend.clone());
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some("chat-fixed-fixture".into());
        target.agent_session_id = Some("s1".into());
        target.session_binding_nonce = Some("nonce-1".into());
        target.backing = TabBacking::ChatBackend {
            plugin_id: "chat-fixed-fixture".into(),
            session_id: "s1".into(),
        };
    }

    let err = svc
        .agent_switch_model_with_restart_fallback(
            &tab,
            "qwen-a",
            None,
            None,
            ModelSwitchOptions {
                service_tier: None,
                force: false,
                restart_resume: false,
            },
        )
        .unwrap_err();
    assert!(matches!(err, ModelSwitchError::Unsupported { .. }));
    assert!(backend.calls.lock().is_empty());
}

//! Minimal user-spawnable chat backend shared by the spawn-routing tests in the
//! cron and memory-worker modules.

use crate::chatbackend::{ChatBackendError, ChatBackendProvider};

pub struct SpawnableTestBackend {
    pub id: &'static str,
}

impl ChatBackendProvider for SpawnableTestBackend {
    fn id(&self) -> &str {
        self.id
    }

    fn spawnable(&self) -> bool {
        true
    }

    fn supports_session_config(&self) -> bool {
        true
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok("session".into())
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, ChatBackendError> {
        Ok(crate::agent::chat_types::StructuredChat::default())
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn close_session_confirmed(
        &self,
        session_id: &str,
        _deadline: std::time::Instant,
    ) -> Result<(), ChatBackendError> {
        self.close_session(session_id)
    }

    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
}

pub fn registry_with_spawnable(id: &'static str) -> crate::chatbackend::ChatBackendRegistry {
    let registry = crate::chatbackend::ChatBackendRegistry::new();
    registry.register(id, std::sync::Arc::new(SpawnableTestBackend { id }));
    registry
}

struct RuntimeTestBackend(SpawnableTestBackend);

impl ChatBackendProvider for RuntimeTestBackend {
    fn id(&self) -> &str {
        self.0.id()
    }
    fn spawnable(&self) -> bool {
        true
    }
    fn supports_session_config(&self) -> bool {
        self.0.supports_session_config()
    }
    fn describe(&self) -> crate::agent::provider::ProviderDescriptor {
        let mut descriptor = self.0.describe();
        descriptor.agent_runtime = Some(codeterm_plugin::agent_runtime::AgentRuntimeCapability {
            sdk_runtime: None,
            http_sse: None,
            local_image_paths: false,
            mcp_config: false,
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
            stored_history: false,
            usage: false,
            reset_credits_min_version: None,
            runtime: codeterm_plugin::agent_runtime::AgentRuntimeProtocol::StdioJsonrpc,
            command: codeterm_plugin::agent_runtime::AgentRuntimeCommand {
                binary: "fixture-peer".into(),
                args: Vec::new(),
            },
            inherited_environment_exclusions: Vec::new(),
            store_environment: Vec::new(),
            login: None,
            turn_scoped_requests: Vec::new(),
            holds_busy_sends: false,
            tool_boundary: false,
            mid_turn_input: false,
            mid_turn_reply: Default::default(),
            proves_withdrawal: false,
            async_compaction: false,
            unwritten_refusal_codes: Vec::new(),
            max_message_bytes: None,
            request_methods: Default::default(),
            notification_methods: Vec::new(),
        });
        descriptor
    }
    fn open_session(&self, config: serde_json::Value) -> Result<String, ChatBackendError> {
        self.0.open_session(config)
    }
    fn send_message(&self, session: &str, text: &str) -> Result<(), ChatBackendError> {
        self.0.send_message(session, text)
    }
    fn poll(
        &self,
        session: &str,
        cursor: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, ChatBackendError> {
        self.0.poll(session, cursor)
    }
    fn close_session(&self, session: &str) -> Result<(), ChatBackendError> {
        self.0.close_session(session)
    }
    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        self.0.list_models()
    }
}

pub fn registry_with_runtime(id: &'static str) -> crate::chatbackend::ChatBackendRegistry {
    let registry = crate::chatbackend::ChatBackendRegistry::new();
    registry.register(
        id,
        std::sync::Arc::new(RuntimeTestBackend(SpawnableTestBackend { id })),
    );
    registry
}

type OpenHook = Box<dyn Fn(&serde_json::Value) + Send>;

/// Session-config chat backend that records every send and cancel per session,
/// opening a distinct session id each time.
#[derive(Default)]
pub struct RecordingChatBackend {
    pub sends: parking_lot::Mutex<Vec<(String, String)>>,
    pub cancels: parking_lot::Mutex<Vec<String>>,
    pub cancel_result: bool,
    pub on_open: parking_lot::Mutex<Option<OpenHook>>,
    opened: std::sync::atomic::AtomicUsize,
}

impl RecordingChatBackend {
    pub fn cancelling(cancel_result: bool) -> Self {
        Self {
            cancel_result,
            ..Default::default()
        }
    }
}

impl ChatBackendProvider for RecordingChatBackend {
    fn id(&self) -> &str {
        "recording-chatbackend"
    }

    fn spawnable(&self) -> bool {
        true
    }

    fn supports_session_config(&self) -> bool {
        true
    }

    fn open_session(&self, ctx: serde_json::Value) -> Result<String, ChatBackendError> {
        if let Some(hook) = self.on_open.lock().as_ref() {
            hook(&ctx);
        }
        let index = self
            .opened
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(format!("recorded-session-{index}"))
    }

    fn send_message(&self, session: &str, text: &str) -> Result<(), ChatBackendError> {
        self.sends.lock().push((session.into(), text.into()));
        Ok(())
    }

    fn cancel_turn(&self, session: &str) -> Result<bool, ChatBackendError> {
        self.cancels.lock().push(session.into());
        Ok(self.cancel_result)
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, ChatBackendError> {
        Ok(crate::agent::chat_types::StructuredChat::default())
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }

    fn close_session_confirmed(
        &self,
        session_id: &str,
        _deadline: std::time::Instant,
    ) -> Result<(), ChatBackendError> {
        self.close_session(session_id)
    }

    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(Vec::new())
    }
}

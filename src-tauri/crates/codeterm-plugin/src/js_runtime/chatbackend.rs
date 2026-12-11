//! `JsChatBackend` — adapts a JS `capabilities.chatBackend` plugin to the core
//! [`ChatBackendProvider`](crate::chatbackend_provider::ChatBackendProvider) trait via the
//! synchronous `call_json` (the VM is not `Send`, so it's called on the caller's thread).
//! Plugin surface: `openSession` / `sendMessage` / `watcherTick` / `poll` / `closeSession` / `listModels` / `listPresets`.
//! With session VMs, each session runs in its own QuickJS VM; plugin-level calls stay on the plugin VM.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::json;

pub(super) mod session;

use super::host_api::PluginSandbox;
use super::vm::{call_json, PluginVm, VmError};
use super::PluginManifest;
use crate::chatbackend_provider::history_page::{self, HistoryPage};
use crate::chatbackend_provider::inbound::{
    attachment_data_bytes, MAX_INBOUND_ATTACHMENTS, MAX_INBOUND_ATTACHMENT_BYTES,
    MAX_INBOUND_BYTES, MAX_INBOUND_CLAIMS,
};
use crate::chatbackend_provider::{
    ChatBackendCompactReceipt, ChatBackendError, ChatBackendProvider, ChatSessionInfo, HostTurn,
    PresetInfo, CONTEXT_OWNER_UNSUPPORTED,
};
use crate::provider::{ContextOwner, ModelCatalogueCapability, ModelInfo};
use codeterm_types::agent::chat_types::{ChatAttachment, ChatMsg, StructuredChat};

const MAX_CLOSE_REPLY_PREVIEW_BYTES: usize = 256;

fn raw_reply_preview(value: &serde_json::Value) -> String {
    let serialized = serde_json::to_string(value).unwrap_or_else(|_| "<unserializable>".into());
    if serialized.len() <= MAX_CLOSE_REPLY_PREVIEW_BYTES {
        return serialized;
    }
    let mut end = MAX_CLOSE_REPLY_PREVIEW_BYTES;
    while end > 0 && !serialized.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &serialized[..end])
}

fn inbound_boundary_ports(vm: &Arc<PluginVm>) -> bool {
    [
        "inboundBoundary",
        "consumeInboundBoundary",
        "inboundBoundaryStatus",
    ]
    .iter()
    .all(|method| super::vm::has_method(vm, method))
}

pub struct JsChatBackend {
    vm: Arc<PluginVm>,
    id: String,
    display_name: String,
    icon_svg: Option<String>,
    icon_color: Option<String>,
    /// `{ spawnable: true }` ⇒ user-openable from the picker; bare `chatBackend: true` ⇒ false (backend-only).
    spawnable: bool,
    watcher_capable: bool,
    session_config: bool,
    inbound_boundary: bool,
    context_owner: ContextOwner,
    agent_tasks: bool,
    compact: bool,
    history_page: bool,
    attachments: crate::provider::AttachmentCapabilities,
    general_agent_offer_when_absent: bool,
    remote_task: Option<crate::remote_tasks::RemoteTaskCapability>,
    agent_runtime: Option<crate::agent_runtime::AgentRuntimeCapability>,
    model_catalogue: ModelCatalogueCapability,
    model_catalogue_input_files: Vec<PathBuf>,
    reports_group_usage: bool,
    model_groups: Vec<crate::provider::ModelGroup>,
    session_exec_env: parking_lot::Mutex<HashMap<String, HashMap<String, String>>>,
    session_cwd: parking_lot::Mutex<HashMap<String, PathBuf>>,
    session_vms: bool,
    sessions: parking_lot::Mutex<HashMap<String, session::SessionRuntime>>,
}

/// One session-scoped call: the VM that owns the session plus its thread scopes.
struct SessionCall {
    vm: Arc<PluginVm>,
    _env: super::host_exec::HostExecEnvGuard,
    _scope: Option<session::ScopeGuard>,
}

impl JsChatBackend {
    /// Run each session in its own VM, so one tab's JS step never holds another tab's lock.
    pub fn with_session_vms(mut self) -> Self {
        self.session_vms = true;
        self
    }

    fn session_call(&self, session_id: &str) -> SessionCall {
        let runtime = self
            .sessions
            .lock()
            .get(session_id)
            .map(|runtime| (runtime.vm.clone(), runtime.wake.clone()));
        let env = self.exec_env_scope(session_id);
        let Some((vm, wake)) = runtime else {
            return SessionCall {
                vm: self.vm.clone(),
                _env: env,
                _scope: None,
            };
        };
        let owner = vm.as_ref().map(|vm| vm.session_owner());
        SessionCall {
            vm: vm.unwrap_or_else(|| self.vm.clone()),
            _env: env,
            _scope: Some(session::enter(owner, wake)),
        }
    }

    fn wake_session(&self, session_id: &str) {
        if let Some(runtime) = self.sessions.lock().get(session_id) {
            runtime.wake.notify_one();
        }
    }

    fn forget_session(&self, session_id: &str) {
        self.wake_session(session_id);
        self.session_exec_env.lock().remove(session_id);
        self.session_cwd.lock().remove(session_id);
        // Bound outside the statement so the session VM drops after the map lock is released.
        let closed = self.sessions.lock().remove(session_id);
        drop(closed);
    }

    #[cfg(test)]
    fn session_runtime_identity(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock();
        let vm = sessions.get(session_id)?.vm.as_ref()?;
        Some(vm.runtime_identity().to_owned())
    }

    pub fn new(vm: Arc<PluginVm>, id: impl Into<String>) -> Self {
        let id = id.into();
        let inbound_boundary = inbound_boundary_ports(&vm);
        let reports_group_usage = super::vm::has_method(&vm, "modelGroupUsage");
        Self {
            vm,
            display_name: id.clone(),
            id,
            icon_svg: None,
            icon_color: None,
            spawnable: false,
            watcher_capable: false,
            session_config: false,
            inbound_boundary,
            context_owner: ContextOwner::Plugin,
            agent_tasks: false,
            compact: false,
            history_page: false,
            attachments: crate::provider::AttachmentCapabilities::default(),
            general_agent_offer_when_absent: false,
            remote_task: None,
            agent_runtime: None,
            model_catalogue: ModelCatalogueCapability::default(),
            model_catalogue_input_files: Vec::new(),
            reports_group_usage,
            model_groups: Vec::new(),
            session_exec_env: parking_lot::Mutex::new(HashMap::new()),
            session_cwd: parking_lot::Mutex::new(HashMap::new()),
            session_vms: false,
            sessions: parking_lot::Mutex::new(HashMap::new()),
        }
    }

    pub fn from_manifest(vm: Arc<PluginVm>, manifest: &PluginManifest) -> Self {
        let inbound_boundary = inbound_boundary_ports(&vm);
        let reports_group_usage = super::vm::has_method(&vm, "modelGroupUsage");
        Self {
            vm,
            id: manifest.id.clone(),
            display_name: manifest.display_name.clone(),
            icon_svg: manifest.icon_svg.clone(),
            icon_color: manifest.icon_color.clone(),
            spawnable: manifest.capabilities.chat_backend_spawnable(),
            watcher_capable: manifest.capabilities.chat_backend_watcher_capable(),
            session_config: manifest.capabilities.chat_backend.session_config(),
            inbound_boundary,
            context_owner: manifest.capabilities.chat_backend.context_owner(),
            agent_tasks: manifest.capabilities.chat_backend.agent_tasks,
            compact: manifest.capabilities.chat_backend.compact,
            history_page: manifest.capabilities.chat_backend.history_page,
            attachments: manifest.capabilities.attachments,
            general_agent_offer_when_absent: manifest.general_agent_offer_when_absent,
            remote_task: manifest.capabilities.remote_task.clone(),
            agent_runtime: manifest.capabilities.agent_runtime.clone(),
            model_catalogue: manifest.model_catalogue.clone(),
            model_catalogue_input_files: manifest.model_catalogue.fingerprint_files(
                super::host_credentials::resolved_files(&manifest.credentials),
            ),
            reports_group_usage,
            model_groups: manifest.model_groups.clone(),
            session_exec_env: parking_lot::Mutex::new(HashMap::new()),
            session_cwd: parking_lot::Mutex::new(HashMap::new()),
            session_vms: false,
            sessions: parking_lot::Mutex::new(HashMap::new()),
        }
    }

    fn host_cwd_from_ctx(ctx: &serde_json::Value) -> Option<PathBuf> {
        ctx.get("identity")
            .and_then(|identity| identity.get("cwd"))
            .or_else(|| ctx.get("cwd"))
            .and_then(|value| value.as_str())
            .filter(|cwd| !cwd.is_empty())
            .map(PathBuf::from)
    }

    fn host_pad_from_ctx(ctx: &serde_json::Value) -> Option<PathBuf> {
        ctx.get("identity")
            .and_then(|identity| identity.get("padDir"))
            .or_else(|| ctx.get("padDir"))
            .and_then(|value| value.as_str())
            .filter(|pad| !pad.is_empty())
            .map(PathBuf::from)
    }

    fn grant_session_pad(&self, pad: &std::path::Path) {
        let _ = std::fs::create_dir_all(pad);
        self.vm.grant_tab_workspace(pad);
    }

    /// Re-grant the session's cwd and pad before each call, since other sessions can
    /// evict them from the sandbox's bounded root list; the filesystem is read once.
    fn refresh_session_workspace(&self, session_id: &str) {
        let Some(roots) = self
            .sessions
            .lock()
            .get(session_id)
            .map(|runtime| runtime.workspace_roots.clone())
        else {
            return;
        };
        let cwd = self.session_cwd.lock().get(session_id).cloned();
        if let Some(root) = cwd.and_then(|cwd| roots.root(&cwd, PluginSandbox::tab_workspace_root))
        {
            self.vm.grant_tab_workspace_root(root);
        }
        let pad = self
            .session_exec_env
            .lock()
            .get(session_id)
            .and_then(|env| env.get("CODETERM_PAD_DIR"))
            .filter(|pad| !pad.is_empty())
            .map(PathBuf::from);
        let pad_root = pad.and_then(|pad| {
            roots.root(&pad, |pad| {
                let _ = std::fs::create_dir_all(pad);
                PluginSandbox::tab_workspace_root(pad)
            })
        });
        if let Some(root) = pad_root {
            self.vm.grant_tab_workspace_root(root);
        }
    }

    fn exec_env_scope(&self, session_id: &str) -> super::host_exec::HostExecEnvGuard {
        let env = self
            .session_exec_env
            .lock()
            .get(session_id)
            .cloned()
            .unwrap_or_default();
        super::host_exec::host_env_scope(env)
    }

    fn normalize_plugin_origins(&self, messages: &mut [ChatMsg]) {
        for message in messages {
            message.refresh_segments();
            if message.inbound_kind.as_deref() == Some("plugin")
                || message.from_plugin.is_some()
                || message.plugin_icon_svg.is_some()
            {
                message.inbound_kind = Some("plugin".into());
                message.from_plugin = Some(self.id.clone());
                message.plugin_icon_svg = self.icon_svg.clone();
            }
        }
    }
}

#[derive(Deserialize, ts_rs::TS)]
struct OpenOut {
    #[serde(default, rename = "sessionId", alias = "session_id")]
    session_id: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// `poll` may return a bare `NormalizedChatMessage[]` (legacy/cursorless) or the
/// cursor-delta envelope `{ messages, cursor }`.
#[derive(Deserialize, ts_rs::TS)]
#[serde(untagged)]
enum PollOut {
    List(Vec<ChatMsg>),
    Wrapped {
        #[serde(default)]
        messages: Vec<ChatMsg>,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        done: Option<bool>,
    },
}

#[derive(Deserialize, ts_rs::TS)]
struct PluginModel {
    id: String,
    #[serde(default, rename = "displayName", alias = "display_name")]
    display_name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    available: Option<bool>,
    #[serde(default)]
    group: Option<String>,
}

/// `cancelTurn` may return nothing (cancel requested), a boolean, or `{ cancelled }`.
#[derive(Deserialize)]
#[serde(untagged)]
enum CancelOut {
    Flag(bool),
    Receipt {
        #[serde(default = "cancel_requested")]
        cancelled: bool,
    },
    Unit(()),
}

fn cancel_requested() -> bool {
    true
}

impl CancelOut {
    fn cancelled(&self) -> bool {
        match self {
            Self::Flag(cancelled) | Self::Receipt { cancelled } => *cancelled,
            Self::Unit(()) => true,
        }
    }
}

#[derive(Deserialize)]
struct PluginPreset {
    id: String,
    name: String,
    #[serde(default)]
    description: Option<String>,
}

#[derive(Deserialize)]
struct PluginSessionInfo {
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    context: Option<codeterm_types::agent::context::TurnContext>,
}

fn map_err(method: &str, e: super::vm::VmError) -> ChatBackendError {
    match e {
        VmError::AdmissionBusy => {
            ChatBackendError::Busy(format!("plugin {method} refused before entry"))
        }
        e => ChatBackendError::Call(format!("plugin {method} failed: {e:?}")),
    }
}

fn chatbackend_host_exec_env(
    vm: &Arc<PluginVm>,
    ctx: &serde_json::Value,
) -> Result<HashMap<String, String>, String> {
    let mut env = HashMap::from([("CODETERM_API_TOKEN".into(), String::new())]);
    if let Some(tab_id) = ctx.get("tabId").and_then(|v| v.as_str()) {
        env.insert("CODETERM_TAB_ID".to_string(), tab_id.to_string());
    }
    if let Some(workspace_id) = ctx.get("workspaceId").and_then(|v| v.as_str()) {
        env.insert(
            "CODETERM_WORKSPACE_ID".to_string(),
            workspace_id.to_string(),
        );
    }
    if let Some(pad_dir) = ctx.get("padDir").and_then(|v| v.as_str()) {
        env.insert("CODETERM_PAD_DIR".to_string(), pad_dir.to_string());
    }
    let socket_path = vm
        .service()
        .map(|svc| svc.socket_display_path())
        .unwrap_or_default();
    env.insert("CODETERM_SOCKET_PATH".to_string(), socket_path);
    if let Some(svc) = vm.service() {
        let api_url = svc.api_base_url();
        let port = api_url.rsplit(':').next().unwrap_or("7685").to_string();
        env.insert("CODETERM_API_URL".to_string(), api_url);
        env.insert("CODETERM_API_PORT".to_string(), port);
        if let (Some(tab_id), Some(nonce)) = (
            ctx.get("tabId").and_then(|value| value.as_str()),
            ctx.get("bindingNonce").and_then(|value| value.as_str()),
        ) {
            env.extend(svc.tab_process_env(tab_id, nonce)?);
        }
    }
    Ok(env)
}

impl ChatBackendProvider for JsChatBackend {
    fn general_agent_offer_when_absent(&self) -> bool {
        self.general_agent_offer_when_absent
    }

    fn attachment_capabilities(&self) -> crate::provider::AttachmentCapabilities {
        self.attachments
    }

    fn agent_runtime(&self) -> Option<crate::agent_runtime::AgentRuntimeCapability> {
        self.agent_runtime.clone()
    }

    fn remote_task_capability(&self) -> Option<crate::remote_tasks::RemoteTaskCapability> {
        self.remote_task.clone()
    }

    fn discover_remote_task(
        &self,
    ) -> Result<Option<crate::remote_tasks::RemoteTaskDiscovery>, ChatBackendError> {
        if self.remote_task.is_none() {
            return Ok(None);
        }
        match call_json::<crate::remote_tasks::RemoteTaskDiscovery>(
            &self.vm,
            "discoverRemoteTask",
            &[],
        ) {
            Ok(discovery) => Ok(Some(discovery)),
            Err(VmError::MissingFunction(_)) => Ok(None),
            Err(VmError::Script(message)) if message.contains("not a function") => Ok(None),
            Err(error) => Err(map_err("discoverRemoteTask", error)),
        }
    }

    fn id(&self) -> &str {
        &self.id
    }

    fn supports_agent_tasks(&self) -> bool {
        self.agent_tasks
            && super::vm::has_method(&self.vm, "runAgentTask")
            && super::vm::has_method(&self.vm, "abortAgentTask")
    }

    fn run_agent_task(
        &self,
        request: &crate::agent_task::AgentTaskRequest,
    ) -> Result<crate::agent_task::AgentTaskResult, String> {
        crate::agent_task::validate_input(&request.input)?;
        if !self.supports_agent_tasks() {
            return Err("provider does not support bounded agent tasks".into());
        }
        if request.cancellation.is_cancelled() || std::time::Instant::now() >= request.deadline {
            return Err("agent task cancelled or expired".into());
        }
        let context = serde_json::to_value(&request.input).map_err(|e| e.to_string())?;
        let _scope = super::host_exec::host_env_scope(HashMap::new());
        let output = super::vm::call_json_interruptible(
            &self.vm,
            "runAgentTask",
            &[context],
            request.cancellation.clone(),
            request.deadline,
        )
        .map_err(|e| format!("agent task failed: {e:?}"))?;
        crate::agent_task::validate_result(output)
    }

    fn abort_agent_task(&self, run_id: &str) -> Result<(), String> {
        if !self.supports_agent_tasks() {
            return Err("provider does not support bounded agent tasks".into());
        }
        super::vm::call_json_interruptible::<serde_json::Value>(
            &self.vm,
            "abortAgentTask",
            &[json!(run_id)],
            crate::converter::ConversionCancellation::default(),
            std::time::Instant::now() + std::time::Duration::from_secs(2),
        )
        .map(|_| ())
        .map_err(|e| format!("agent abort failed: {e:?}"))
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn spawnable(&self) -> bool {
        self.spawnable
    }

    fn watcher_capable(&self) -> bool {
        self.watcher_capable
    }

    fn supports_session_config(&self) -> bool {
        self.session_config
    }

    fn reports_group_usage(&self) -> bool {
        self.reports_group_usage
    }

    fn model_groups(&self) -> Vec<crate::provider::ModelGroup> {
        self.model_groups.clone()
    }

    fn model_group_usage(&self) -> Vec<crate::provider::ModelGroupUsage> {
        if !self.reports_group_usage {
            return Vec::new();
        }
        call_json::<Vec<crate::provider::ModelGroupUsage>>(&self.vm, "modelGroupUsage", &[])
            .unwrap_or_default()
    }

    fn icon_hint(&self) -> Option<&str> {
        None
    }

    fn icon_svg(&self) -> Option<&str> {
        self.icon_svg.as_deref()
    }

    fn icon_color(&self) -> Option<&str> {
        self.icon_color.as_deref()
    }

    fn model_catalogue_capability(&self) -> ModelCatalogueCapability {
        self.model_catalogue.clone()
    }

    fn model_catalogue_input_files(&self) -> Vec<PathBuf> {
        self.model_catalogue_input_files.clone()
    }

    fn open_session(&self, ctx: serde_json::Value) -> Result<String, ChatBackendError> {
        let host_cwd = Self::host_cwd_from_ctx(&ctx);
        if let Some(cwd) = host_cwd.as_deref() {
            self.vm.grant_tab_workspace(cwd);
        }
        if let Some(pad) = Self::host_pad_from_ctx(&ctx) {
            self.grant_session_pad(&pad);
        }
        let exec_env = chatbackend_host_exec_env(&self.vm, &ctx).map_err(ChatBackendError::Call)?;
        let session_vm = if self.session_vms {
            let vm = self.vm.fork_session();
            Some(Arc::new(vm.map_err(|e| map_err("openSession", e))?))
        } else {
            None
        };
        let wake = Arc::new(tokio::sync::Notify::new());
        let vm = session_vm.clone().unwrap_or_else(|| self.vm.clone());
        let _guard = super::host_exec::host_env_scope(exec_env.clone());
        let owner = session_vm.as_ref().map(|vm| vm.session_owner());
        let _scope = session::enter(owner, wake.clone());
        let out: OpenOut =
            call_json(&vm, "openSession", &[ctx]).map_err(|e| map_err("openSession", e))?;
        if let Some(e) = out.error {
            return Err(ChatBackendError::Call(e));
        }
        let session_id = out
            .session_id
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ChatBackendError::Call("openSession returned no sessionId".into()))?;
        {
            let mut sessions = self.sessions.lock();
            // A second VM cannot see the first one's session, so a reused id would silently fork it.
            if session_vm.is_some() && sessions.contains_key(&session_id) {
                return Err(ChatBackendError::Call(format!(
                    "openSession returned session {session_id}, which is already open"
                )));
            }
            let runtime = session::SessionRuntime {
                vm: session_vm,
                wake,
                workspace_roots: Arc::default(),
            };
            sessions.insert(session_id.clone(), runtime);
        }
        self.session_exec_env
            .lock()
            .insert(session_id.clone(), exec_env);
        if let Some(cwd) = host_cwd {
            self.session_cwd.lock().insert(session_id.clone(), cwd);
        }
        Ok(session_id)
    }

    fn holds_live_work(&self) -> bool {
        !self.sessions.lock().is_empty() || self.vm.has_active_operations()
    }

    fn session_wake(&self, session_id: &str) -> Option<Arc<tokio::sync::Notify>> {
        let sessions = self.sessions.lock();
        sessions.get(session_id).map(|runtime| runtime.wake.clone())
    }

    fn send_message(&self, session_id: &str, text: &str) -> Result<(), ChatBackendError> {
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        call_json::<serde_json::Value>(&call.vm, "sendMessage", &[json!(session_id), json!(text)])
            .map_err(|e| map_err("sendMessage", e))?;
        self.wake_session(session_id);
        Ok(())
    }

    fn send_message_with_attachments(
        &self,
        session_id: &str,
        text: &str,
        attachments: &[ChatAttachment],
    ) -> Result<(), ChatBackendError> {
        if attachments.is_empty() {
            return self.send_message(session_id, text);
        }
        if attachments.len() > MAX_INBOUND_ATTACHMENTS
            || attachment_data_bytes(attachments) > MAX_INBOUND_ATTACHMENT_BYTES
        {
            return Err(ChatBackendError::Call(
                "sendMessage attachment limit exceeded".into(),
            ));
        }
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        call_json::<serde_json::Value>(
            &call.vm,
            "sendMessage",
            &[json!(session_id), json!(text), json!(attachments)],
        )
        .map_err(|e| map_err("sendMessage", e))?;
        self.wake_session(session_id);
        Ok(())
    }

    fn supports_compact(&self) -> bool {
        self.compact && super::vm::has_method(&self.vm, "compactSession")
    }

    fn compact_session(
        &self,
        session_id: &str,
        instructions: Option<&str>,
    ) -> Result<ChatBackendCompactReceipt, ChatBackendError> {
        if !self.supports_compact() {
            return Err(ChatBackendError::Call(
                "this chatBackend does not support manual context compaction".into(),
            ));
        }
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        let args = match instructions {
            Some(instructions) => vec![json!(session_id), json!(instructions)],
            None => vec![json!(session_id)],
        };
        let (cancellation, deadline) = super::call_deadline::LongCall::Compaction.interrupt();
        let receipt: ChatBackendCompactReceipt = super::vm::call_json_interruptible(
            &call.vm,
            "compactSession",
            &args,
            cancellation,
            deadline,
        )
        .map_err(|error| map_err("compactSession", error))?;
        if receipt.session_id != session_id {
            return Err(ChatBackendError::Call(
                "compactSession returned a foreign session receipt".into(),
            ));
        }
        drop(call);
        self.wake_session(session_id);
        Ok(receipt)
    }

    fn supports_inbound_boundary(&self) -> bool {
        self.inbound_boundary
    }

    fn inbound_boundary(
        &self,
        session_id: &str,
    ) -> Result<Option<crate::chatbackend_provider::inbound::InboundBoundary>, ChatBackendError>
    {
        let call = self.session_call(session_id);
        let boundary: Option<crate::chatbackend_provider::inbound::InboundBoundary> =
            call_json(&call.vm, "inboundBoundary", &[json!(session_id)])
                .map_err(|error| map_err("inboundBoundary", error))?;
        if boundary.as_ref().is_some_and(|boundary| {
            !boundary.identity.valid() || boundary.identity.session_id != session_id
        }) {
            return Err(ChatBackendError::Call(
                "foreign or invalid inbound boundary".into(),
            ));
        }
        Ok(boundary)
    }

    fn consume_inbound_boundary(
        &self,
        session_id: &str,
        request: crate::chatbackend_provider::inbound::ConsumeInboundBoundary,
    ) -> Result<crate::chatbackend_provider::inbound::InboundBoundaryReceipt, ChatBackendError>
    {
        if request.claims.iter().any(|claim| claim.text.is_empty()) {
            return Err(ChatBackendError::Call("empty inbound claim text".into()));
        }
        if request.claims.len() > MAX_INBOUND_CLAIMS
            || request
                .claims
                .iter()
                .map(|claim| claim.text.len())
                .sum::<usize>()
                > MAX_INBOUND_BYTES
            || request
                .claims
                .iter()
                .any(|claim| claim.attachments.len() > MAX_INBOUND_ATTACHMENTS)
            || request
                .claims
                .iter()
                .map(|claim| attachment_data_bytes(&claim.attachments))
                .fold(0usize, usize::saturating_add)
                > MAX_INBOUND_ATTACHMENT_BYTES
        {
            return Err(ChatBackendError::Call(
                "inbound claim limit exceeded".into(),
            ));
        }
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        let receipt: crate::chatbackend_provider::inbound::InboundBoundaryReceipt = call_json(
            &call.vm,
            "consumeInboundBoundary",
            &[json!(session_id), json!(request)],
        )
        .map_err(|error| map_err("consumeInboundBoundary", error))?;
        if !receipt.identity.valid()
            || receipt.identity.session_id != session_id
            || receipt.send_ids.len() > MAX_INBOUND_CLAIMS
        {
            return Err(ChatBackendError::Call(
                "foreign or invalid inbound receipt".into(),
            ));
        }
        self.wake_session(session_id);
        Ok(receipt)
    }

    fn inbound_boundary_status(
        &self,
        session_id: &str,
        boundary_id: &str,
    ) -> Result<crate::chatbackend_provider::inbound::InboundBoundaryReceipt, ChatBackendError>
    {
        let call = self.session_call(session_id);
        let receipt: crate::chatbackend_provider::inbound::InboundBoundaryReceipt = call_json(
            &call.vm,
            "inboundBoundaryStatus",
            &[json!(session_id), json!(boundary_id)],
        )
        .map_err(|error| map_err("inboundBoundaryStatus", error))?;
        if !receipt.identity.valid()
            || receipt.identity.session_id != session_id
            || receipt.identity.boundary_id != boundary_id
            || receipt.send_ids.len() > MAX_INBOUND_CLAIMS
        {
            return Err(ChatBackendError::Call(
                "foreign or invalid inbound status".into(),
            ));
        }
        Ok(receipt)
    }

    fn context_owner(&self) -> ContextOwner {
        self.context_owner
    }

    fn supports_send_turn(&self) -> bool {
        super::vm::has_method(&self.vm, "sendTurn")
    }

    fn send_turn(&self, session_id: &str, turn: HostTurn) -> Result<(), ChatBackendError> {
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        let turn = serde_json::to_value(&turn)
            .map_err(|e| ChatBackendError::Call(format!("sendTurn payload failed: {e}")))?;
        match call_json::<serde_json::Value>(&call.vm, "sendTurn", &[json!(session_id), turn]) {
            Ok(_) => {
                self.wake_session(session_id);
                Ok(())
            }
            Err(VmError::MissingFunction(_)) => {
                Err(ChatBackendError::Call(CONTEXT_OWNER_UNSUPPORTED.into()))
            }
            Err(VmError::Script(msg)) if msg.contains("not a function") => {
                Err(ChatBackendError::Call(CONTEXT_OWNER_UNSUPPORTED.into()))
            }
            Err(e) => Err(map_err("sendTurn", e)),
        }
    }

    fn cancel_turn(&self, session_id: &str) -> Result<bool, ChatBackendError> {
        let call = self.session_call(session_id);
        let out = match call_json::<CancelOut>(&call.vm, "cancelTurn", &[json!(session_id)]) {
            Ok(out) => out,
            Err(VmError::MissingFunction(_)) => return Ok(false),
            Err(VmError::Script(msg)) if msg.contains("not a function") => return Ok(false),
            Err(error) => return Err(map_err("cancelTurn", error)),
        };
        drop(call);
        self.wake_session(session_id);
        Ok(out.cancelled())
    }

    fn pump(&self, session_id: &str) -> Result<(), ChatBackendError> {
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        // Optional export, best-effort: log failures instead of swallowing silently so poll loop stays alive.
        if let Err(err) = call_json::<serde_json::Value>(&call.vm, "pump", &[json!(session_id)]) {
            if !matches!(err, VmError::MissingFunction(_)) {
                log::warn!(
                    "[chatbackend] pump failed plugin={} session={}: {err}",
                    self.id,
                    session_id
                );
            }
        }
        Ok(())
    }

    fn poll(
        &self,
        session_id: &str,
        cursor: Option<&str>,
    ) -> Result<StructuredChat, ChatBackendError> {
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        let out: PollOut = call_json(&call.vm, "poll", &[json!(session_id), json!(cursor)])
            .map_err(|e| map_err("poll", e))?;
        Ok(match out {
            PollOut::List(mut messages) => {
                self.normalize_plugin_origins(&mut messages);
                StructuredChat {
                    messages,
                    cursor: None,
                    // Legacy list pollers do not advertise busy state, so watcher arming is host-gated only.
                    done: None,
                    ..Default::default()
                }
            }
            PollOut::Wrapped {
                mut messages,
                cursor,
                done,
            } => {
                self.normalize_plugin_origins(&mut messages);
                StructuredChat {
                    messages,
                    cursor,
                    done,
                    ..Default::default()
                }
            }
        })
    }

    fn supports_history_page(&self) -> bool {
        self.history_page && super::vm::has_method(&self.vm, "historyPage")
    }

    fn history_page(
        &self,
        session_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<HistoryPage, ChatBackendError> {
        if !self.supports_history_page() {
            return Err(ChatBackendError::Call(
                "this chatBackend does not page older history".into(),
            ));
        }
        let limit = history_page::clamp_limit(limit);
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        let page: HistoryPage = call_json(
            &call.vm,
            "historyPage",
            &[json!(session_id), json!(cursor), json!(limit)],
        )
        .map_err(|error| map_err("historyPage", error))?;
        drop(call);
        let mut page = page.bounded(limit).map_err(ChatBackendError::Call)?;
        self.normalize_plugin_origins(&mut page.messages);
        Ok(page)
    }

    fn supports_completed_usage(&self) -> bool {
        super::vm::has_method(&self.vm, "completedUsage")
    }

    fn completed_usage(
        &self,
        session_id: &str,
    ) -> Result<Vec<crate::token_usage::CompletedUsage>, ChatBackendError> {
        let call = self.session_call(session_id);
        let rows: Vec<crate::token_usage::CompletedUsage> =
            call_json(&call.vm, "completedUsage", &[json!(session_id)])
                .map_err(|e| map_err("completedUsage", e))?;
        if rows.len() > 1024 {
            return Err(ChatBackendError::Call(
                "completed usage exceeds response limit".into(),
            ));
        }
        Ok(rows)
    }

    fn close_session(&self, session_id: &str) -> Result<(), ChatBackendError> {
        let call = self.session_call(session_id);
        // Optional export; a missing `closeSession` is not an error.
        let _ = call_json::<serde_json::Value>(&call.vm, "closeSession", &[json!(session_id)]);
        drop(call);
        self.forget_session(session_id);
        Ok(())
    }

    fn close_session_confirmed(
        &self,
        session_id: &str,
        deadline: std::time::Instant,
    ) -> Result<(), ChatBackendError> {
        let call = self.session_call(session_id);
        let raw = super::vm::call_json_interruptible::<serde_json::Value>(
            &call.vm,
            "closeSession",
            &[json!(session_id)],
            crate::converter::ConversionCancellation::default(),
            deadline,
        )
        .map_err(|error| map_err("closeSession", error))?;
        let preview = raw_reply_preview(&raw);
        let receipt: crate::chatbackend_provider::ChatBackendCloseReceipt =
            serde_json::from_value(raw).map_err(|error| {
                ChatBackendError::Call(format!(
                    "invalid closeSession reply (raw: {preview}): {error}"
                ))
            })?;
        if receipt.session_id != session_id || !receipt.process_exited {
            return Err(ChatBackendError::Call(format!(
                "closeSession did not confirm the owned session process exit (raw: {preview})"
            )));
        }
        drop(call);
        self.forget_session(session_id);
        Ok(())
    }

    fn retire_session(&self, session_id: &str) {
        self.forget_session(session_id);
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        let models: Vec<PluginModel> = match call_json(&self.vm, "listModels", &[]) {
            Ok(models) => models,
            Err(VmError::MissingFunction(_)) => return Ok(Vec::new()),
            Err(VmError::Script(msg)) if msg.contains("not a function") => return Ok(Vec::new()),
            Err(error) => return Err(map_err("listModels", error)),
        };
        Ok(models
            .into_iter()
            .map(|m| ModelInfo {
                default_reasoning_effort: None,
                display_name: m.display_name.unwrap_or_else(|| m.id.clone()),
                id: m.id,
                description: m.description,
                available: m.available,
                availability: None,
                primary: None,
                featured: None,
                badge: None,
                group: m.group,
                reasoning_efforts: None,
            })
            .collect())
    }

    fn list_presets(&self) -> Result<Vec<PresetInfo>, ChatBackendError> {
        let presets = match call_json::<Vec<PluginPreset>>(&self.vm, "listPresets", &[]) {
            Ok(presets) => presets,
            Err(VmError::MissingFunction(_)) => return Ok(Vec::new()),
            Err(VmError::Script(msg)) if msg.contains("not a function") => return Ok(Vec::new()),
            Err(e) => return Err(map_err("listPresets", e)),
        };
        Ok(presets
            .into_iter()
            .map(|p| PresetInfo {
                id: p.id,
                name: p.name,
                description: p.description,
            })
            .collect())
    }

    fn session_info(&self, session_id: &str) -> Result<ChatSessionInfo, ChatBackendError> {
        let call = self.session_call(session_id);
        // Optional export — a bare backend with no `sessionInfo` reports no model.
        let info =
            match call_json::<PluginSessionInfo>(&call.vm, "sessionInfo", &[json!(session_id)]) {
                Ok(info) => info,
                Err(VmError::MissingFunction(_)) => return Ok(ChatSessionInfo::default()),
                Err(VmError::Script(msg)) if msg.contains("not a function") => {
                    return Ok(ChatSessionInfo::default())
                }
                Err(e) => return Err(map_err("sessionInfo", e)),
            };
        Ok(ChatSessionInfo {
            model: info.model,
            context: info
                .context
                .filter(codeterm_types::agent::context::TurnContext::valid),
        })
    }

    fn grant_tab_workspace(&self, cwd: &std::path::Path) {
        self.vm.grant_tab_workspace(cwd);
    }

    fn model_switch(&self) -> crate::provider::ModelSwitchMode {
        if super::vm::has_method(&self.vm, "setModel") {
            crate::provider::ModelSwitchMode::Live
        } else {
            crate::provider::ModelSwitchMode::Unsupported
        }
    }

    fn set_model(&self, session_id: &str, model: &str) -> Result<(), ChatBackendError> {
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        // Required for a switch — a missing export surfaces as an error so the command reports "unsupported".
        match call_json::<serde_json::Value>(
            &call.vm,
            "setModel",
            &[json!(session_id), json!(model)],
        ) {
            Ok(_) => Ok(()),
            Err(VmError::MissingFunction(_)) => Err(ChatBackendError::Call(
                "this chatBackend does not support switching the model".into(),
            )),
            Err(VmError::Script(msg)) if msg.contains("not a function") => {
                Err(ChatBackendError::Call(
                    "this chatBackend does not support switching the model".into(),
                ))
            }
            Err(e) => Err(map_err("setModel", e)),
        }
    }

    fn watcher_tick(
        &self,
        session_id: &str,
        input: serde_json::Value,
    ) -> Result<(), ChatBackendError> {
        self.refresh_session_workspace(session_id);
        let call = self.session_call(session_id);
        match call_json::<serde_json::Value>(&call.vm, "watcherTick", &[json!(session_id), input]) {
            Ok(_) => {
                self.wake_session(session_id);
                Ok(())
            }
            Err(VmError::MissingFunction(_)) => Err(ChatBackendError::Call(
                "this chatBackend does not support watcher mode".into(),
            )),
            Err(VmError::Script(msg)) if msg.contains("not a function") => Err(
                ChatBackendError::Call("this chatBackend does not support watcher mode".into()),
            ),
            Err(e) => Err(map_err("watcherTick", e)),
        }
    }
}

#[cfg(test)]
mod history_page_tests;
#[cfg(test)]
mod tests;

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    PluginModel::export_all(config)?;
    OpenOut::export_all(config)?;
    PollOut::export_all(config)?;
    Ok(())
}

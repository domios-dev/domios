use super::{engine, model::RuntimeFailure};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{
    AgentRuntimeCapability, RuntimeContext, RuntimeMcpServer, RuntimeMcpServerStatus,
    RuntimeOperation, RuntimeResult,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

const LIST_METHOD: &str = "mcpServerStatus/list";
const RELOAD_METHOD: &str = "config/mcpServer/reload";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpControlAction {
    Status,
    Reconnect,
    Toggle,
    Reload,
    SignIn,
}

impl McpControlAction {
    /// Reading and reloading concern the whole list; the other actions name one server.
    fn whole_list(self) -> bool {
        matches!(self, Self::Status | Self::Reload)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum McpOutcomeStatus {
    Verified,
    Pending,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMutationOutcome {
    pub action: McpControlAction,
    pub server_name: String,
    pub status: McpOutcomeStatus,
    pub observed_state: RuntimeMcpServerStatus,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpBinding {
    pub tab_id: String,
    pub thread_id: String,
    pub binding_nonce: String,
    pub epoch: u64,
    pub account_id: String,
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpRequest {
    pub action: McpControlAction,
    pub binding: Option<McpBinding>,
    pub server_name: Option<String>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServersSnapshot {
    pub supported: bool,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<McpBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<McpMutationOutcome>,
    pub can_reload: bool,
    pub servers: Vec<RuntimeMcpServer>,
}

impl McpServersSnapshot {
    fn unavailable(supported: bool, reason: &'static str) -> Self {
        Self {
            supported,
            available: false,
            reason: Some(reason.into()),
            binding: None,
            outcome: None,
            can_reload: false,
            servers: Vec::new(),
        }
    }
}

fn safe_runtime_error(error: &RuntimeFailure) -> &'static str {
    match error {
        RuntimeFailure::Superseded => "Live session changed; refresh MCP status and try again.",
        RuntimeFailure::Deadline => "MCP control timed out.",
        RuntimeFailure::PipeEof
        | RuntimeFailure::PipeFailure { .. }
        | RuntimeFailure::ProcessExited { .. }
        | RuntimeFailure::SpawnFailed { .. } => "Live session runtime is unavailable.",
        RuntimeFailure::SignInRequired => "Account sign-in is required for MCP controls.",
        RuntimeFailure::PrewriteRefused(_) | RuntimeFailure::Refused(_) => {
            "MCP control was refused by session policy or authority."
        }
        _ => "MCP control failed.",
    }
}

fn static_unavailable_reason(reason: Option<&str>) -> &'static str {
    match reason {
        Some("MCP server inspection is unavailable on this runtime.") => {
            "MCP server inspection is unavailable on this runtime."
        }
        _ => "Live session handle is not active.",
    }
}

/// A reload restarts the servers, which would cut off a tool the agent is using.
fn reload_refusal(action: McpControlAction, context: &RuntimeContext) -> Option<&'static str> {
    (action == McpControlAction::Reload && context.active_turn_id.is_some())
        .then_some("The agent is working. Reload the MCP servers when it has finished.")
}

fn valid_server_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && trimmed == name
        && trimmed.len() <= 128
        && !trimmed.chars().any(char::is_control)
}

fn capture_binding(
    tab_id: &str,
    context: &RuntimeContext,
    account_id: &str,
    generation: u64,
) -> Result<McpBinding, &'static str> {
    let thread_id = context
        .thread_id
        .clone()
        .ok_or("Live session is not bound yet.")?;
    Ok(McpBinding {
        tab_id: tab_id.to_owned(),
        thread_id,
        binding_nonce: context.binding_nonce.clone(),
        epoch: context.epoch,
        account_id: account_id.to_owned(),
        generation,
    })
}

fn binding_identity_matches(expected: &McpBinding, current: &McpBinding) -> bool {
    expected.tab_id == current.tab_id
        && expected.thread_id == current.thread_id
        && expected.binding_nonce == current.binding_nonce
        && expected.epoch == current.epoch
        && expected.account_id == current.account_id
}

fn authorize_request(
    request: &McpRequest,
    current: &McpBinding,
) -> Result<Option<u64>, &'static str> {
    if let Some(binding) = request.binding.as_ref() {
        if !binding_identity_matches(binding, current) {
            return Err("MCP control targets a foreign or stale session binding.");
        }
    }
    match request.action {
        McpControlAction::Status => {
            if request.server_name.is_some() || request.enabled.is_some() {
                return Err("MCP status request does not accept mutation fields.");
            }
            if let Some(binding) = request.binding.as_ref() {
                if binding.generation == 0 {
                    return Err("MCP status binding requires a positive handle generation.");
                }
                return Ok(Some(binding.generation));
            }
            Ok(None)
        }
        McpControlAction::Reconnect => {
            if request.enabled.is_some() {
                return Err("MCP reconnect does not accept an enabled flag.");
            }
            let binding = request
                .binding
                .as_ref()
                .ok_or("MCP reconnect requires a current session binding.")?;
            if binding.generation == 0 {
                return Err("MCP reconnect requires a live handle generation.");
            }
            let server_name = request
                .server_name
                .as_deref()
                .ok_or("MCP reconnect requires a server name.")?;
            if !valid_server_name(server_name) {
                return Err("MCP server name is malformed.");
            }
            Ok(Some(binding.generation))
        }
        McpControlAction::Reload => {
            if request.server_name.is_some() || request.enabled.is_some() {
                return Err("MCP reload does not accept server fields.");
            }
            match request.binding.as_ref() {
                Some(binding) if binding.generation > 0 => Ok(Some(binding.generation)),
                _ => Err("MCP reload requires a current session binding."),
            }
        }
        McpControlAction::SignIn => {
            if request.enabled.is_some() {
                return Err("MCP sign-in does not accept an enabled flag.");
            }
            if !request
                .server_name
                .as_deref()
                .is_some_and(valid_server_name)
            {
                return Err("MCP sign-in requires a valid server name.");
            }
            match request.binding.as_ref() {
                Some(binding) if binding.generation > 0 => Ok(Some(binding.generation)),
                _ => Err("MCP sign-in requires a current session binding."),
            }
        }
        McpControlAction::Toggle => {
            let binding = request
                .binding
                .as_ref()
                .ok_or("MCP toggle requires a current session binding.")?;
            if binding.generation == 0 {
                return Err("MCP toggle requires a live handle generation.");
            }
            let server_name = request
                .server_name
                .as_deref()
                .ok_or("MCP toggle requires a server name.")?;
            if !valid_server_name(server_name) {
                return Err("MCP server name is malformed.");
            }
            if request.enabled.is_none() {
                return Err("MCP toggle requires a boolean enabled state.");
            }
            Ok(Some(binding.generation))
        }
    }
}

fn build_operation(
    binding: &McpBinding,
    request: &McpRequest,
    expected_generation: Option<u64>,
) -> RuntimeOperation {
    let mut payload = match request.action {
        McpControlAction::Status => json!({ "action": "status" }),
        McpControlAction::Reload => json!({ "action": "reload" }),
        McpControlAction::SignIn => json!({
            "action": "signIn",
            "serverName": request.server_name.as_deref().unwrap_or_default(),
        }),
        McpControlAction::Reconnect => json!({
            "action": "reconnect",
            "serverName": request.server_name.as_deref().unwrap_or_default(),
        }),
        McpControlAction::Toggle => json!({
            "action": "toggle",
            "serverName": request.server_name.as_deref().unwrap_or_default(),
            "enabled": request.enabled.unwrap_or(false),
        }),
    };
    if let (Some(generation), Some(obj)) = (expected_generation, payload.as_object_mut()) {
        obj.insert("expectedGeneration".into(), Value::from(generation));
    }
    RuntimeOperation::Control {
        thread_id: Some(binding.thread_id.clone()),
        action: "mcp".into(),
        value: payload,
    }
}

fn evaluate_target_outcome(request: &McpRequest, target: &RuntimeMcpServer) -> McpMutationOutcome {
    let name = target.name.clone();
    let observed = target.status;
    let (status, message) = match request.action {
        McpControlAction::Reconnect => match observed {
            RuntimeMcpServerStatus::Connected => (
                McpOutcomeStatus::Verified,
                format!("Reconnected {name}: Connected."),
            ),
            RuntimeMcpServerStatus::Pending => (
                McpOutcomeStatus::Pending,
                format!("Reconnect for {name} is still pending."),
            ),
            RuntimeMcpServerStatus::NeedsAuth => (
                McpOutcomeStatus::Failed,
                format!("Reconnect for {name} requires authentication."),
            ),
            RuntimeMcpServerStatus::Failed
            | RuntimeMcpServerStatus::Disabled
            | RuntimeMcpServerStatus::Unknown => (
                McpOutcomeStatus::Failed,
                format!("Reconnect for {name} did not reach connected state."),
            ),
        },
        McpControlAction::Toggle => match request.enabled {
            Some(false) => match observed {
                RuntimeMcpServerStatus::Disabled => {
                    (McpOutcomeStatus::Verified, format!("Disabled {name}."))
                }
                RuntimeMcpServerStatus::Pending => (
                    McpOutcomeStatus::Pending,
                    format!("Disabling {name} is still pending."),
                ),
                _ => (
                    McpOutcomeStatus::Failed,
                    format!("Disabling {name} was not confirmed."),
                ),
            },
            Some(true) => match observed {
                RuntimeMcpServerStatus::Connected => (
                    McpOutcomeStatus::Verified,
                    format!("Enabled {name}: Connected."),
                ),
                RuntimeMcpServerStatus::Pending => (
                    McpOutcomeStatus::Pending,
                    format!("Enabling {name} is still pending."),
                ),
                RuntimeMcpServerStatus::NeedsAuth => (
                    McpOutcomeStatus::Failed,
                    format!("Enabled {name}, but authentication is required."),
                ),
                _ => (
                    McpOutcomeStatus::Failed,
                    format!("Enabling {name} did not reach connected state."),
                ),
            },
            None => (
                McpOutcomeStatus::Failed,
                format!("Toggle for {name} was not confirmed."),
            ),
        },
        McpControlAction::SignIn if target.sign_in_url.is_some() => (
            McpOutcomeStatus::Pending,
            format!("Finish signing in to {name} in the browser."),
        ),
        McpControlAction::SignIn => (
            McpOutcomeStatus::Failed,
            format!("No sign-in page was offered for {name}."),
        ),
        McpControlAction::Status | McpControlAction::Reload => {
            (McpOutcomeStatus::Verified, format!("Refreshed {name}."))
        }
    };
    McpMutationOutcome {
        action: request.action,
        server_name: name,
        status,
        observed_state: observed,
        message,
    }
}

fn parse_result(
    result: RuntimeResult,
    request: &McpRequest,
    binding: &McpBinding,
    expected_generation: Option<u64>,
) -> Result<McpServersSnapshot, &'static str> {
    let RuntimeResult::McpServers {
        thread_id,
        available,
        reason,
        servers,
        generation,
    } = result
    else {
        return Err("Runtime did not confirm live MCP server status.");
    };
    if thread_id != binding.thread_id {
        return Err("Runtime MCP response targeted a different session.");
    }
    if !available {
        if request.action != McpControlAction::Status {
            return Err("Live MCP session handle is unavailable.");
        }
        if !servers.is_empty() || generation != 0 {
            return Err("Runtime MCP unavailable response was malformed.");
        }
        return Ok(McpServersSnapshot::unavailable(
            true,
            static_unavailable_reason(reason.as_deref()),
        ));
    }
    if generation == 0 {
        return Err("Runtime MCP response lacked a live handle generation.");
    }
    if expected_generation.is_some_and(|expected| expected != generation) {
        return Err("Live session handle changed during MCP control.");
    }
    let outcome = if !request.action.whole_list() {
        let target_name = request.server_name.as_deref().unwrap_or_default();
        let mut matches = servers.iter().filter(|server| server.name == target_name);
        let Some(target) = matches.next() else {
            return Err("Target MCP server was not confirmed in refreshed session status.");
        };
        if matches.next().is_some() {
            return Err("Target MCP server was ambiguous in refreshed session status.");
        }
        Some(evaluate_target_outcome(request, target))
    } else {
        None
    };
    let next_binding = McpBinding {
        generation,
        ..binding.clone()
    };
    Ok(McpServersSnapshot {
        supported: true,
        available: true,
        reason: None,
        binding: Some(next_binding),
        outcome,
        can_reload: false,
        servers,
    })
}

fn allows(capability: &AgentRuntimeCapability, method: &str) -> bool {
    capability
        .request_methods
        .get("control")
        .is_some_and(|methods| methods.iter().any(|allowed| allowed == method))
}

/// The embedded SDK host serves the controls itself; another runtime serves them by declaring the
/// request that lists its servers.
fn serves_live_mcp(capability: &AgentRuntimeCapability) -> bool {
    match capability.sdk_runtime.as_ref() {
        Some(sdk) => sdk.live_mcp_controls,
        None => allows(capability, LIST_METHOD),
    }
}

fn tab_supports_live_mcp(svc: &ServiceContext, tab: &str) -> Result<bool, &'static str> {
    let provider = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Tab unavailable.")?;
        if target.restorable_launch.execution_mode.is_some() {
            return Ok(false);
        }
        target.agent_type.clone()
    };
    let Some(provider) = provider else {
        return Ok(false);
    };
    Ok(svc
        .agent_registry
        .with_provider(&provider, |adapter| {
            adapter
                .agent_runtime()
                .is_some_and(|cap| serves_live_mcp(&cap))
        })
        .unwrap_or(false))
}

pub async fn operate(
    svc: &ServiceContext,
    tab: &str,
    request: McpRequest,
) -> Result<McpServersSnapshot, String> {
    let supported = tab_supports_live_mcp(svc, tab).map_err(str::to_owned)?;
    if !supported {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                false,
                "Live MCP server controls are unsupported for this session.",
            ))
        } else {
            Err("Live MCP server controls are unsupported for this session.".into())
        };
    }

    let Some(session) = engine::for_tab(tab) else {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                true,
                "No live session runtime is active yet.",
            ))
        } else {
            Err("No live session runtime is active for MCP control.".into())
        };
    };

    engine::validate_binding(svc, &session)
        .map_err(|error| safe_runtime_error(&error).to_owned())?;
    let capability = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime());
    let Some(capability) = capability.filter(serves_live_mcp) else {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                false,
                "Live MCP server controls are unsupported by this runtime.",
            ))
        } else {
            Err("Live MCP server controls are unsupported by this runtime.".into())
        };
    };

    let process = session.process.lock().clone().filter(|proc_handle| {
        proc_handle.ended.borrow().is_none() && proc_handle.client.ended().borrow().is_none()
    });
    let Some(process) = process else {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                true,
                "Session runtime is inactive.",
            ))
        } else {
            Err("Session runtime is inactive.".into())
        };
    };

    // Outside the SDK host a list can wait for a slow server, and a message the person sends
    // meanwhile needs the gate. A reload holds it, so no turn and no other reload starts beside it.
    let permit = (capability.sdk_runtime.is_some() || request.action == McpControlAction::Reload)
        .then(|| session.gate.try_acquire())
        .transpose()
        .map_err(|_| super::declared_controls::RUNTIME_BUSY_MESSAGE.to_owned())?;

    let context = session.context.lock().clone();
    if let Some(reason) = reload_refusal(request.action, &context) {
        return Err(reason.into());
    }
    let account = session.account.lock().clone();
    let binding = match capture_binding(tab, &context, &account, 0) {
        Ok(binding) => binding,
        Err(reason) if request.action == McpControlAction::Status => {
            return Ok(McpServersSnapshot::unavailable(true, reason));
        }
        Err(reason) => return Err(reason.into()),
    };
    if !super::authority::verifies(svc, tab, &session.provider, &binding.binding_nonce) {
        return Err("Session authority could not be verified for MCP control.".into());
    }
    let expected_generation = authorize_request(&request, &binding).map_err(str::to_owned)?;
    let operation = build_operation(&binding, &request, expected_generation);

    let (result, _) = engine::run_submit_with_origin(
        svc,
        &session,
        &process,
        operation,
        crate::service::messenger::WorkOrigin::DirectOwner,
    )
    .await;
    let mut result = result.map_err(|error| safe_runtime_error(&error).to_owned())?;
    if request.action == McpControlAction::Reload && matches!(result, RuntimeResult::Done) {
        drop(permit);
        let status = McpRequest {
            action: McpControlAction::Status,
            ..request.clone()
        };
        let (listed, _) = engine::run_submit_with_origin(
            svc,
            &session,
            &process,
            build_operation(&binding, &status, expected_generation),
            crate::service::messenger::WorkOrigin::DirectOwner,
        )
        .await;
        result = listed.map_err(|error| safe_runtime_error(&error).to_owned())?;
    }

    if !engine::for_tab(tab).is_some_and(|current| Arc::ptr_eq(&current, &session)) {
        return Err("Session changed while MCP control was in flight.".into());
    }
    engine::validate_binding(svc, &session)
        .map_err(|error| safe_runtime_error(&error).to_owned())?;
    let current_process = session.process.lock().clone();
    if !current_process.is_some_and(|current| Arc::ptr_eq(&current, &process)) {
        return Err("Session process restarted while MCP control was in flight.".into());
    }
    let after_context = session.context.lock().clone();
    let after_account = session.account.lock().clone();
    let after_binding =
        capture_binding(tab, &after_context, &after_account, 0).map_err(str::to_owned)?;
    if !binding_identity_matches(&binding, &after_binding) {
        return Err("Session binding or account changed while MCP control was in flight.".into());
    }

    let mut snapshot =
        parse_result(result, &request, &binding, expected_generation).map_err(str::to_owned)?;
    snapshot.can_reload = snapshot.available && allows(&capability, RELOAD_METHOD);
    Ok(snapshot)
}

#[cfg(test)]
mod tests;

use super::engine;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{
    RuntimeContext, RuntimeMcpServer, RuntimeOperation, RuntimeResult,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpControlAction {
    Status,
    Reconnect,
    Toggle,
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
    pub servers: Vec<RuntimeMcpServer>,
}

impl McpServersSnapshot {
    fn unavailable(supported: bool, reason: impl Into<String>) -> Self {
        Self {
            supported,
            available: false,
            reason: Some(reason.into()),
            binding: None,
            servers: Vec::new(),
        }
    }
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
) -> Result<McpBinding, String> {
    let thread_id = context
        .thread_id
        .clone()
        .ok_or("Runtime session is not bound yet")?;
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

fn authorize_request(request: &McpRequest, current: &McpBinding) -> Result<Option<u64>, String> {
    if let Some(binding) = request.binding.as_ref() {
        if !binding_identity_matches(binding, current) {
            return Err("MCP control targets a foreign or stale session binding".into());
        }
    }
    match request.action {
        McpControlAction::Status => {
            if request.server_name.is_some() || request.enabled.is_some() {
                return Err("MCP status request does not accept mutation fields".into());
            }
            Ok(request.binding.as_ref().map(|binding| binding.generation))
        }
        McpControlAction::Reconnect => {
            if request.enabled.is_some() {
                return Err("MCP reconnect does not accept an enabled flag".into());
            }
            let binding = request
                .binding
                .as_ref()
                .ok_or("MCP reconnect requires a current session binding")?;
            let server_name = request
                .server_name
                .as_deref()
                .ok_or("MCP reconnect requires a server name")?;
            if !valid_server_name(server_name) {
                return Err("MCP server name is malformed".into());
            }
            Ok(Some(binding.generation))
        }
        McpControlAction::Toggle => {
            let binding = request
                .binding
                .as_ref()
                .ok_or("MCP toggle requires a current session binding")?;
            let server_name = request
                .server_name
                .as_deref()
                .ok_or("MCP toggle requires a server name")?;
            if !valid_server_name(server_name) {
                return Err("MCP server name is malformed".into());
            }
            if request.enabled.is_none() {
                return Err("MCP toggle requires a boolean enabled state".into());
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

fn parse_result(
    result: RuntimeResult,
    request: &McpRequest,
    binding: &McpBinding,
) -> Result<McpServersSnapshot, String> {
    let RuntimeResult::McpServers {
        thread_id,
        available,
        reason,
        servers,
        generation,
    } = result
    else {
        return Err("Runtime did not confirm live MCP server status".into());
    };
    if thread_id != binding.thread_id {
        return Err("Runtime MCP response targeted a different session".into());
    }
    if request.action != McpControlAction::Status {
        if !available {
            return Err(reason.unwrap_or_else(|| "Live MCP session handle unavailable".into()));
        }
        let target_name = request.server_name.as_deref().unwrap_or_default();
        if !servers.iter().any(|server| server.name == target_name) {
            return Err(format!(
                "MCP server '{target_name}' was not confirmed in refreshed session status"
            ));
        }
    }
    let next_binding = McpBinding {
        generation,
        ..binding.clone()
    };
    Ok(McpServersSnapshot {
        supported: true,
        available,
        reason,
        binding: Some(next_binding),
        servers,
    })
}

fn tab_supports_live_mcp(svc: &ServiceContext, tab: &str) -> Result<bool, String> {
    let provider = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Tab unavailable")?;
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
                .and_then(|cap| cap.sdk_runtime)
                .is_some_and(|sdk| sdk.live_mcp_controls)
        })
        .unwrap_or(false))
}

pub async fn operate(
    svc: &ServiceContext,
    tab: &str,
    request: McpRequest,
) -> Result<McpServersSnapshot, String> {
    let supported = tab_supports_live_mcp(svc, tab)?;
    if !supported {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                false,
                "Live MCP server controls are unsupported for this session.",
            ))
        } else {
            Err("Live MCP server controls are unsupported for this session".into())
        };
    }

    let Some(session) = engine::for_tab(tab) else {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                true,
                "No live session runtime is active yet.",
            ))
        } else {
            Err("No live session runtime is active for MCP control".into())
        };
    };

    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    let session_supports_mcp = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .and_then(|cap| cap.sdk_runtime)
        .is_some_and(|sdk| sdk.live_mcp_controls);
    if !session_supports_mcp {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                false,
                "Live MCP server controls are unsupported by this runtime.",
            ))
        } else {
            Err("Live MCP server controls are unsupported by this runtime".into())
        };
    }

    let process = session
        .process
        .lock()
        .clone()
        .filter(|proc_handle| {
            proc_handle.ended.borrow().is_none() && proc_handle.client.ended().borrow().is_none()
        });
    let Some(process) = process else {
        return if request.action == McpControlAction::Status {
            Ok(McpServersSnapshot::unavailable(
                true,
                "Session runtime is inactive.",
            ))
        } else {
            Err("Session runtime is inactive".into())
        };
    };

    let _permit = session
        .gate
        .try_acquire()
        .map_err(|_| "Runtime operation already in progress")?;

    let context = session.context.lock().clone();
    let account = session.account.lock().clone();
    let binding = match capture_binding(tab, &context, &account, 0) {
        Ok(binding) => binding,
        Err(reason) if request.action == McpControlAction::Status => {
            return Ok(McpServersSnapshot::unavailable(true, reason));
        }
        Err(reason) => return Err(reason),
    };
    if !super::authority::verifies(svc, tab, &session.provider, &binding.binding_nonce) {
        return Err("Session authority could not be verified for MCP control".into());
    }
    let expected_generation = authorize_request(&request, &binding)?;
    let operation = build_operation(&binding, &request, expected_generation);

    let (result, _) = engine::run_submit_with_origin(svc, &session, &process, operation, true).await;
    let result = result.map_err(|error| error.to_string())?;

    if !engine::for_tab(tab).is_some_and(|current| Arc::ptr_eq(&current, &session)) {
        return Err("Session changed while MCP control was in flight".into());
    }
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    let current_process = session.process.lock().clone();
    if !current_process.is_some_and(|current| Arc::ptr_eq(&current, &process)) {
        return Err("Session process restarted while MCP control was in flight".into());
    }
    let after_context = session.context.lock().clone();
    let after_account = session.account.lock().clone();
    let after_binding = capture_binding(tab, &after_context, &after_account, 0)?;
    if !binding_identity_matches(&binding, &after_binding) {
        return Err("Session binding or account changed while MCP control was in flight".into());
    }

    parse_result(result, &request, &binding)
}

#[cfg(test)]
mod tests;

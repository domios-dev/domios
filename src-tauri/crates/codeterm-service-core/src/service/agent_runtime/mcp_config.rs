//! Owner requests about the MCP servers in a harness's own settings, answered by its provider.

use crate::service::ServiceContext;
use serde_json::Value;

const UNSUPPORTED: &str = "This agent cannot manage its MCP settings here.";

/// Blocking: the provider reads files and may run a server once. The working folder and the
/// account's config home always come from the host, never from the caller.
pub fn operate(svc: &ServiceContext, tab: &str, request: Value) -> Result<Value, String> {
    let Value::Object(mut request) = request else {
        return Err("The MCP settings request is malformed.".into());
    };
    let (provider, cwd) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Tab unavailable.")?;
        if target.restorable_launch.execution_mode.is_some() {
            return Err(UNSUPPORTED.into());
        }
        (
            target.agent_type.clone().ok_or(UNSUPPORTED)?,
            target
                .cwd
                .clone()
                .ok_or("This tab has no working folder.")?,
        )
    };
    let adapter = svc
        .agent_registry
        .provider_arc(&provider)
        .ok_or(UNSUPPORTED)?;
    if !adapter
        .agent_runtime()
        .is_some_and(|runtime| runtime.mcp_config)
    {
        return Err(UNSUPPORTED.into());
    }
    // A named account keeps its own settings; never fall back to the default one.
    let config_home = adapter
        .account_capability()
        .map(|_| crate::service::provider_accounts::credential_home(svc, tab))
        .transpose()?;
    request.insert("cwd".into(), Value::String(cwd));
    request.remove("configHome");
    if let Some(home) = config_home {
        request.insert(
            "configHome".into(),
            Value::String(home.to_string_lossy().into_owned()),
        );
    }
    adapter
        .mcp_config(&Value::Object(request))
        .unwrap_or_else(|| Err(UNSUPPORTED.into()))
}

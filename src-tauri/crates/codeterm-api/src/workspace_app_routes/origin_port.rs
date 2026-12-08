use axum::{
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::{json, Value};

use super::root::is_owner_or_local_general_tab;
use super::Refusal;
use crate::{auth::AuthenticatedOrigin, routes::AppState};

pub(crate) const APPS_ORIGIN_PORT_KEY: &str = "apps.origin_port";

fn refuse(status: StatusCode, code: &str, message: impl Into<String>) -> Refusal {
    (
        status,
        Json(json!({ "error": code, "message": message.into() })),
    )
}

/// `null` restores the default (`api.port + 10000`), `0` opts into an ephemeral port per start.
pub(crate) fn parse_origin_port(
    value: Option<&Value>,
    api_port: u16,
) -> Result<Option<u16>, String> {
    let port = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Number(number)) => number.as_u64().and_then(|n| u16::try_from(n).ok()),
        Some(_) => None,
    }
    .ok_or_else(|| format!("{APPS_ORIGIN_PORT_KEY} must be an integer 0-65535 or null"))?;
    if port != 0 && port == api_port {
        return Err(format!(
            "{APPS_ORIGIN_PORT_KEY} cannot be the API port {api_port}"
        ));
    }
    Ok(Some(port))
}

/// Owner (or local General agent) setting; takes effect when the app sites next start.
pub(crate) async fn handle_config_apps_origin_port_patch(
    state: &AppState,
    origin: AuthenticatedOrigin,
    headers: HeaderMap,
    value: Option<&Value>,
) -> Result<Json<Value>, Refusal> {
    let authenticated_headers = crate::auth::ActorHeaders::authenticate(state, headers)
        .map_err(|(status, msg)| refuse(status, "forbidden", msg))?;
    let caller_tab = crate::tab_routes::caller_tab_header(&authenticated_headers);
    if !is_owner_or_local_general_tab(&state.svc, origin, caller_tab.as_deref()) {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Only the owner or local General agent may change the app origin port",
        ));
    }
    let api_port = state.config.lock().api.port;
    let port = parse_origin_port(value, api_port)
        .map_err(|message| refuse(StatusCode::BAD_REQUEST, "invalid_value", message))?;
    let config = state.config.clone();
    tokio::task::spawn_blocking(move || {
        codeterm_service_core::config::update_config_and_apply(&config, |cfg| {
            cfg.apps.origin_port = port;
            Ok(())
        })
    })
    .await
    .map_err(|e| refuse(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?
    .map_err(|e| refuse(StatusCode::INTERNAL_SERVER_ERROR, "save_failed", e))?;
    Ok(Json(json!({
        "ok": true,
        "key": APPS_ORIGIN_PORT_KEY,
        "value": port,
        "applies": "next start of the app sites (restart Domios)",
    })))
}

#[cfg(test)]
mod tests;

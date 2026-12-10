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

/// Lowest port the app sites may be pinned to: below it binding needs privileges on Unix.
pub(crate) const MIN_ORIGIN_PORT: u16 = 1024;

/// `null` restores the default (`api.port + 10000`), `0` opts into an ephemeral port per start.
/// A pinned port is unprivileged and never one of this instance's API ports (configured or live).
pub(crate) fn parse_origin_port(
    value: Option<&Value>,
    api_ports: &[u16],
) -> Result<Option<u16>, String> {
    let port = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Number(number)) => number.as_u64().and_then(|n| u16::try_from(n).ok()),
        Some(_) => None,
    }
    .ok_or_else(|| format!("{APPS_ORIGIN_PORT_KEY} must be 0, {MIN_ORIGIN_PORT}-65535 or null"))?;
    if port != 0 && port < MIN_ORIGIN_PORT {
        return Err(format!(
            "{APPS_ORIGIN_PORT_KEY} must be 0, {MIN_ORIGIN_PORT}-65535 or null"
        ));
    }
    if port != 0 && api_ports.contains(&port) {
        return Err(format!(
            "{APPS_ORIGIN_PORT_KEY} cannot be this instance's API port {port}"
        ));
    }
    Ok(Some(port))
}

/// The reverse bound, for writes that move `api.port`: it may not land on the pinned origin port.
pub(crate) fn check_api_port_against_origin_port(
    api_port: u16,
    origin_port: Option<u16>,
) -> Result<(), String> {
    match origin_port {
        Some(pinned) if pinned != 0 && pinned == api_port => Err(format!(
            "api.port cannot equal {APPS_ORIGIN_PORT_KEY} ({pinned}); change one of them first"
        )),
        _ => Ok(()),
    }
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
    let api_ports = [state.config.lock().api.port, state.api_port];
    let port = parse_origin_port(value, &api_ports)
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
    // Clients hold a copy of the config and send the `apps` section back on every Settings save;
    // without this they would send the old value and be refused.
    let new_cfg = state.config.lock().clone();
    state.svc.ui.emit(
        "config-changed",
        serde_json::to_value(&new_cfg).unwrap_or_default(),
    );
    Ok(Json(json!({
        "ok": true,
        "key": APPS_ORIGIN_PORT_KEY,
        "value": port,
        "applies": "next start of the app sites (restart Domios)",
    })))
}

#[cfg(test)]
mod tests;

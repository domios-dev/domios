use std::time::{Duration, Instant};

use axum::{
    extract::{Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::routes::AppState;
use codeterm_service_core::config::schema::AppConfig;
use codeterm_service_core::startup::{BridgeStartError, TelegramTokenError, TELEGRAM_SECRET_NAME};

#[derive(Deserialize)]
pub struct ServiceQuery {
    #[serde(default = "default_service")]
    pub service: String,
}

fn default_service() -> String {
    "telegram".to_string()
}

fn ensure_telegram(service: &str) -> Result<(), (StatusCode, &'static str)> {
    codeterm_service_core::bridge::manager::ensure_supported_service(service)
        .map_err(|msg| (StatusCode::BAD_REQUEST, msg))
}

pub async fn bridge_state(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<ServiceQuery>,
) -> Result<Json<Value>, (StatusCode, &'static str)> {
    ensure_telegram(&q.service)?;

    let snap = state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .snapshot();
    let data_dir = state.svc.data_dir().to_path_buf();
    let (token_present, host_bot_id) = tokio::task::spawn_blocking(move || {
        match codeterm_service_core::startup::read_telegram_host_token_at(&data_dir) {
            Ok(Some(token)) => {
                let bot_id = codeterm_bridge::bridge::threads::transport::bot_id_from_token(&token);
                (true, (bot_id != 0).then_some(bot_id))
            }
            _ => (false, None),
        }
    })
    .await
    .unwrap_or((false, None));
    let bot_id = state
        .svc
        .ext::<std::sync::Arc<codeterm_bridge::bridge::threads::ThreadService>>()
        .attached_bot_id()
        .or(host_bot_id);

    let (config_enabled, instance_name) = {
        let cfg = state.config.lock();
        (
            cfg.integrations.telegram_enabled,
            cfg.mesh.instance_name.clone(),
        )
    };

    Ok(Json(json!({
        "service": snap.service,
        "active": snap.active,
        "config_enabled": config_enabled,
        "token_present": token_present,
        "bot_id": bot_id,
        "has_secret_in_vault": token_present,
        "secret_name": TELEGRAM_SECRET_NAME,
        "started_at": snap.started_at.map(|t| t.to_rfc3339()),
        "last_poll_ok": snap.last_poll_ok.map(|t| t.to_rfc3339()),
        "last_poll_error": snap.last_poll_error,
        "error_count": snap.error_count,
        "instance_name": instance_name,
    })))
}

#[derive(Deserialize)]
pub struct StopBody {
    #[serde(default = "default_service")]
    pub service: String,
    #[serde(default = "default_stop_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_stop_timeout_ms() -> u64 {
    30_000
}

pub async fn bridge_stop(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<StopBody>,
) -> Result<Json<Value>, (StatusCode, &'static str)> {
    ensure_telegram(&body.service)?;

    let _op = state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .op_guard()
        .await;
    state
        .svc
        .ext::<std::sync::Arc<codeterm_bridge::bridge::threads::ThreadService>>()
        .detach();

    let was_active = state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .is_active();
    if !was_active {
        persist_telegram_enabled(&state, false).await;
        return Ok(Json(json!({
            "ok": true,
            "released_in_ms": 0,
            "was_active": false,
        })));
    }

    let elapsed = state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .stop(Duration::from_millis(body.timeout_ms))
        .await
        .map_err(|_| (StatusCode::REQUEST_TIMEOUT, "bridge stop timed out"))?;

    persist_telegram_enabled(&state, false).await;

    codeterm_service_core::startup::unmark_tab_connected_service(&state.svc, &body.service);

    Ok(Json(json!({
        "ok": true,
        "released_in_ms": elapsed.as_millis() as u64,
        "was_active": true,
    })))
}

#[derive(Deserialize)]
pub struct StartBody {
    #[serde(default = "default_service")]
    pub service: String,
    #[serde(default = "default_wait_for_lock_ms")]
    pub wait_for_lock_ms: u64,
}

fn default_wait_for_lock_ms() -> u64 {
    10_000
}

fn bridge_start_error_response(error: BridgeStartError) -> (StatusCode, String) {
    let status = match &error {
        BridgeStartError::Token(TelegramTokenError::Missing) => StatusCode::PRECONDITION_FAILED,
        BridgeStartError::Token(TelegramTokenError::Store(_)) => StatusCode::SERVICE_UNAVAILABLE,
        BridgeStartError::Failed(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, error.to_string())
}

pub async fn bridge_start(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<StartBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    ensure_telegram(&body.service).map_err(|(s, m)| (s, m.to_string()))?;

    let _op = state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .op_guard()
        .await;

    let started = Instant::now();
    if let Err(error) = codeterm_service_core::startup::start_telegram_bridge(&state.svc).await {
        return Err(bridge_start_error_response(error));
    }

    persist_telegram_enabled(&state, true).await;

    let claim_anchor = state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .snapshot()
        .started_at;
    let deadline = started + Duration::from_millis(body.wait_for_lock_ms.max(250));
    let poll = Duration::from_millis(250);
    let mut claimed = false;
    let mut last_error: Option<String> = None;

    loop {
        let snap = state
            .svc
            .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
            .snapshot();
        if let (Some(ok), Some(anchor)) = (snap.last_poll_ok, claim_anchor) {
            if ok >= anchor {
                claimed = true;
                break;
            }
        }
        if let Some(err) = snap.last_poll_error.clone() {
            last_error = Some(err.clone());
            if err.contains("409") {
                return Err((
                    StatusCode::CONFLICT,
                    format!("conflict claiming Telegram lock: {}", err),
                ));
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(poll).await;
    }

    let started_in_ms = started.elapsed().as_millis() as u64;
    if claimed {
        Ok(Json(json!({
            "ok": true,
            "started_in_ms": started_in_ms,
            "claimed_lock": true,
        })))
    } else {
        Ok(Json(json!({
            "ok": false,
            "started_in_ms": started_in_ms,
            "claimed_lock": false,
            "error": last_error.unwrap_or_else(|| "no successful poll within wait window".to_string()),
        })))
    }
}

async fn persist_telegram_enabled(state: &AppState, enabled: bool) {
    let config = state.config.clone();
    let snapshot = match tokio::task::spawn_blocking(move || {
        set_telegram_enabled(
            &config,
            enabled,
            codeterm_service_core::config::save_config_and_apply,
        )
    })
    .await
    {
        Ok(snapshot) => snapshot,
        Err(error) => {
            log::error!("[bridge] config writer task failed: {error}");
            return;
        }
    };
    state.svc.ui.emit(
        "config-changed",
        serde_json::to_value(&snapshot).unwrap_or(serde_json::Value::Null),
    );
}

/// Returns the daemon's config after the flag change; it must reach every client,
/// or the next UI save writes its stale copy back over it.
fn set_telegram_enabled(
    config: &Mutex<AppConfig>,
    enabled: bool,
    save: impl FnOnce(&Mutex<AppConfig>, AppConfig) -> Result<AppConfig, String>,
) -> AppConfig {
    let mut cfg = config.lock().clone();
    cfg.integrations.telegram_enabled = enabled;
    match save(config, cfg) {
        Ok(applied) => applied,
        Err(e) => {
            log::warn!(
                "[bridge] failed to persist telegram_enabled={}: {}",
                enabled,
                e
            );
            let mut current = config.lock();
            current.integrations.telegram_enabled = enabled;
            current.clone()
        }
    }
}

#[derive(Deserialize)]
pub struct AnnounceBody {
    #[serde(default = "default_service")]
    pub service: String,
    pub chat_id: Option<i64>,
    pub text: String,
}

fn first_allowed_bridge_user(svc: &codeterm_service_core::service::ServiceContext) -> Option<i64> {
    svc.configuration()
        .integrations
        .telegram_allowed_users
        .iter()
        .find_map(|id| id.trim().parse::<i64>().ok())
}

pub async fn bridge_announce(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<AnnounceBody>,
) -> Result<Json<Value>, (StatusCode, &'static str)> {
    ensure_telegram(&body.service)?;

    let chat_id = body
        .chat_id
        .or_else(|| first_allowed_bridge_user(&state.svc))
        .ok_or((
            StatusCode::BAD_REQUEST,
            "No chat_id given and no allow-listed bridge users to default to",
        ))?;

    if !state
        .svc
        .ext::<std::sync::Arc<codeterm_service_core::bridge::supervisor::BridgeSupervisor>>()
        .is_active()
    {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "Bridge not active"));
    }

    let tx_guard = state.svc.bridge_outbound.lock();
    let tx = tx_guard
        .as_ref()
        .ok_or((StatusCode::SERVICE_UNAVAILABLE, "Bridge not active"))?;
    tx.send(codeterm_service_core::bridge::manager::OutboundMessage {
        user_id: Some(chat_id),
        content: codeterm_service_core::bridge::traits::OutboundContent::Text { text: body.text },
        append: false,
        buttons: None,
        edit: None,
        completion: None,
        receipt: None,
        route: codeterm_service_core::bridge::manager::OutboundRoute::Chat,
    })
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Send failed"))?;

    Ok(Json(json!({"ok": true})))
}

#[cfg(test)]
mod tests;

//! Telegram bridge boot/restart entry. Re-exported at the crate root.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;

use crate::bridge;
use crate::bridge_host::{attachment_store_for, ServiceBridgeTabPort};
use crate::service::{self, MuxEmitCause, ServiceState};

mod token;
pub use token::{
    delete_telegram_host_token_at, get_telegram_host_secret_ref_at,
    get_telegram_host_secret_value_at, has_telegram_host_token, has_telegram_host_token_at,
    is_telegram_host_secret_slot, legacy_telegram_token_path, read_telegram_host_token_at,
    resolve_or_migrate_telegram_token_at, resolve_telegram_token, save_telegram_host_token_at,
    ResolvedTelegramToken, TelegramTokenError, TelegramTokenSource, TELEGRAM_HOST_SECRET_ACCOUNT,
    TELEGRAM_HOST_SECRET_ITEM_ID, TELEGRAM_HOST_SECRET_SERVICE, TELEGRAM_MISSING_TOKEN_ERROR,
    TELEGRAM_SECRET_NAME,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeStartError {
    Token(TelegramTokenError),
    Failed(String),
}

impl fmt::Display for BridgeStartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Token(error) => fmt::Display::fmt(error, f),
            Self::Failed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for BridgeStartError {}

/// Start (or hot-restart) the Telegram bridge. Async because we may need to
/// stop a previously running supervisor before claiming the getUpdates lock.
/// Caller MUST hold `bridge_supervisor.op_guard()` to serialize against
/// concurrent /api/bridge/{start,stop} — this fn does not lock.
pub async fn start_telegram_bridge(svc: &ServiceState) -> Result<(), BridgeStartError> {
    start_telegram_bridge_with_base(svc, None).await
}

async fn start_telegram_bridge_with_base(
    svc: &ServiceState,
    api_base: Option<String>,
) -> Result<(), BridgeStartError> {
    let token = resolve_telegram_token(svc)
        .await
        .map_err(BridgeStartError::Token)?;

    if svc
        .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .is_active()
    {
        log::info!("[bridge] hot-restart: stopping previous supervisor");
        svc.ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
            .stop(Duration::from_secs(30))
            .await
            .map_err(|e| BridgeStartError::Failed(format!("previous bridge stop failed: {e}")))?;
    }

    let (tx, rx) = bridge::manager::outbound_channel();
    *svc.bridge_outbound.lock() = Some(tx);
    *svc.ext::<crate::service::BridgeOutboundRx>().0.lock() = None;

    let mux = svc.mux.clone();
    tokio::task::spawn_blocking(move || {
        let mut mux = mux.write();
        if let Some(pid) = mux.resolve_tab_id(service::general_agent::GENERAL_ALIAS) {
            if let Some(tab) = mux.get_tab_mut(&pid) {
                if !tab.connected_services.contains(&"telegram".to_string()) {
                    tab.connected_services.push("telegram".to_string());
                }
            }
        }
    })
    .await
    .map_err(|error| {
        BridgeStartError::Failed(format!("bridge connection state task failed: {error}"))
    })?;

    let topic_transport = match &api_base {
        Some(base) => codeterm_bridge::bridge::threads::TelegramTopicTransport::with_base(
            token.clone(),
            base.clone(),
        ),
        None => codeterm_bridge::bridge::threads::TelegramTopicTransport::new(token.clone()),
    };
    svc.ext::<Arc<codeterm_bridge::bridge::threads::ThreadService>>()
        .attach(
            Arc::new(topic_transport),
            codeterm_bridge::bridge::threads::transport::bot_id_from_token(&token),
        );

    let attachments = attachment_store_for((**svc).clone());
    let telegram = match &api_base {
        Some(base) => {
            bridge::telegram::TelegramService::with_base(token.clone(), base.clone(), attachments)
        }
        None => bridge::telegram::TelegramService::new(
            token.clone(),
            svc.configuration()
                .integrations
                .telegram_allowed_users
                .clone(),
            attachments,
        ),
    };
    let tab: Arc<dyn codeterm_bridge::ports::BridgeTabPort> =
        Arc::new(ServiceBridgeTabPort((**svc).clone()));
    let manager = match api_base {
        Some(base) => bridge::BridgeManager::new(tab, token).with_api_base(base),
        None => bridge::BridgeManager::new(tab, token),
    };
    let cancel = svc
        .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .cancel_token();
    let status = svc
        .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .as_status_sink();

    let handle = tokio::spawn(async move {
        log::info!("[bridge] manager spawned");
        manager
            .start(vec![Box::new(telegram)], rx, cancel, status)
            .await;
        log::info!("[bridge] manager exited");
    });

    svc.ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .set_task(handle, Utc::now());
    svc.close_ended_questions();
    log::info!("[bridge] Telegram bridge started");
    Ok(())
}

/// Serialized start/restart entry shared by CLI `bridge restart`, boot spawn,
/// and config reload.
pub async fn restart_telegram_bridge(svc: &ServiceState) -> Result<(), BridgeStartError> {
    let _op = svc
        .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .op_guard()
        .await;
    start_telegram_bridge(svc).await
}

/// Serialized stop entry shared by config disable and shutdown paths.
pub async fn stop_telegram_bridge(svc: &ServiceState) -> Result<Duration, String> {
    let _op = svc
        .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .op_guard()
        .await;
    svc.ext::<Arc<codeterm_bridge::bridge::threads::ThreadService>>()
        .detach();
    let supervisor = svc.ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>();
    if !supervisor.is_active() {
        return Ok(Duration::ZERO);
    }
    let elapsed = supervisor.stop(Duration::from_secs(30)).await?;
    unmark_tab_connected_service(svc, "telegram");
    Ok(elapsed)
}

/// Drop the service tag from the General Agent tab's connected_services so
/// the frontend stops showing the integration logo. Safe to call when the
/// tab / service tag is missing — silent no-op.
pub fn unmark_tab_connected_service(svc: &ServiceState, service: &str) {
    let removed = {
        let mut mux = svc.mux.write();
        let Some(pid) = mux.resolve_tab_id(service::general_agent::GENERAL_ALIAS) else {
            return;
        };
        let Some(tab) = mux.get_tab_mut(&pid) else {
            return;
        };
        let before = tab.connected_services.len();
        tab.connected_services.retain(|s| s != service);
        before != tab.connected_services.len()
    };
    if removed {
        svc.emit_state_changed(MuxEmitCause::Startup);
    }
}

/// Synchronous wrapper used at boot and config reload — schedules the async
/// start on the host runtime and logs failures. Callers must NOT block.
pub fn spawn_telegram_bridge(svc: ServiceState) {
    crate::async_runtime::spawn(async move {
        if let Err(e) = restart_telegram_bridge(&svc).await {
            log::warn!("[bridge] start failed: {e}");
        }
    });
}

/// Synchronous wrapper used when config disables the bridge — schedules the
/// async stop on the host runtime and logs failures.
pub fn spawn_stop_telegram_bridge(svc: ServiceState) {
    crate::async_runtime::spawn(async move {
        if let Err(e) = stop_telegram_bridge(&svc).await {
            log::warn!("[bridge] stop failed: {e}");
        }
    });
}

/// Run the one-time Telegram bot token migration in the background at boot
/// when the bridge itself is not auto-starting.
pub fn spawn_telegram_token_migration(svc: ServiceState) {
    crate::async_runtime::spawn(async move {
        if let Err(TelegramTokenError::Store(reason)) = resolve_telegram_token(&svc).await {
            log::warn!("[bridge] Telegram token migration check failed: {reason}");
        }
    });
}

/// After the configured secret backend finishes async startup/auto-unlock,
/// migrate `telegram_bot_token` once if the host-local slot is still empty,
/// and start the bridge if it is enabled and not yet active.
pub async fn migrate_telegram_token_after_backend_init(svc: &ServiceState) {
    let data_dir = svc.data_dir().to_path_buf();
    let already_present =
        tokio::task::spawn_blocking(move || has_telegram_host_token_at(&data_dir))
            .await
            .unwrap_or(false);
    if already_present {
        return;
    }
    if resolve_telegram_token(svc).await.is_ok()
        && svc.configuration().integrations.telegram_enabled
        && !svc
            .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
            .is_active()
    {
        spawn_telegram_bridge(svc.clone());
    }
}

#[cfg(test)]
mod tests;

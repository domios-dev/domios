//! Telegram bridge boot/restart entry. Re-exported at the crate root.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;

use crate::bridge;
use crate::bridge_host::{attachment_store, ServiceBridgeTabPort};
use crate::secrets::{SecretError, SecretStore, SecretStoreState};
use crate::service::{self, MuxEmitCause, ServiceState};

pub const TELEGRAM_SECRET_NAME: &str = "telegram_bot_token";

pub const TELEGRAM_MISSING_TOKEN_ERROR: &str =
    "No Telegram bot token. Add it with `domios secret request --target vault:telegram_bot_token --kind token`.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelegramTokenError {
    Missing,
    Store(String),
}

impl fmt::Display for TelegramTokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => f.write_str(TELEGRAM_MISSING_TOKEN_ERROR),
            Self::Store(reason) => write!(f, "Cannot read Telegram bot token: {reason}"),
        }
    }
}

impl std::error::Error for TelegramTokenError {}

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

/// Single token resolver for the Telegram bridge: reads `telegram_bot_token`
/// from the active secret store. Never reads a plaintext token file on disk.
pub async fn resolve_telegram_token_from_store(
    store: &dyn SecretStore,
) -> Result<String, TelegramTokenError> {
    match store.get(TELEGRAM_SECRET_NAME).await {
        Ok(secret) => {
            let token = secret.value.expose_secret().trim().to_string();
            if token.is_empty() {
                Err(TelegramTokenError::Missing)
            } else {
                Ok(token)
            }
        }
        Err(SecretError::NotFound) => Err(TelegramTokenError::Missing),
        Err(error) => Err(TelegramTokenError::Store(error.to_string())),
    }
}

pub async fn resolve_telegram_token(
    secrets: &SecretStoreState,
) -> Result<String, TelegramTokenError> {
    let store = secrets.read().await.clone();
    resolve_telegram_token_from_store(store.as_ref()).await
}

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
    let token = resolve_telegram_token(&svc.secrets)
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

    svc.ext::<Arc<codeterm_bridge::bridge::threads::ThreadService>>()
        .attach(
            Arc::new(codeterm_bridge::bridge::threads::TelegramTopicTransport::new(token.clone())),
            codeterm_bridge::bridge::threads::transport::bot_id_from_token(&token),
        );

    let attachments = attachment_store();
    let telegram = match api_base {
        Some(base) => {
            bridge::telegram::TelegramService::with_base(token.clone(), base, attachments)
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
    let manager = bridge::BridgeManager::new(tab, token);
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

#[cfg(test)]
mod tests;

//! Event-driven and owner-triggered in-place browser-action refresh and stale invalidation
//! for pending `ProviderLogin` secure input requests.
//!
//! - Never recreates a request.
//! - Never polls on a timer.
//! - Never discloses URLs, tokens, or secrets on invalidation signals or to agent callers.
//! - Always clears `browser_action` when cancelled, expired, finished, mismatched, or when
//!   a remote peer loses active `Full` access.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::secure_input::{self, SecureInputConsumer, SecureInputRequestView, SecureInputStatus},
};

use crate::{
    auth::{authenticated_request, CallerIdentity},
    routes::AppState,
};

/// Router-owned lifetime guard for the provider-login change invalidation hook.
/// `ServiceContext` holds only a `Weak` handle; dropping the router drops this guard,
/// closes the coalescing channel, and terminates the worker without retaining `AppState`.
#[derive(Clone)]
pub(crate) struct ProviderLoginChangeGuard {
    _hook: Arc<dyn Fn() + Send + Sync>,
}

pub(crate) fn install_provider_login_change_hook(state: &AppState) -> ProviderLoginChangeGuard {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<()>(1);
    let hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = tx.try_send(());
    });
    codeterm_service_core::service::agent_runtime::login::register_provider_login_change_hook(
        &state.svc,
        Arc::downgrade(&hook),
    );
    let worker_state = state.clone();
    codeterm_service_core::async_runtime::spawn(async move {
        while rx.recv().await.is_some() {
            crate::mesh_routes::relay::broadcast_provider_login_changed(&worker_state).await;
        }
    });
    ProviderLoginChangeGuard { _hook: hook }
}

/// Reconciles stale browser actions on pending `ProviderLogin` requests before serving owner
/// reads: clears actions whose remote peer lost Full/live access or whose local CLI sign-in
/// is no longer active so cancelled/expired/changed targets cannot display a stale link.
pub(super) fn reconcile_stale_browser_actions(state: &AppState, now: u64) {
    let pending = state
        .svc
        .secure_input()
        .pending_provider_login_requests(None, None, now);
    if pending.is_empty() {
        return;
    }
    let mesh = state.mesh.lock();
    let mut to_clear: Vec<String> = Vec::new();
    for req in &pending {
        if req.browser_action.is_none() {
            continue;
        }
        if req.is_remote {
            let authorized = mesh
                .paired_peers
                .get(&req.target_installation_id)
                .is_some_and(|peer| {
                    peer.access_level == AccessLevel::Full
                        && mesh.traffic_open(&peer.instance_id)
                        && mesh.effective_peer_online(peer)
                });
            if !authorized {
                to_clear.push(req.request_id.clone());
            }
        } else if let SecureInputConsumer::ProviderLogin {
            tab_id,
            provider_id,
            account,
            login_id,
            nonce,
            epoch,
            ..
        } = &req.consumer
        {
            // Only clear local actions tied to a live CLI login binding when that binding is gone.
            if login_id.is_some()
                && codeterm_service_core::service::agent_runtime::login::pending_cli_browser_action(
                    &state.svc,
                    tab_id,
                    provider_id.as_deref(),
                    account.as_deref(),
                    login_id.as_deref(),
                    nonce.as_deref(),
                    *epoch,
                )
                .is_none()
            {
                to_clear.push(req.request_id.clone());
            }
        }
    }
    drop(mesh);
    let mut any_changed = false;
    for request_id in to_clear {
        if state
            .svc
            .secure_input()
            .update_browser_action(&request_id, None, now)
            .is_some_and(|(_, changed)| changed)
        {
            any_changed = true;
        }
    }
    if any_changed {
        secure_input::emit_requests_changed(&state.svc);
    }
}

pub(super) async fn refresh_request_browser_action(
    state: &AppState,
    request_id: &str,
) -> Result<SecureInputRequestView, (StatusCode, String)> {
    let now = secure_input::now_ms();
    let current = state
        .svc
        .secure_input()
        .get(request_id, now)
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                format!("Secure input request '{request_id}' not found"),
            )
        })?;
    if current.status != SecureInputStatus::Pending {
        let cleared = state
            .svc
            .secure_input()
            .update_browser_action(request_id, None, now)
            .map(|(view, _)| view)
            .unwrap_or(current);
        return Ok(cleared);
    }
    let resolved = super::resolve_browser_action(
        state,
        false,
        &current.target_installation_id,
        current.is_remote,
        &current.consumer,
        None,
        super::BrowserActionMeta::default(),
    )
    .await;
    let next_action = match resolved {
        Ok(action) => action,
        Err((status, reason)) => {
            log::debug!(
                "[secure_input] clearing stale browser action on refresh failure: request={} status={} reason={}",
                request_id,
                status,
                reason
            );
            None
        }
    };
    let (updated, changed) = state
        .svc
        .secure_input()
        .update_browser_action(request_id, next_action, secure_input::now_ms())
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                format!("Secure input request '{request_id}' not found"),
            )
        })?;
    if changed {
        secure_input::emit_requests_changed(&state.svc);
    }
    Ok(updated)
}

/// Strictly local-owner route to refresh one pending `ProviderLogin` request's verified
/// browser sign-in action in place (without recreating the request or polling).
pub(super) async fn refresh_browser_action_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    super::require_local_owner(&state, &headers)?;
    let updated = refresh_request_browser_action(&state, &id).await?;
    Ok(super::no_store_json(updated))
}

/// Authenticated paired Full-access peer invalidation route (`POST /api/secure-input/provider-login/notify-changed`).
/// Carries zero URLs or secrets: triggers trusted Owner-origin retrieval for all pending remote
/// `ProviderLogin` requests scoped to the authenticated sender peer, updating or clearing each in place.
pub(super) async fn notify_provider_login_changed_route(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(HeaderMap, Json<serde_json::Value>), (StatusCode, String)> {
    let peer_id = match authenticated_request(&state, &headers)? {
        (
            CallerIdentity::Peer {
                instance_id,
                access_level: AccessLevel::Full,
                ..
            },
            origin,
        ) if origin.owner_trusted() => instance_id,
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                "Provider login change invalidation requires an authenticated Full-access peer with trusted origin"
                    .to_owned(),
            ));
        }
    };
    let now = secure_input::now_ms();
    let pending =
        state
            .svc
            .secure_input()
            .pending_provider_login_requests(Some(&peer_id), None, now);
    let mut refreshed = 0usize;
    for req in pending {
        if refresh_request_browser_action(&state, &req.request_id)
            .await
            .is_ok()
        {
            refreshed += 1;
        }
    }
    Ok(super::no_store_json(serde_json::json!({
        "ok": true,
        "refreshed": refreshed,
    })))
}

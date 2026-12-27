//! Hot-reload: refresh / announce / set-addr.

use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};

use crate::routes::AppState;

/// Re-detect this instance's local addresses (Tailscale + LAN), then push
/// the new address list to all paired peers via /api/mesh/announce.
///
/// Requires owner-trusted origin, including on Full-peer relays.
pub async fn mesh_refresh(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    super::require_administrator(&state, &headers)?;

    let changed = codeterm_service_core::mesh::refresh_local_addresses(&state.mesh).await;
    let report = if changed {
        codeterm_service_core::mesh::broadcast_address_change(&state.mesh).await
    } else {
        codeterm_service_core::mesh::AnnounceReport::default()
    };

    if changed {
        state
            .svc
            .ui
            .emit("mesh-state-changed", serde_json::Value::Null);
    }
    let mesh = state.mesh.lock();
    Ok(Json(serde_json::json!({
        "ok": true,
        "tailscale_ip": mesh.tailscale_ip,
        "local_ip": mesh.local_ip,
        "transport": mesh.network_transport,
        "web_ui": mesh.local_web_ui,
        "announce": report,
    })))
}

#[derive(serde::Deserialize)]
pub struct AnnounceQuery {
    /// Optional target peer (instance_id or instance_name). Omit to send to all.
    pub to: Option<String>,
}

/// Push our current addresses to peers without re-detecting locally.
pub async fn mesh_announce_all(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    axum::extract::Query(q): axum::extract::Query<AnnounceQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    super::require_administrator(&state, &headers)?;
    if let Some(report) = super::relay::cloud_outbox_announce(&state, q.to.as_deref()).await {
        return Ok(Json(serde_json::json!({ "ok": true, "report": report })));
    }
    let report =
        codeterm_service_core::mesh::broadcast_announce(&state.mesh, q.to.as_deref()).await;
    Ok(Json(serde_json::json!({ "ok": true, "report": report })))
}

/// Inbound: a paired peer is telling us its addresses changed.
/// Auth is the same Ed25519 token mesh sync/relay uses; sender_id from
/// the token MUST match `body.instance_id`.
pub async fn mesh_announce_inbound(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(ann): Json<codeterm_service_core::mesh::types::PeerAnnounce>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_owned();
    super::require_current_peer_version(&headers)?;
    if !codeterm_service_core::mesh::types::is_supported_relay_protocol(ann.relay_protocol_version)
    {
        return Err((
            StatusCode::UPGRADE_REQUIRED,
            codeterm_service_core::mesh::version::peer_upgrade_message(),
        ));
    }
    let membership = headers
        .get(codeterm_service_core::mesh::account_mesh::protocol::MEMBERSHIP_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let mesh_state = state.mesh.clone();
    let (change, membership_changed) = tokio::task::spawn_blocking(move || {
        let identity_keys = mesh_state.lock().paired_identity_keys();
        let sender_id =
            codeterm_service_core::mesh::crown::verify_signed_request(&token, &identity_keys)
                .map_err(|e| (StatusCode::UNAUTHORIZED, format!("Unauthorized: {}", e)))?;
        if sender_id != ann.instance_id {
            return Err((StatusCode::FORBIDDEN, "Announce sender mismatch".into()));
        }
        let mut mesh = mesh_state.lock();
        if mesh.account_peer_revoked(&sender_id) {
            return Err((StatusCode::FORBIDDEN, "Peer is removed".into()));
        }
        mesh.check_and_record_nonce(&token)
            .map_err(|error| (StatusCode::UNAUTHORIZED, error))?;
        let membership_changed = membership
            .as_deref()
            .is_some_and(|membership| mesh.refresh_peer_membership(&sender_id, membership));
        if !mesh.traffic_open(&sender_id) {
            let reason = format!("{:?}", mesh.traffic_decision(&sender_id));
            return Err((StatusCode::FORBIDDEN, reason));
        }
        let change = mesh
            .apply_announce(&sender_id, &ann)
            .map_err(|e| (StatusCode::FORBIDDEN, e))?;
        Ok((change, membership_changed))
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))??;
    if change.changed() || membership_changed {
        if change.identity_changed {
            state
                .svc
                .ui
                .emit("mesh-identity-changed", serde_json::Value::Null);
        }
        if membership_changed
            || change.metadata_changed
            || change.addresses_changed
            || change.online_changed
            || change.web_ui_changed
        {
            state
                .svc
                .ui
                .emit("mesh-state-changed", serde_json::Value::Null);
        }
        Ok(Json(serde_json::json!({ "ok": true, "changed": true })))
    } else {
        Ok(Json(serde_json::json!({ "ok": true, "changed": false })))
    }
}

#[derive(serde::Deserialize)]
pub struct SetAddrBody {
    pub ip: String,
    #[serde(default)]
    pub port: Option<u16>,
}

/// Manual override: forcibly replace our cached addresses for one paired peer.
/// Local-only — no relay path. Use when auto-detection is wrong.
pub async fn mesh_set_peer_addr(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(peer_id): Path<String>,
    Json(body): Json<SetAddrBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    super::require_administrator(&state, &headers).map_err(|(s, e)| (s, e.to_string()))?;
    if body.ip.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, "ip is required".to_string()));
    }

    let resolved_id = {
        let mesh = state.mesh.lock();
        mesh.resolve_peer_including_offline(&peer_id)
            .map(|p| p.instance_id.clone())
            .map_err(|_| {
                (
                    StatusCode::NOT_FOUND,
                    format!("Peer {} not paired", peer_id),
                )
            })?
    };

    let mut mesh = state.mesh.lock();
    let prev = mesh
        .set_peer_addr_override(&resolved_id, &body.ip, body.port)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    log::info!(
        "[mesh/set-addr] peer={} address override changed; previous count={}",
        resolved_id,
        prev.len()
    );
    drop(mesh);
    state
        .svc
        .ui
        .emit("mesh-state-changed", serde_json::Value::Null);
    Ok(Json(serde_json::json!({ "ok": true, "previous": prev })))
}

#[cfg(test)]
mod tests;

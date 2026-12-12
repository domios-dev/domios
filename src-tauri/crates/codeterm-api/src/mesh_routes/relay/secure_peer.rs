//! Authenticated Full-access peer transport helpers for secure-input delivery,
//! remote browser-action retrieval, and O3a assisted provider login.

use axum::http::StatusCode;
use codeterm_service_core::mesh::{
    crown::{AuthenticatedAgent, AuthenticatedOrigin},
    types::{AccessLevel, RelayCommand, RelayResponse},
};

use super::{
    cloud_producer::{
        resolve_outbound_transport, HttpRelay, OutboundRelayTransport, ReadyOutboundTransport,
        CLOUD_OUTBOUND_OPERATION_UNSUPPORTED,
    },
    peer_resolution::{
        resolve_exact_relay_target_route, resolve_relay_target_route, RelayTargetRoute,
    },
    relay_failure,
};
use crate::routes::AppState;

/// Sends an owner-submitted secure input delivery directly over enrolled Noise
/// (`CloudIngress`) or signed Ed25519 HTTP — never via the cloud outbox.
/// Enforces `(Local, Owner)` authority and zeroizes the payload JSON body immediately after send.
pub(crate) async fn send_owner_secure_delivery(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    target_peer_id: &str,
    request_id: &str,
    body: &mut serde_json::Value,
) -> Result<RelayResponse, RelayResponse> {
    if !matches!(
        crate::auth::authenticated_request(state, headers),
        Ok((
            crate::auth::CallerIdentity::Local,
            AuthenticatedOrigin::Owner
        ))
    ) {
        codeterm_service_core::service::secure_input::zeroize_secure_input_json_value(body);
        return Err(relay_failure(
            StatusCode::FORBIDDEN.as_u16(),
            codeterm_mesh::contract::delivery::PEER_RELAY_NOT_AUTHORIZED,
            Some(false),
            "Only the local human owner may send a secure input delivery".to_owned(),
        ));
    }
    let (request_origin, transport, peer_id, peer_name, _peer_version) =
        match resolve_outbound_transport(
            state,
            headers,
            &(Some(target_peer_id.to_owned()), None),
            false,
        ) {
            Ok(resolved) => resolved,
            Err((status, message)) => {
                codeterm_service_core::service::secure_input::zeroize_secure_input_json_value(body);
                return Err(relay_failure(
                    status.as_u16(),
                    codeterm_mesh::contract::delivery::MESH_TRANSPORT_NOTHING_SENT,
                    Some(false),
                    message,
                ));
            }
        };
    if request_origin != AuthenticatedOrigin::Owner {
        codeterm_service_core::service::secure_input::zeroize_secure_input_json_value(body);
        return Err(relay_failure(
            StatusCode::FORBIDDEN.as_u16(),
            codeterm_mesh::contract::delivery::PEER_RELAY_NOT_AUTHORIZED,
            Some(false),
            "Outbound secure input delivery requires Owner origin".to_owned(),
        ));
    }
    let ready = match ReadyOutboundTransport::prepare(state, &peer_id, &peer_name, transport) {
        Ok(ready) => ready,
        Err((status, message)) => {
            codeterm_service_core::service::secure_input::zeroize_secure_input_json_value(body);
            return Err(relay_failure(
                status.as_u16(),
                codeterm_mesh::contract::delivery::MESH_TRANSPORT_NOTHING_SENT,
                Some(false),
                message,
            ));
        }
    };
    let mut cmd = RelayCommand {
        method: "POST".to_owned(),
        path: "/api/secure-input/deliver".to_owned(),
        body: std::mem::take(body),
        delivery_id: Some(request_id.to_owned()),
    };
    let outcome = ready.send_relay(state, &cmd).await;
    cmd.zeroize_sensitive_body();
    outcome
}

/// Sends an authenticated POST/GET to a Full-access paired peer with active traffic.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_full_peer_request(
    state: &AppState,
    target_installation_id: &str,
    method: &str,
    path: &str,
    body: serde_json::Value,
    origin: AuthenticatedOrigin,
    agent: Option<AuthenticatedAgent>,
    error_fallback: &str,
) -> Result<RelayResponse, (StatusCode, String)> {
    let cloud_machines = state.svc.cloud_machines();
    let (route, peer_id, peer_name) = {
        let mesh = state.mesh.lock();
        let authorized = mesh
            .paired_peers
            .get(target_installation_id)
            .is_some_and(|peer| {
                peer.access_level == AccessLevel::Full && mesh.traffic_open(&peer.instance_id)
            });
        if !authorized {
            return Err((
                StatusCode::FORBIDDEN,
                "Target machine does not have active Full access".to_owned(),
            ));
        }
        let (route, peer_id, peer_name, _) =
            resolve_exact_relay_target_route(&mesh, &cloud_machines, false, target_installation_id)?;
        (route, peer_id, peer_name)
    };
    let transport = match route {
        RelayTargetRoute::Http {
            primary,
            alternatives,
        } => OutboundRelayTransport::Http(HttpRelay {
            primary,
            alternatives,
            origin,
            agent,
        }),
        RelayTargetRoute::CloudIngress {
            installation_id,
            endpoint,
        } => OutboundRelayTransport::CloudIngress {
            installation_id,
            endpoint,
            origin,
            agent,
        },
        RelayTargetRoute::CloudOutbox { .. } => {
            return Err((
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "code": CLOUD_OUTBOUND_OPERATION_UNSUPPORTED,
                    "message": "Direct secure peer requests require signed HTTP or enrolled CloudIngress and cannot use the cloud outbox",
                    "bytes_written": false,
                })
                .to_string(),
            ));
        }
    };
    let ready = ReadyOutboundTransport::prepare(state, &peer_id, &peer_name, transport)?;
    let cmd = RelayCommand {
        method: method.to_owned(),
        path: path.to_owned(),
        body,
        delivery_id: None,
    };
    ready.send_relay(state, &cmd).await.map_err(|resp| {
        let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY);
        let message = resp
            .error
            .unwrap_or_else(|| error_fallback.to_owned());
        (status, message)
    })
}

pub(crate) async fn send_owner_peer_post(
    state: &AppState,
    target_installation_id: &str,
    path: &str,
    body: serde_json::Value,
    error_fallback: &str,
) -> Result<RelayResponse, (StatusCode, String)> {
    send_full_peer_request(
        state,
        target_installation_id,
        "POST",
        path,
        body,
        AuthenticatedOrigin::Owner,
        None,
        error_fallback,
    )
    .await
}

/// Retrieves an owner-only pending provider sign-in browser action directly from an
/// authorized Full-access paired peer using the local owner daemon's signed Owner origin.
/// Re-verifies Full access and live traffic before dialing; never uses agent authority.
pub(crate) async fn fetch_owner_remote_browser_action(
    state: &AppState,
    target_installation_id: &str,
    scope_body: serde_json::Value,
) -> Result<RelayResponse, (StatusCode, String)> {
    send_owner_peer_post(
        state,
        target_installation_id,
        "/api/secure-input/provider-login/browser-action",
        scope_body,
        "Remote peer did not return a verified sign-in action",
    )
    .await
}

/// Resolves a paired peer for secure input requests using the shared relay/cloud-machine
/// resolution fallback while strictly requiring `AccessLevel::Full` and active traffic.
pub(crate) fn resolve_secure_input_peer(
    state: &AppState,
    selector: &str,
) -> Result<(String, String), (StatusCode, String)> {
    let cloud_machines = state.svc.cloud_machines();
    let mesh = state.mesh.lock();
    let (_, peer_id, peer_name, _) =
        resolve_relay_target_route(&mesh, &cloud_machines, false, selector).map_err(
            |(status, message)| {
                if status == StatusCode::CONFLICT {
                    (status, message)
                } else {
                    (
                        StatusCode::FORBIDDEN,
                        format!(
                            "Target machine '{selector}' is not an authorized online peer: {message}"
                        ),
                    )
                }
            },
        )?;
    let Some(peer) = mesh.paired_peers.get(&peer_id) else {
        return Err((
            StatusCode::FORBIDDEN,
            format!("Target machine '{selector}' is no longer paired"),
        ));
    };
    if peer.access_level != AccessLevel::Full {
        return Err((
            StatusCode::FORBIDDEN,
            format!(
                "Target machine '{}' does not grant Full access for secure input delivery",
                peer.instance_name
            ),
        ));
    }
    if !mesh.traffic_open(&peer.instance_id) {
        return Err((
            StatusCode::FORBIDDEN,
            format!(
                "Target machine '{}' is currently unavailable or revoked",
                peer.instance_name
            ),
        ));
    }
    Ok((peer_id, peer_name))
}

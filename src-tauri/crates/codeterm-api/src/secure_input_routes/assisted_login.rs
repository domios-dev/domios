//! O3a assisted-login boundary: allows an agent on target machine B to initiate,
//! poll status, and cancel a `ProviderLogin` request on trusted owner machine A.
//!
//! - Peer-facing routes on A accept only authenticated `AccessLevel::Full` peers and
//!   pin the target strictly to the calling peer itself (never A or a third peer).
//! - Rejects any caller-supplied redirect URL; A independently pulls the official HTTPS
//!   URL from B using Owner-origin authority and re-validates it against `cliLogin.urlPattern`.
//! - Every response returned to B or an agent is strictly status-only (`redacted_for_requester`).
//! - Local-only initiation/status/cancel helpers on B never transfer tokens or credentials.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::secure_input::{
        self, SecureInputConsumer, SecureInputCreateParams, SecureInputKind,
        SecureInputRequestView,
    },
};
use serde::Deserialize;

use crate::{
    auth::{authenticated_request, AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AssistedLoginPeerCreateBody {
    tab_id: String,
    provider_id: String,
    #[serde(default)]
    account: Option<String>,
    login_id: String,
    #[serde(default)]
    session_id: Option<String>,
    nonce: String,
    epoch: u64,
    #[serde(default)]
    method_id: Option<String>,
    reason: String,
    #[serde(default)]
    ttl_secs: Option<u64>,
    #[serde(default)]
    requester_tab_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AssistedLoginInitiateBody {
    owner_peer: String,
    tab_id: String,
    provider_id: String,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    login_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    nonce: Option<String>,
    #[serde(default)]
    epoch: Option<u64>,
    #[serde(default)]
    method_id: Option<String>,
    reason: String,
    #[serde(default)]
    ttl_secs: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AssistedLoginCancelBody {
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    requester_tab_id: Option<String>,
}

fn require_active_full_peer(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(String, String, Option<String>), (StatusCode, String)> {
    let (peer_id, origin) = match authenticated_request(state, headers)? {
        (
            CallerIdentity::Peer {
                instance_id,
                access_level: AccessLevel::Full,
                ..
            },
            origin,
        ) => (instance_id, origin),
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                "Assisted provider login requires an authenticated Full-access paired peer"
                    .to_owned(),
            ));
        }
    };
    let signed_agent_tab = crate::auth::authenticated_agent_for_origin(state, headers, origin)?
        .filter(|agent| agent.instance_id == peer_id)
        .map(|agent| agent.tab_id);
    let mesh = state.mesh.lock();
    let Some(peer) = mesh.paired_peers.get(&peer_id) else {
        return Err((
            StatusCode::FORBIDDEN,
            "Requesting peer is no longer paired".to_owned(),
        ));
    };
    if peer.access_level != AccessLevel::Full || !mesh.traffic_open(&peer.instance_id) {
        return Err((
            StatusCode::FORBIDDEN,
            "Requesting peer does not have active Full access".to_owned(),
        ));
    }
    Ok((peer_id, peer.instance_name.clone(), signed_agent_tab))
}

fn peer_requester_tab(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-codeterm-agent-tab-id")
        .or_else(|| headers.get("x-codeterm-tab-id"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_owned)
}

/// Owner-side (machine A): accepts a status-only assisted-login request from Full-access peer B,
/// pinning the target strictly to B itself and independently fetching B's verified official URL.
pub(super) async fn create_peer_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AssistedLoginPeerCreateBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (peer_id, peer_name, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    let consumer = SecureInputConsumer::ProviderLogin {
        tab_id: body.tab_id.trim().to_owned(),
        provider_id: Some(body.provider_id.trim().to_owned()),
        account: body
            .account
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        login_id: Some(body.login_id.trim().to_owned()),
        session_id: body
            .session_id
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        nonce: Some(body.nonce.trim().to_owned()),
        epoch: Some(body.epoch),
        method_id: body
            .method_id
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
    };
    consumer
        .validate()
        .and_then(|()| consumer.validate_remote_requirements())
        .map_err(|reason| (StatusCode::BAD_REQUEST, reason))?;

    let requester_tab_id = signed_agent_tab
        .or_else(|| peer_requester_tab(&headers))
        .or_else(|| {
            body.requester_tab_id
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty() && s.len() <= 128)
        });

    // Pull verified official HTTPS URL directly from B using Owner-origin authority on A.
    let browser_action = super::resolve_browser_action(
        &state,
        true,
        &peer_id,
        true,
        &consumer,
        None,
        super::BrowserActionMeta::default(),
    )
    .await?;

    let view = state
        .svc
        .secure_input()
        .create(
            SecureInputCreateParams {
                target_installation_id: peer_id.clone(),
                target_machine_name: peer_name,
                is_remote: true,
                consumer,
                kind: SecureInputKind::Code,
                reason: body.reason,
                requester_tab_id,
                requester_peer_id: Some(peer_id),
                ttl_secs: body.ttl_secs,
                plugin_input: None,
                browser_action,
            },
            secure_input::now_ms(),
        )
        .map_err(super::map_service_error)?;

    secure_input::emit_requests_changed(&state.svc);
    Ok(super::no_store_json(view.redacted_for_requester()))
}

/// Owner-side (machine A): returns strictly status-only view to the creating peer B.
pub(super) async fn get_peer_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (peer_id, _, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    let now = secure_input::now_ms();
    super::browser_refresh::reconcile_stale_browser_actions(&state, now);
    let view = state
        .svc
        .secure_input()
        .get(&id, now)
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                format!("Secure input request '{id}' not found"),
            )
        })?;
    let tab_scope = signed_agent_tab.or_else(|| peer_requester_tab(&headers));
    let tab_ok = tab_scope.is_none() || view.requester_tab_id == tab_scope;
    if view.requester_peer_id.as_deref() != Some(peer_id.as_str()) || !tab_ok {
        return Err((
            StatusCode::FORBIDDEN,
            "Only the requesting peer may inspect this assisted login request".to_owned(),
        ));
    }
    Ok(super::no_store_json(view.redacted_for_requester()))
}

/// Owner-side (machine A): cancels a pending assisted-login request for its creating peer B.
pub(super) async fn cancel_peer_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<AssistedLoginCancelBody>>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (peer_id, _, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    let (reason, body_tab) = body
        .map(|Json(b)| (b.reason, b.requester_tab_id))
        .unwrap_or((None, None));
    let tab = signed_agent_tab
        .or_else(|| peer_requester_tab(&headers))
        .or_else(|| {
            body_tab
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty() && s.len() <= 128)
        });
    let view = state
        .svc
        .secure_input()
        .cancel_for_peer(
            &id,
            &peer_id,
            tab.as_deref(),
            reason.as_deref(),
            secure_input::now_ms(),
        )
        .map_err(super::map_service_error)?;
    secure_input::emit_requests_changed(&state.svc);
    Ok(super::no_store_json(view.redacted_for_requester()))
}

fn require_local_initiator(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<
    (
        AuthenticatedOrigin,
        Option<codeterm_service_core::mesh::crown::AuthenticatedAgent>,
        Option<String>,
    ),
    (StatusCode, String),
> {
    let (caller, origin) = authenticated_request(state, headers)?;
    let caller_tab = match caller {
        CallerIdentity::Local if origin == AuthenticatedOrigin::Owner => None,
        CallerIdentity::Tab(caller) => Some(caller.tab_id),
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                "Assisted login initiation is local-only for the owner or an authorized local agent tab"
                    .to_owned(),
            ));
        }
    };
    let agent = crate::auth::authenticated_agent_for_origin(state, headers, origin)?;
    Ok((origin, agent, caller_tab))
}

fn decode_redacted_peer_view(
    reply: codeterm_service_core::mesh::types::RelayResponse,
    fallback_error: &str,
) -> Result<SecureInputRequestView, (StatusCode, String)> {
    if !reply.ok {
        let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY);
        return Err((
            status,
            reply.error.unwrap_or_else(|| fallback_error.to_owned()),
        ));
    }
    let data = reply.data.ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            "Owner peer returned an empty assisted login status response".to_owned(),
        )
    })?;
    let view: SecureInputRequestView = serde_json::from_value(data).map_err(|_| {
        (
            StatusCode::BAD_GATEWAY,
            "Owner peer returned a malformed assisted login status response".to_owned(),
        )
    })?;
    Ok(view.redacted_for_requester())
}

fn encode_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Target-side (machine B, local-only): local agent on B initiates assisted login on owner machine A.
pub(super) async fn initiate_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AssistedLoginInitiateBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (origin, agent, caller_tab) = require_local_initiator(&state, &headers)?;
    let tab_id = body.tab_id.trim().to_owned();
    let provider_id = body.provider_id.trim().to_owned();
    let binding = codeterm_service_core::service::agent_runtime::login::pending_cli_login_binding(
        &state.svc,
        &tab_id,
        Some(provider_id.as_str()),
        body.account.as_deref(),
        body.login_id.as_deref(),
        body.nonce.as_deref(),
        body.epoch,
    )
    .ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            "No matching active provider sign-in on this machine for assisted login".to_owned(),
        )
    })?;

    let consumer = SecureInputConsumer::ProviderLogin {
        tab_id: tab_id.clone(),
        provider_id: Some(binding.provider_id.clone()),
        account: Some(binding.account.clone()),
        login_id: Some(binding.login_id.clone()),
        session_id: body.session_id.clone(),
        nonce: Some(binding.nonce.clone()),
        epoch: Some(binding.epoch),
        method_id: body.method_id.clone().or(binding.method_id.clone()),
    };
    if let Some(tab) = caller_tab.as_deref() {
        super::validate_tab_requester(&state, tab, false, &consumer)?;
    }

    let (owner_peer_id, _) =
        crate::mesh_routes::relay::resolve_secure_input_peer(&state, &body.owner_peer)?;
    let payload = serde_json::json!({
        "tabId": tab_id,
        "providerId": binding.provider_id,
        "account": binding.account,
        "loginId": binding.login_id,
        "sessionId": body.session_id,
        "nonce": binding.nonce,
        "epoch": binding.epoch,
        "methodId": body.method_id.or(binding.method_id),
        "reason": body.reason,
        "ttlSecs": body.ttl_secs,
        "requesterTabId": caller_tab,
    });
    let reply = crate::mesh_routes::relay::send_full_peer_request(
        &state,
        &owner_peer_id,
        "POST",
        "/api/secure-input/provider-login/assist",
        payload,
        origin,
        agent,
        "Owner machine refused assisted login request",
    )
    .await?;
    let view = decode_redacted_peer_view(reply, "Owner machine refused assisted login request")?;
    Ok(super::no_store_json(view))
}

/// Target-side (machine B, local-only): local agent on B polls status-only view from owner machine A.
pub(super) async fn poll_assisted_login_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner_peer, id)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (origin, agent, _) = require_local_initiator(&state, &headers)?;
    let (owner_peer_id, _) =
        crate::mesh_routes::relay::resolve_secure_input_peer(&state, &owner_peer)?;
    let path = format!(
        "/api/secure-input/provider-login/assist/{}",
        encode_segment(&id)
    );
    let reply = crate::mesh_routes::relay::send_full_peer_request(
        &state,
        &owner_peer_id,
        "GET",
        &path,
        serde_json::Value::Null,
        origin,
        agent,
        "Owner machine refused assisted login status lookup",
    )
    .await?;
    let view =
        decode_redacted_peer_view(reply, "Owner machine refused assisted login status lookup")?;
    Ok(super::no_store_json(view))
}

/// Target-side (machine B, local-only): local agent on B cancels its pending assisted login on A.
pub(super) async fn cancel_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner_peer, id)): Path<(String, String)>,
    body: Option<Json<AssistedLoginCancelBody>>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (origin, agent, caller_tab) = require_local_initiator(&state, &headers)?;
    let (owner_peer_id, _) =
        crate::mesh_routes::relay::resolve_secure_input_peer(&state, &owner_peer)?;
    let reason = body.and_then(|Json(b)| b.reason);
    let path = format!(
        "/api/secure-input/provider-login/assist/{}/cancel",
        encode_segment(&id)
    );
    let reply = crate::mesh_routes::relay::send_full_peer_request(
        &state,
        &owner_peer_id,
        "POST",
        &path,
        serde_json::json!({
            "reason": reason,
            "requesterTabId": caller_tab,
        }),
        origin,
        agent,
        "Owner machine refused assisted login cancel",
    )
    .await?;
    let view = decode_redacted_peer_view(reply, "Owner machine refused assisted login cancel")?;
    Ok(super::no_store_json(view))
}

#[cfg(test)]
mod tests;

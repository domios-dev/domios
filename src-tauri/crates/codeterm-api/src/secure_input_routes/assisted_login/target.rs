//! Target-side (machine B) routes for O3a assisted login:
//! - Owner-origin peer start (`POST /api/secure-input/provider-login/start`)
//! - Local agent/owner initiation, status polling, and cancellation.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::service::secure_input::{
    self, SecureInputConsumer, SecureInputKind, SecureInputRequestView, SecureInputStatus,
};

use super::{
    build_owner_browser_start_login_request, provider_cli_login_methods, require_active_full_peer,
    trim_optional, validate_assisted_target_tab, verify_exact_owner_start_scope,
    verify_optional_helper_scope, AssistedLoginCancelBody, AssistedLoginInitiateBody,
    PeerStartProviderLoginBody, PeerStartProviderLoginReply, ALREADY_AUTHENTICATED_DETAIL,
};
use crate::{
    auth::{authenticated_request, AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
    secure_input_routes::no_store_json,
};

/// Target-side (machine B, peer-facing Owner-origin only): validates bound tab account/profile
/// before starting and on completion, maps owner's explicit `methodId` into a real browser
/// `LoginRequest` (never overloading `LoginRequest.account`), and skips cleanly if authenticated.
pub(in crate::secure_input_routes) async fn start_owner_authorized_provider_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PeerStartProviderLoginBody>,
) -> Result<(HeaderMap, Json<serde_json::Value>), (StatusCode, String)> {
    let (_, _, origin, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    if origin != AuthenticatedOrigin::Owner || signed_agent_tab.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "Starting provider sign-in requires explicit owner authority".to_owned(),
        ));
    }
    let own_id = state.mesh.lock().status().instance_id;
    if body.target_installation_id.trim() != own_id {
        return Err((
            StatusCode::CONFLICT,
            "Provider sign-in start target installation id does not match this machine".to_owned(),
        ));
    }
    let tab_id = body.tab_id.trim().to_owned();
    let provider_id = body.provider_id.trim().to_owned();
    let expected_account = trim_optional(body.expected_account);
    let expected_profile = trim_optional(body.expected_profile);

    let (actual_account, actual_profile) =
        validate_assisted_target_tab(&state, None, &tab_id, &provider_id)?;
    let (authorized_account, authorized_profile) = verify_exact_owner_start_scope(
        &actual_account,
        actual_profile.as_deref(),
        expected_account.as_deref(),
        expected_profile.as_deref(),
    )?;

    let supported_methods = provider_cli_login_methods(&state, &provider_id)?;
    let selected_method_id = body.method_id.trim().to_owned();
    let login_request = build_owner_browser_start_login_request(
        &provider_id,
        &selected_method_id,
        &supported_methods,
    )?;

    let result = codeterm_service_core::service::agent_runtime::login::operate_for_exact_scope(
        &state.svc,
        &tab_id,
        authorized_account,
        authorized_profile,
        login_request,
    )
    .await
    .map_err(|reason| (StatusCode::CONFLICT, reason))?;

    // Re-validate tab scope against the owner-authorized scope on completion.
    let (post_account, post_profile) =
        codeterm_service_core::service::agent_runtime::login::tab_login_scope(&state.svc, &tab_id)
            .map_err(|reason| (StatusCode::CONFLICT, reason))?;
    if post_account != authorized_account || post_profile.as_deref() != authorized_profile {
        return Err((
            StatusCode::CONFLICT,
            "Target tab account or profile binding changed during sign-in start".to_owned(),
        ));
    }

    if result.get("auth").and_then(serde_json::Value::as_str) == Some("signedIn") {
        let reply = PeerStartProviderLoginReply {
            already_authenticated: true,
            binding: None,
            browser_action: None,
        };
        return Ok(no_store_json(
            serde_json::to_value(reply).unwrap_or_default(),
        ));
    }

    let binding = codeterm_service_core::service::agent_runtime::login::pending_cli_login_binding(
        &state.svc,
        &tab_id,
        Some(provider_id.as_str()),
        Some(authorized_account),
        None,
        None,
        None,
    )
    .ok_or_else(|| {
        (
            StatusCode::CONFLICT,
            "Provider sign-in did not produce an active login binding on this machine".to_owned(),
        )
    })?;
    if binding.method_id.as_deref() != Some(selected_method_id.as_str()) {
        return Err((
            StatusCode::CONFLICT,
            "Active provider sign-in method does not match owner-selected method".to_owned(),
        ));
    }
    let browser_action =
        codeterm_service_core::service::agent_runtime::login::pending_cli_browser_action(
            &state.svc,
            &tab_id,
            Some(binding.provider_id.as_str()),
            Some(binding.account.as_str()),
            Some(binding.login_id.as_str()),
            Some(binding.nonce.as_str()),
            Some(binding.epoch),
        );
    let reply = PeerStartProviderLoginReply {
        already_authenticated: false,
        binding: Some(binding),
        browser_action,
    };
    Ok(no_store_json(
        serde_json::to_value(reply).unwrap_or_default(),
    ))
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

/// Target-side (machine B, local-only): local agent (helper tab or target tab) on B requests
/// owner-assisted login on owner machine A. Validates bound tab account/profile, refuses
/// agent-selected methods on unstarted requests, probes already-authenticated state under the
/// exact same scoped account overlay, and otherwise submits an `awaitingOwnerStart` request to A.
pub(in crate::secure_input_routes) async fn initiate_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AssistedLoginInitiateBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (origin, agent, caller_tab) = require_local_initiator(&state, &headers)?;
    let tab_id = body.tab_id.trim().to_owned();
    let provider_id = body.provider_id.trim().to_owned();
    let requested_account = trim_optional(body.account);
    let requested_profile = trim_optional(body.profile);
    let session_id = trim_optional(body.session_id);
    let method_id = trim_optional(body.method_id);
    let requested_login_id = trim_optional(body.login_id);
    let requested_nonce = trim_optional(body.nonce);
    let explicit_pending_filter =
        requested_login_id.is_some() || requested_nonce.is_some() || body.epoch.is_some();

    let (actual_account, actual_profile) =
        validate_assisted_target_tab(&state, caller_tab.as_deref(), &tab_id, &provider_id)?;
    verify_optional_helper_scope(
        &actual_account,
        actual_profile.as_deref(),
        requested_account.as_deref(),
        requested_profile.as_deref(),
    )?;

    let pending_binding =
        codeterm_service_core::service::agent_runtime::login::pending_cli_login_binding(
            &state.svc,
            &tab_id,
            Some(provider_id.as_str()),
            Some(actual_account.as_str()),
            requested_login_id.as_deref(),
            requested_nonce.as_deref(),
            body.epoch,
        );

    if pending_binding.is_none() && explicit_pending_filter {
        return Err((
            StatusCode::NOT_FOUND,
            "No matching active provider sign-in on this machine for assisted login".to_owned(),
        ));
    }

    if pending_binding.is_none() && method_id.is_some() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Agents cannot pre-select a sign-in or billing method; the owner must choose on the trusted host"
                .to_owned(),
        ));
    }

    if pending_binding.is_none()
        && codeterm_service_core::service::agent_runtime::login::probe_cli_authenticated(
            &state.svc,
            &tab_id,
            Some(provider_id.as_str()),
            Some(actual_account.as_str()),
            actual_profile.as_deref(),
        )
        .await
        .unwrap_or(false)
    {
        let mesh = state.mesh.lock();
        let status = mesh.status();
        let now = secure_input::now_ms();
        let consumer = SecureInputConsumer::ProviderLogin {
            tab_id: tab_id.clone(),
            provider_id: Some(provider_id),
            account: Some(actual_account),
            login_id: None,
            session_id,
            nonce: None,
            epoch: None,
            method_id: None,
        };
        let target_label = consumer.target_label();
        return Ok(no_store_json(SecureInputRequestView {
            request_id: format!("sir_skip_{}", uuid::Uuid::new_v4().simple()),
            target_installation_id: status.instance_id,
            target_machine_name: status.instance_name,
            is_remote: false,
            consumer,
            target_label,
            kind: SecureInputKind::Code,
            reason: body.reason,
            status: SecureInputStatus::Delivered,
            reason_detail: Some(ALREADY_AUTHENTICATED_DETAIL.to_owned()),
            refusal_code: None,
            retried_as: None,
            plugin_input: None,
            browser_action: None,
            requester_tab_id: caller_tab,
            requester_peer_id: None,
            target_profile: actual_profile,
            awaiting_owner_start: false,
            owner_start_methods: None,
            allow_agent_access_toggle: false,
            default_agent_access: false,
            vault_destination: None,
            agent_usable: None,
            created_at_ms: now,
            expires_at_ms: now,
        }));
    }

    let (owner_peer_id, _) =
        crate::mesh_routes::relay::resolve_secure_input_peer(&state, &body.owner_peer)?;
    let payload = if let Some(binding) = pending_binding {
        serde_json::json!({
            "tabId": tab_id,
            "providerId": binding.provider_id,
            "account": binding.account,
            "profile": actual_profile,
            "loginId": binding.login_id,
            "sessionId": session_id,
            "nonce": binding.nonce,
            "epoch": binding.epoch,
            "methodId": method_id.or(binding.method_id),
            "reason": body.reason,
            "ttlSecs": body.ttl_secs,
            "requesterTabId": caller_tab,
            "awaitingOwnerStart": false,
        })
    } else {
        serde_json::json!({
            "tabId": tab_id,
            "providerId": provider_id,
            "account": actual_account,
            "profile": actual_profile,
            "sessionId": session_id,
            "reason": body.reason,
            "ttlSecs": body.ttl_secs,
            "requesterTabId": caller_tab,
            "awaitingOwnerStart": true,
        })
    };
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
    Ok(no_store_json(view))
}

/// Target-side (machine B, local-only): local agent on B polls status-only view from owner machine A.
pub(in crate::secure_input_routes) async fn poll_assisted_login_status(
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
    Ok(no_store_json(view))
}

/// Target-side (machine B, local-only): local agent on B cancels its pending assisted login on A.
pub(in crate::secure_input_routes) async fn cancel_assisted_login(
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
    Ok(no_store_json(view))
}

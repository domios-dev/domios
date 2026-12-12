//! O3a assisted-login boundary: allows a local agent (including a helper agent distinct from
//! the target signed-out Claude tab) on target machine B to request owner-assisted login on
//! trusted owner machine A, poll status, and cancel.
//!
//! - Supports both already-pending CLI sign-ins on B (`awaitingOwnerStart = false`) and
//!   signed-out B with no pre-existing pending login (`awaitingOwnerStart = true`).
//! - When no pending login exists on B, agent initiation changes NOTHING on B; owner A must
//!   explicitly authorize start in the trusted Owner UI (`POST /api/secure-input/requests/{id}/provider-login/start`),
//!   which triggers an Owner-origin peer call (`POST /api/secure-input/provider-login/start`) to B.
//! - Authenticated B skips sign-in cleanly without starting a login flow.
//! - Rejects any caller-supplied redirect URL; every response to B/agents is strictly status-only.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::{
        agent_runtime::login::{
            LoginRequest, PendingCliBrowserAction, PendingCliLoginBinding,
        },
        secure_input::{
            self, SecureInputConsumer, SecureInputCreateParams, SecureInputKind,
            SecureInputRequestView, SecureInputStatus,
        },
    },
};
use serde::{Deserialize, Serialize};

use crate::{
    auth::{authenticated_request, AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

const ALREADY_AUTHENTICATED_DETAIL: &str = "Target machine is already signed in; sign-in skipped";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AssistedLoginPeerCreateBody {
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
    #[serde(default)]
    requester_tab_id: Option<String>,
    #[serde(default)]
    awaiting_owner_start: bool,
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

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AuthorizeProviderLoginStartBody {
    #[serde(default)]
    expected_installation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PeerStartProviderLoginBody {
    target_installation_id: String,
    tab_id: String,
    provider_id: String,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    method_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerStartProviderLoginReply {
    already_authenticated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    binding: Option<PendingCliLoginBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    browser_action: Option<PendingCliBrowserAction>,
}

fn trim_optional(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn require_active_full_peer(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(String, String, AuthenticatedOrigin, Option<String>), (StatusCode, String)> {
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
    Ok((peer_id, peer.instance_name.clone(), origin, signed_agent_tab))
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

fn validate_assisted_target_tab(
    state: &AppState,
    caller_tab: Option<&str>,
    target_tab_id: &str,
    provider_id: &str,
) -> Result<(), (StatusCode, String)> {
    let mux = state.svc.mux.read();
    if let Some(caller_id) = caller_tab {
        let Some(caller) = mux.get_tab(caller_id) else {
            return Err((
                StatusCode::FORBIDDEN,
                "Requesting tab is no longer registered".to_owned(),
            ));
        };
        if caller.neighbor_authority.is_some() {
            return Err((
                StatusCode::FORBIDDEN,
                "Neighbor tabs cannot request owner-assisted provider login".to_owned(),
            ));
        }
        if caller.restorable_launch.execution_sandbox.is_some() {
            return Err((
                StatusCode::FORBIDDEN,
                "Sandboxed agent tabs cannot request remote owner-assisted provider login"
                    .to_owned(),
            ));
        }
    }
    let Some(target) = mux.get_tab(target_tab_id) else {
        return Err((
            StatusCode::NOT_FOUND,
            format!("Target tab '{target_tab_id}' does not exist on this machine"),
        ));
    };
    if target.neighbor_authority.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "Assisted provider login cannot target a neighbor tab".to_owned(),
        ));
    }
    if target
        .agent_type
        .as_deref()
        .is_some_and(|assigned| assigned != provider_id)
    {
        return Err((
            StatusCode::CONFLICT,
            format!("Target tab '{target_tab_id}' belongs to a different provider"),
        ));
    }
    Ok(())
}

/// Owner-side (machine A): accepts a status-only assisted-login request from Full-access peer B,
/// pinning the target strictly to B itself. Supports both already-pending logins on B and
/// `awaitingOwnerStart` requests where nothing has changed on B until Owner A explicitly approves.
pub(super) async fn create_peer_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AssistedLoginPeerCreateBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (peer_id, peer_name, _, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    let login_id = trim_optional(body.login_id);
    let nonce = trim_optional(body.nonce);
    if body.awaiting_owner_start
        && (login_id.is_some() || nonce.is_some() || body.epoch.is_some())
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "An unstarted assisted login request cannot carry pre-bound login credentials"
                .to_owned(),
        ));
    }
    let consumer = SecureInputConsumer::ProviderLogin {
        tab_id: body.tab_id.trim().to_owned(),
        provider_id: trim_optional(Some(body.provider_id)),
        account: trim_optional(body.account),
        login_id,
        session_id: trim_optional(body.session_id),
        nonce,
        epoch: body.epoch,
        method_id: trim_optional(body.method_id),
    };
    consumer
        .validate()
        .map_err(|reason| (StatusCode::BAD_REQUEST, reason))?;
    if !body.awaiting_owner_start {
        consumer
            .validate_remote_requirements()
            .map_err(|reason| (StatusCode::BAD_REQUEST, reason))?;
    }

    let requester_tab_id = signed_agent_tab
        .or_else(|| peer_requester_tab(&headers))
        .or_else(|| {
            trim_optional(body.requester_tab_id).filter(|s| s.len() <= 128)
        });

    let browser_action = if body.awaiting_owner_start {
        None
    } else {
        // Pull verified official HTTPS URL directly from B using Owner-origin authority on A.
        super::resolve_browser_action(
            &state,
            true,
            &peer_id,
            true,
            &consumer,
            None,
            super::BrowserActionMeta::default(),
        )
        .await?
    };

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
                awaiting_owner_start: body.awaiting_owner_start,
            },
            secure_input::now_ms(),
        )
        .map_err(super::map_service_error)?;

    secure_input::emit_requests_changed(&state.svc);
    Ok(super::no_store_json(view.redacted_for_requester()))
}

/// Owner-side (machine A, local Owner-only): explicitly authorizes and starts the scoped
/// provider sign-in on target peer B, then binds B's fresh `(loginId, nonce, epoch)` in place.
pub(super) async fn authorize_provider_login_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<AuthorizeProviderLoginStartBody>>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    match authenticated_request(&state, &headers)? {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => {}
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                "Only the local human owner may authorize starting a remote provider sign-in"
                    .to_owned(),
            ));
        }
    }
    let expected_inst = body.and_then(|Json(b)| trim_optional(b.expected_installation_id));
    let now = secure_input::now_ms();
    let existing = state
        .svc
        .secure_input()
        .get(&id, now)
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                format!("Secure input request '{id}' not found"),
            )
        })?;
    if let Some(expected) = expected_inst.as_deref() {
        if existing.target_installation_id != expected {
            return Err((
                StatusCode::CONFLICT,
                "Secure input request target machine mismatch".to_owned(),
            ));
        }
    }
    if existing.status != SecureInputStatus::Pending {
        return Err((
            StatusCode::CONFLICT,
            "Secure input request is no longer pending".to_owned(),
        ));
    }
    if !existing.is_remote || !existing.awaiting_owner_start {
        return Err((
            StatusCode::CONFLICT,
            "Provider sign-in does not require owner start authorization".to_owned(),
        ));
    }
    let SecureInputConsumer::ProviderLogin {
        tab_id,
        provider_id: Some(provider_id),
        account,
        method_id,
        ..
    } = existing.consumer.clone()
    else {
        return Err((
            StatusCode::BAD_REQUEST,
            "Only scoped remote provider-login requests can be started".to_owned(),
        ));
    };

    let scope_body = serde_json::json!({
        "targetInstallationId": existing.target_installation_id,
        "tabId": tab_id,
        "providerId": provider_id,
        "account": account,
        "methodId": method_id,
    });
    let reply = crate::mesh_routes::relay::send_owner_peer_post(
        &state,
        &existing.target_installation_id,
        "/api/secure-input/provider-login/start",
        scope_body,
        "Target machine refused owner-authorized provider sign-in start",
    )
    .await?;
    if !reply.ok {
        let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY);
        return Err((
            status,
            reply
                .error
                .unwrap_or_else(|| "Target machine failed to start provider sign-in".to_owned()),
        ));
    }
    let data = reply.data.ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            "Target machine returned an empty provider sign-in start response".to_owned(),
        )
    })?;
    let started: PeerStartProviderLoginReply = serde_json::from_value(data).map_err(|_| {
        (
            StatusCode::BAD_GATEWAY,
            "Target machine returned a malformed provider sign-in start response".to_owned(),
        )
    })?;

    if started.already_authenticated {
        let completed = state
            .svc
            .secure_input()
            .complete_already_authenticated(
                &id,
                Some(&existing.target_installation_id),
                ALREADY_AUTHENTICATED_DETAIL,
                secure_input::now_ms(),
            )
            .map_err(super::map_service_error)?;
        secure_input::emit_requests_changed(&state.svc);
        return Ok(super::no_store_json(completed));
    }

    let binding = started.binding.ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            "Target machine did not return a fresh provider sign-in binding".to_owned(),
        )
    })?;
    if binding.provider_id != provider_id
        || account
            .as_deref()
            .is_some_and(|expected| expected != binding.account)
    {
        return Err((
            StatusCode::CONFLICT,
            "Target machine returned a mismatched provider sign-in binding".to_owned(),
        ));
    }

    let validated_action = match started.browser_action {
        Some(action)
            if action.provider_id == provider_id && action.account == binding.account =>
        {
            Some(super::validate_verified_browser_action(
                &state,
                Some(action.provider_id.as_str()),
                &action.url,
                super::BrowserActionMeta {
                    account_label: action.account_label,
                    billing_mode: action.billing_mode,
                    cli_auth_state: action.cli_auth_state,
                    sdk_auth_state: action.sdk_auth_state,
                    entitlement_state: action.entitlement_state,
                    next_action: None,
                    recovery_action: None,
                    callback_supported: action.callback_supported,
                },
            )?)
        }
        _ => None,
    };

    let bound = state
        .svc
        .secure_input()
        .bind_started_provider_login(
            &id,
            Some(&existing.target_installation_id),
            Some(binding.account),
            binding.login_id,
            binding.nonce,
            binding.epoch,
            binding.method_id,
            validated_action,
            secure_input::now_ms(),
        )
        .map_err(super::map_service_error)?;
    secure_input::emit_requests_changed(&state.svc);
    Ok(super::no_store_json(bound))
}

/// Target-side (machine B, peer-facing Owner-origin only): starts a scoped provider CLI sign-in
/// on B ONLY after trusted owner machine A sends an Owner-origin signed authorization.
/// Skips cleanly if B is already authenticated. Never callable by an agent.
pub(super) async fn start_owner_authorized_provider_login(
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
    validate_assisted_target_tab(&state, None, &tab_id, &provider_id)?;

    let account = trim_optional(body.account);
    let method_id = trim_optional(body.method_id);
    let result = codeterm_service_core::service::agent_runtime::login::operate(
        &state.svc,
        &tab_id,
        LoginRequest {
            binding: None,
            login_id: None,
            action: Some("start".to_owned()),
            owner_confirmed: false,
            provider_id: Some(provider_id.clone()),
            account: account.clone(),
            code: None,
            method_id,
            method: None,
            api_key: None,
        },
    )
    .await
    .map_err(|reason| (StatusCode::CONFLICT, reason))?;

    if result.get("auth").and_then(serde_json::Value::as_str) == Some("signedIn") {
        let reply = PeerStartProviderLoginReply {
            already_authenticated: true,
            binding: None,
            browser_action: None,
        };
        return Ok(super::no_store_json(
            serde_json::to_value(reply).unwrap_or_default(),
        ));
    }

    let binding = codeterm_service_core::service::agent_runtime::login::pending_cli_login_binding(
        &state.svc,
        &tab_id,
        Some(provider_id.as_str()),
        account.as_deref(),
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
    Ok(super::no_store_json(
        serde_json::to_value(reply).unwrap_or_default(),
    ))
}

/// Owner-side (machine A): returns strictly status-only view to the creating peer B.
pub(super) async fn get_peer_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (peer_id, _, _, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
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
    let (peer_id, _, _, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    let (reason, body_tab) = body
        .map(|Json(b)| (b.reason, b.requester_tab_id))
        .unwrap_or((None, None));
    let tab = signed_agent_tab
        .or_else(|| peer_requester_tab(&headers))
        .or_else(|| trim_optional(body_tab).filter(|s| s.len() <= 128));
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

/// Target-side (machine B, local-only): local agent (helper tab or target tab) on B requests
/// owner-assisted login on owner machine A. Preserves already-pending sign-in attachment, skips
/// cleanly when B is already authenticated, and otherwise submits an `awaitingOwnerStart`
/// request to A without starting or mutating anything on B.
pub(super) async fn initiate_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AssistedLoginInitiateBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (origin, agent, caller_tab) = require_local_initiator(&state, &headers)?;
    let tab_id = body.tab_id.trim().to_owned();
    let provider_id = body.provider_id.trim().to_owned();
    let account = trim_optional(body.account);
    let session_id = trim_optional(body.session_id);
    let method_id = trim_optional(body.method_id);
    let requested_login_id = trim_optional(body.login_id);
    let requested_nonce = trim_optional(body.nonce);
    let explicit_pending_filter =
        requested_login_id.is_some() || requested_nonce.is_some() || body.epoch.is_some();

    validate_assisted_target_tab(&state, caller_tab.as_deref(), &tab_id, &provider_id)?;

    let pending_binding =
        codeterm_service_core::service::agent_runtime::login::pending_cli_login_binding(
            &state.svc,
            &tab_id,
            Some(provider_id.as_str()),
            account.as_deref(),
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

    if pending_binding.is_none()
        && codeterm_service_core::service::agent_runtime::login::probe_cli_authenticated(
            &state.svc,
            &tab_id,
            Some(provider_id.as_str()),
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
            account,
            login_id: None,
            session_id,
            nonce: None,
            epoch: None,
            method_id,
        };
        let target_label = consumer.target_label();
        return Ok(super::no_store_json(SecureInputRequestView {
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
            plugin_input: None,
            browser_action: None,
            requester_tab_id: caller_tab,
            requester_peer_id: None,
            awaiting_owner_start: false,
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
            "account": account,
            "sessionId": session_id,
            "methodId": method_id,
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

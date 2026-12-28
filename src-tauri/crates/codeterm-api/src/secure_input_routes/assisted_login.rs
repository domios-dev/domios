//! O3a assisted-login boundary: allows a local agent (including a helper agent distinct from
//! the target signed-out provider tab) on target machine B to request owner-assisted login on
//! trusted owner machine A, poll status, and cancel.
//!
//! - Account identity and sign-in method are strictly separate: `expectedAccount`/`expectedProfile`
//!   validate the bound tab on B, while `methodId` is explicitly chosen by Owner A in the trusted
//!   Owner UI and mapped to `LoginRequest { method: Some(Browser), method_id: Some(id), account: None }`.
//! - Agents cannot pre-select paid billing or any sign-in method on an unstarted request.
//! - Owner start atomically claims the request (`in_flight = true`, `Submitting`) before any remote
//!   call to B so concurrent clicks, cancellations, and uncertain transports never replay.
//! - Authenticated B skips using the exact same scoped account overlay; every agent view is status-only.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_plugin::agent_runtime::RuntimeLoginMethod;
use codeterm_plugin::provider::CliLoginMethod;
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::{
        agent_runtime::login::{LoginRequest, PendingCliBrowserAction, PendingCliLoginBinding},
        secure_input::{
            self, SecureInputConsumer, SecureInputCreateParams, SecureInputKind,
            SecureInputLoginMethodOption, SecureInputRequestView,
        },
    },
};
use serde::{Deserialize, Serialize};

use crate::{
    auth::{authenticated_request, AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

mod target;
pub(super) use target::{
    cancel_assisted_login, initiate_assisted_login, poll_assisted_login_status,
    start_owner_authorized_provider_login,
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
    profile: Option<String>,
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
    profile: Option<String>,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AuthorizeProviderLoginStartBody {
    #[serde(default)]
    expected_installation_id: Option<String>,
    method_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PeerStartProviderLoginBody {
    target_installation_id: String,
    tab_id: String,
    provider_id: String,
    #[serde(default)]
    expected_account: Option<String>,
    #[serde(default)]
    expected_profile: Option<String>,
    method_id: String,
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

fn is_paid_billing_method_id(id: &str) -> bool {
    matches!(
        id.to_ascii_lowercase().as_str(),
        "console" | "api" | "api_key" | "apikey"
    )
}

fn provider_cli_login_methods(
    state: &AppState,
    provider_id: &str,
) -> Result<Vec<CliLoginMethod>, (StatusCode, String)> {
    let provider = state
        .svc
        .agent_registry
        .provider_arc(provider_id)
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                format!("Provider '{provider_id}' is unavailable"),
            )
        })?;
    let cap = provider.cli_login().ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            format!("Provider '{provider_id}' does not support browser CLI sign-in"),
        )
    })?;
    if cap.methods.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Provider '{provider_id}' declares no browser sign-in methods"),
        ));
    }
    Ok(cap.methods)
}

fn to_owner_method_options(methods: &[CliLoginMethod]) -> Vec<SecureInputLoginMethodOption> {
    methods
        .iter()
        .map(|method| SecureInputLoginMethodOption {
            id: method.id.clone(),
            label: method.label.clone(),
            paid_billing: is_paid_billing_method_id(&method.id),
        })
        .collect()
}

/// Production conversion from owner-selected assisted-login parameters to `LoginRequest`.
/// Keeps account identity completely separate from `LoginRequest.account` (which `login/cli.rs`
/// treats as a legacy method alias) and sets explicit `RuntimeLoginMethod::Browser`.
pub(super) fn build_owner_browser_start_login_request(
    provider_id: &str,
    owner_selected_method_id: &str,
    supported_methods: &[CliLoginMethod],
) -> Result<LoginRequest, (StatusCode, String)> {
    let method_id = owner_selected_method_id.trim();
    if method_id.is_empty()
        || !supported_methods
            .iter()
            .any(|method| method.id == method_id)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Unsupported provider sign-in method '{method_id}'"),
        ));
    }
    Ok(LoginRequest {
        start_id: None,
        replaces_start_id: None,
        binding: None,
        login_id: None,
        action: Some("start".to_owned()),
        owner_confirmed: true,
        provider_id: Some(provider_id.to_owned()),
        account: None,
        code: None,
        method_id: Some(method_id.to_owned()),
        method: Some(RuntimeLoginMethod::Browser),
        api_key: None,
    })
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
    Ok((
        peer_id,
        peer.instance_name.clone(),
        origin,
        signed_agent_tab,
    ))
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
) -> Result<(String, Option<String>), (StatusCode, String)> {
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
    drop(mux);
    codeterm_service_core::service::agent_runtime::login::tab_login_scope(&state.svc, target_tab_id)
        .map_err(|reason| (StatusCode::CONFLICT, reason))
}

/// Optional discovery filter for local helper initiation on B: if the helper passes an
/// optional account/profile hint, it must match the tab's actual bound scope.
fn verify_optional_helper_scope(
    actual_account: &str,
    actual_profile: Option<&str>,
    requested_account: Option<&str>,
    requested_profile: Option<&str>,
) -> Result<(), (StatusCode, String)> {
    if let Some(expected) = requested_account {
        if expected != actual_account {
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "Target tab account binding '{actual_account}' does not match requested account '{expected}'"
                ),
            ));
        }
    }
    if let Some(expected) = requested_profile {
        if actual_profile != Some(expected) {
            return Err((
                StatusCode::CONFLICT,
                "Target tab profile binding does not match requested profile".to_owned(),
            ));
        }
    }
    Ok(())
}

/// Mandatory exact authorization check for owner-approved remote sign-in start on B.
/// Requires an explicit non-empty `expected_account` and strict `Option<&str>` equality on
/// `expected_profile` (including `None == None` for the default profile; never a wildcard).
pub(super) fn verify_exact_owner_start_scope<'a>(
    actual_account: &str,
    actual_profile: Option<&str>,
    expected_account: Option<&'a str>,
    expected_profile: Option<&'a str>,
) -> Result<(&'a str, Option<&'a str>), (StatusCode, String)> {
    let Some(expected_account) = expected_account.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err((
            StatusCode::BAD_REQUEST,
            "Owner-authorized provider sign-in start requires an explicit expectedAccount"
                .to_owned(),
        ));
    };
    let expected_profile = expected_profile.map(str::trim).filter(|s| !s.is_empty());
    if actual_account != expected_account {
        return Err((
            StatusCode::CONFLICT,
            format!(
                "Target tab account binding '{actual_account}' does not match owner-authorized account '{expected_account}'"
            ),
        ));
    }
    if actual_profile != expected_profile {
        return Err((
            StatusCode::CONFLICT,
            "Target tab profile binding does not match owner-authorized profile".to_owned(),
        ));
    }
    Ok((expected_account, expected_profile))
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
    let method_id = trim_optional(body.method_id);
    let profile = trim_optional(body.profile);
    let account = trim_optional(body.account);
    if body.awaiting_owner_start {
        if login_id.is_some() || nonce.is_some() || body.epoch.is_some() {
            return Err((
                StatusCode::BAD_REQUEST,
                "An unstarted assisted login request cannot carry pre-bound login credentials"
                    .to_owned(),
            ));
        }
        if method_id.is_some() {
            return Err((
                StatusCode::BAD_REQUEST,
                "An unstarted assisted login request cannot pre-select a sign-in or billing method; the owner must choose on the trusted host"
                    .to_owned(),
            ));
        }
        if account.is_none() {
            return Err((
                StatusCode::BAD_REQUEST,
                "An unstarted assisted login request requires an explicit target account"
                    .to_owned(),
            ));
        }
    }
    let provider_id = trim_optional(Some(body.provider_id));
    let owner_start_methods = if body.awaiting_owner_start {
        let pid = provider_id.as_deref().ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                "Provider id is required for unstarted assisted login".to_owned(),
            )
        })?;
        Some(to_owner_method_options(&provider_cli_login_methods(
            &state, pid,
        )?))
    } else {
        None
    };

    let consumer = SecureInputConsumer::ProviderLogin {
        tab_id: body.tab_id.trim().to_owned(),
        provider_id,
        account,
        login_id,
        session_id: trim_optional(body.session_id),
        nonce,
        epoch: body.epoch,
        method_id,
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
        .or_else(|| trim_optional(body.requester_tab_id).filter(|s| s.len() <= 128));

    let browser_action = if body.awaiting_owner_start {
        None
    } else {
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
                target_profile: profile,
                awaiting_owner_start: body.awaiting_owner_start,
                owner_start_methods,
                vault_destination: None,
                vault_access_managed_by_backend: false,
            },
            secure_input::now_ms(),
        )
        .map_err(super::map_service_error)?;

    secure_input::emit_requests_changed(&state.svc);
    Ok(super::no_store_json(view.redacted_for_requester()))
}

fn is_definitive_prestart_refusal(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::BAD_REQUEST
            | StatusCode::FORBIDDEN
            | StatusCode::NOT_FOUND
            | StatusCode::CONFLICT
            | StatusCode::UNPROCESSABLE_ENTITY
    )
}

/// Owner-side (machine A, local Owner-only): validates the owner's explicit method selection,
/// atomically claims the request before any remote effect, starts the scoped browser login on B,
/// and binds B's fresh `(loginId, nonce, epoch)` in place. Never starts login on A.
pub(super) async fn authorize_provider_login_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<AuthorizeProviderLoginStartBody>,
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
    let expected_inst = trim_optional(body.expected_installation_id);
    let selected_method_id = body.method_id.trim().to_owned();
    if selected_method_id.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Explicit owner sign-in method selection is required".to_owned(),
        ));
    }

    // Validate selected method against provider capability BEFORE taking the atomic claim.
    let now = secure_input::now_ms();
    let preview = state.svc.secure_input().get(&id, now).ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            format!("Secure input request '{id}' not found"),
        )
    })?;
    let SecureInputConsumer::ProviderLogin {
        provider_id: Some(ref preview_provider),
        ..
    } = preview.consumer
    else {
        return Err((
            StatusCode::BAD_REQUEST,
            "Only scoped remote provider-login requests can be started".to_owned(),
        ));
    };
    let supported_methods = provider_cli_login_methods(&state, preview_provider)?;
    if !supported_methods
        .iter()
        .any(|method| method.id == selected_method_id)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("Unsupported provider sign-in method '{selected_method_id}'"),
        ));
    }

    // Atomic single-use claim BEFORE any remote network call prevents concurrent clicks and races.
    let claimed = state
        .svc
        .secure_input()
        .claim_provider_login_start(&id, expected_inst.as_deref(), secure_input::now_ms())
        .map_err(super::map_service_error)?;
    secure_input::emit_requests_changed(&state.svc);

    let SecureInputConsumer::ProviderLogin {
        tab_id,
        provider_id: Some(provider_id),
        account: Some(expected_account),
        ..
    } = claimed.consumer.clone()
    else {
        let _ = state
            .svc
            .secure_input()
            .abort_claimed_provider_login_start_refused(
                &id,
                Some(&claimed.target_installation_id),
                "Only scoped remote provider-login requests with an explicit target account can be started",
                secure_input::now_ms(),
            );
        secure_input::emit_requests_changed(&state.svc);
        return Err((
            StatusCode::BAD_REQUEST,
            "Only scoped remote provider-login requests with an explicit target account can be started"
                .to_owned(),
        ));
    };

    let scope_body = serde_json::json!({
        "targetInstallationId": claimed.target_installation_id,
        "tabId": tab_id,
        "providerId": provider_id,
        "expectedAccount": expected_account,
        "expectedProfile": claimed.target_profile,
        "methodId": selected_method_id,
    });
    let reply = match crate::mesh_routes::relay::send_owner_peer_post(
        &state,
        &claimed.target_installation_id,
        "/api/secure-input/provider-login/start",
        scope_body,
        "Target machine refused owner-authorized provider sign-in start",
    )
    .await
    {
        Ok(reply) => reply,
        Err((status, message)) => {
            if is_definitive_prestart_refusal(status) {
                let _ = state
                    .svc
                    .secure_input()
                    .abort_claimed_provider_login_start_refused(
                        &id,
                        Some(&claimed.target_installation_id),
                        &message,
                        secure_input::now_ms(),
                    );
            } else {
                let _ = state
                    .svc
                    .secure_input()
                    .mark_claimed_provider_login_start_uncertain(
                        &id,
                        Some(&claimed.target_installation_id),
                        "Remote sign-in start outcome was uncertain; verify target machine and create a fresh request instead of retrying",
                        secure_input::now_ms(),
                    );
            }
            secure_input::emit_requests_changed(&state.svc);
            return Err((status, message));
        }
    };

    if !reply.ok {
        let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY);
        let message = reply
            .error
            .unwrap_or_else(|| "Target machine failed to start provider sign-in".to_owned());
        if is_definitive_prestart_refusal(status) {
            let _ = state
                .svc
                .secure_input()
                .abort_claimed_provider_login_start_refused(
                    &id,
                    Some(&claimed.target_installation_id),
                    &message,
                    secure_input::now_ms(),
                );
        } else {
            let _ = state
                .svc
                .secure_input()
                .mark_claimed_provider_login_start_uncertain(
                    &id,
                    Some(&claimed.target_installation_id),
                    "Remote sign-in start outcome was uncertain; verify target machine and create a fresh request instead of retrying",
                    secure_input::now_ms(),
                );
        }
        secure_input::emit_requests_changed(&state.svc);
        return Err((status, message));
    }

    let started: PeerStartProviderLoginReply = match reply
        .data
        .and_then(|data| serde_json::from_value(data).ok())
    {
        Some(parsed) => parsed,
        None => {
            let _ = state
                .svc
                .secure_input()
                .mark_claimed_provider_login_start_uncertain(
                    &id,
                    Some(&claimed.target_installation_id),
                    "Target machine returned a malformed provider sign-in start response",
                    secure_input::now_ms(),
                );
            secure_input::emit_requests_changed(&state.svc);
            return Err((
                StatusCode::BAD_GATEWAY,
                "Target machine returned a malformed provider sign-in start response".to_owned(),
            ));
        }
    };

    if started.already_authenticated {
        let completed = state
            .svc
            .secure_input()
            .complete_claimed_already_authenticated(
                &id,
                Some(&claimed.target_installation_id),
                ALREADY_AUTHENTICATED_DETAIL,
                secure_input::now_ms(),
            )
            .map_err(super::map_service_error)?;
        secure_input::emit_requests_changed(&state.svc);
        return Ok(super::no_store_json(completed));
    }

    let Some(binding) = started.binding else {
        let _ = state
            .svc
            .secure_input()
            .mark_claimed_provider_login_start_uncertain(
                &id,
                Some(&claimed.target_installation_id),
                "Target machine did not return a fresh provider sign-in binding",
                secure_input::now_ms(),
            );
        secure_input::emit_requests_changed(&state.svc);
        return Err((
            StatusCode::BAD_GATEWAY,
            "Target machine did not return a fresh provider sign-in binding".to_owned(),
        ));
    };

    if binding.provider_id != provider_id
        || binding.account != expected_account
        || binding.method_id.as_deref() != Some(selected_method_id.as_str())
    {
        let _ = state
            .svc
            .secure_input()
            .mark_claimed_provider_login_start_uncertain(
                &id,
                Some(&claimed.target_installation_id),
                "Target machine returned a mismatched provider sign-in binding",
                secure_input::now_ms(),
            );
        secure_input::emit_requests_changed(&state.svc);
        return Err((
            StatusCode::CONFLICT,
            "Target machine returned a mismatched provider sign-in binding".to_owned(),
        ));
    }

    let validated_action = match started.browser_action {
        Some(action) if action.provider_id == provider_id && action.account == binding.account => {
            match super::validate_verified_browser_action(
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
            ) {
                Ok(valid) => Some(valid),
                Err(_) => None,
            }
        }
        _ => None,
    };

    let bound = state
        .svc
        .secure_input()
        .finish_claimed_provider_login_start(
            &id,
            Some(&claimed.target_installation_id),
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

/// Owner-side (machine A): returns strictly status-only view to the creating peer B.
pub(super) async fn get_peer_assisted_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (peer_id, _, _, signed_agent_tab) = require_active_full_peer(&state, &headers)?;
    let now = secure_input::now_ms();
    super::browser_refresh::reconcile_stale_browser_actions(&state, now);
    let view = state.svc.secure_input().get(&id, now).ok_or_else(|| {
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

#[cfg(test)]
pub(super) mod tests;

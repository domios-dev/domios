//! REST endpoints for owner-submitted secure input requests.
//!
//! - `POST /api/secure-input/requests`: Local Owner or authorized local Tab creates a request.
//! - `GET  /api/secure-input/requests`: Local Owner lists pending/recent requests.
//! - `GET  /api/secure-input/requests/{id}`: Local Owner or creating Tab reads typed status only.
//! - `POST /api/secure-input/requests/{id}/submit`: Strictly Local Owner submits value once.
//! - `POST /api/secure-input/requests/{id}/cancel`: Local Owner or creating Tab cancels request.
//! - `POST /api/secure-input/requests/{id}/retry`: Local Owner opens a new field after a failure.
//! - `POST /api/secure-input/deliver`: Target machine accepts Local Owner or Full-access Peer
//!   with Owner origin and routes the value directly to its declared consumer.

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    routing::{get, post},
    Json, Router,
};
use codeterm_service_core::{
    mesh::types::{AccessLevel, RelayResponse},
    service::{
        agent_runtime::login::SecretString,
        secure_input::{
            self, ConsumerParseOptions, SecureInputBrowserAction, SecureInputConsumer,
            SecureInputCreateParams, SecureInputDeliveryPayload, SecureInputDeliveryResult,
            SecureInputError, SecureInputKind, SecureInputRequestView, SecureInputStatus,
        },
    },
};
use serde::Deserialize;

use crate::{
    auth::{authenticated_request, AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

mod assisted_login;
mod browser_refresh;

pub(crate) fn router_for(state: &AppState) -> Router<AppState> {
    let guard = browser_refresh::install_provider_login_change_hook(state);
    router().layer(axum::Extension(guard))
}

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/secure-input/requests",
            get(list_requests).post(create_request),
        )
        .route("/api/secure-input/requests/{id}", get(get_request))
        .route(
            "/api/secure-input/requests/{id}/browser-action/refresh",
            post(browser_refresh::refresh_browser_action_route),
        )
        .route(
            "/api/secure-input/requests/{id}/provider-login/start",
            post(assisted_login::authorize_provider_login_start),
        )
        .route(
            "/api/secure-input/requests/{id}/submit",
            post(submit_request),
        )
        .route(
            "/api/secure-input/requests/{id}/cancel",
            post(cancel_request),
        )
        .route("/api/secure-input/requests/{id}/retry", post(retry_request))
        .route("/api/secure-input/deliver", post(deliver_secret))
        .route(
            "/api/secure-input/provider-login/browser-action",
            post(fetch_pending_browser_action),
        )
        .route(
            "/api/secure-input/provider-login/notify-changed",
            post(browser_refresh::notify_provider_login_changed_route),
        )
        .route(
            "/api/secure-input/provider-login/start",
            post(assisted_login::start_owner_authorized_provider_login),
        )
        .route(
            "/api/secure-input/provider-login/assist",
            post(assisted_login::create_peer_assisted_login),
        )
        .route(
            "/api/secure-input/provider-login/assist/{id}",
            get(assisted_login::get_peer_assisted_login),
        )
        .route(
            "/api/secure-input/provider-login/assist/{id}/cancel",
            post(assisted_login::cancel_peer_assisted_login),
        )
        .route(
            "/api/secure-input/provider-login/assist/initiate",
            post(assisted_login::initiate_assisted_login),
        )
        .route(
            "/api/secure-input/provider-login/assist/status/{owner_peer}/{id}",
            get(assisted_login::poll_assisted_login_status),
        )
        .route(
            "/api/secure-input/provider-login/assist/cancel/{owner_peer}/{id}",
            post(assisted_login::cancel_assisted_login),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRequestBody {
    #[serde(default)]
    machine: Option<String>,
    target: String,
    kind: SecureInputKind,
    reason: String,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    provider_id: Option<String>,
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
    tab_id: Option<String>,
    #[serde(default)]
    method_id: Option<String>,
    #[serde(default)]
    ttl_secs: Option<u64>,
    #[serde(default)]
    browser_url: Option<String>,
    #[serde(default)]
    account_label: Option<String>,
    #[serde(default)]
    billing_mode: Option<String>,
    #[serde(default)]
    cli_auth_state: Option<String>,
    #[serde(default)]
    sdk_auth_state: Option<String>,
    #[serde(default)]
    entitlement_state: Option<String>,
    #[serde(default)]
    next_action: Option<String>,
    #[serde(default)]
    recovery_action: Option<String>,
    #[serde(default)]
    callback_supported: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrowserActionScopeBody {
    target_installation_id: String,
    tab_id: String,
    provider_id: String,
    #[serde(default)]
    account: Option<String>,
    login_id: String,
    nonce: String,
    epoch: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubmitRequestBody {
    value: SecretString,
    #[serde(default)]
    expected_installation_id: Option<String>,
    /// Owner's choice on `vault:<NAME>` cards; absent defaults to false (protected).
    #[serde(default)]
    allow_agent_access: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelRequestBody {
    #[serde(default)]
    reason: Option<String>,
}

pub(super) fn no_store_json<T: serde::Serialize>(value: T) -> (HeaderMap, Json<T>) {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (headers, Json(value))
}

pub(super) fn map_service_error(err: SecureInputError) -> (StatusCode, String) {
    let status = match err {
        SecureInputError::BadRequest(_) => StatusCode::BAD_REQUEST,
        SecureInputError::NotFound(_) => StatusCode::NOT_FOUND,
        SecureInputError::Forbidden(_) => StatusCode::FORBIDDEN,
        SecureInputError::Conflict(_) => StatusCode::CONFLICT,
        SecureInputError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, err.message().to_owned())
}

pub(super) fn require_local_owner(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, String)> {
    match authenticated_request(state, headers)? {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => Ok(()),
        _ => Err((
            StatusCode::FORBIDDEN,
            "Only the local human owner may perform this secure input operation".to_owned(),
        )),
    }
}

/// Returns `Ok(is_remote_delivery)` on valid Owner authority.
fn require_delivery_authority(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<bool, (StatusCode, String)> {
    match authenticated_request(state, headers)? {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => Ok(false),
        (
            CallerIdentity::Peer {
                access_level: AccessLevel::Full,
                ..
            },
            AuthenticatedOrigin::Owner,
        ) => Ok(true),
        _ => Err((
            StatusCode::FORBIDDEN,
            "Secure input delivery requires the local owner or a Full-access peer with Owner origin"
                .to_owned(),
        )),
    }
}

struct ResolvedTargetMachine {
    installation_id: String,
    machine_name: String,
    is_remote: bool,
}

fn resolve_target_machine(
    state: &AppState,
    requested_machine: Option<&str>,
) -> Result<ResolvedTargetMachine, (StatusCode, String)> {
    let (own_id, own_name, peer_name_collision) = {
        let mesh = state.mesh.lock();
        let status = mesh.status();
        let selector = requested_machine.map(str::trim).filter(|s| !s.is_empty());
        let collides_with_peer = selector.is_some_and(|sel| {
            mesh.paired_peers.values().any(|peer| {
                peer.instance_name.eq_ignore_ascii_case(sel)
                    || peer.instance_id.eq_ignore_ascii_case(sel)
            })
        });
        (status.instance_id, status.instance_name, collides_with_peer)
    };
    let selector = requested_machine.map(str::trim).filter(|s| !s.is_empty());

    let Some(selector) = selector else {
        return Ok(ResolvedTargetMachine {
            installation_id: own_id,
            machine_name: own_name,
            is_remote: false,
        });
    };
    if selector == own_id {
        return Ok(ResolvedTargetMachine {
            installation_id: own_id,
            machine_name: own_name,
            is_remote: false,
        });
    }
    if selector.eq_ignore_ascii_case("local") || selector.eq_ignore_ascii_case(&own_name) {
        if peer_name_collision {
            return Err((
                StatusCode::CONFLICT,
                format!(
                    "Target machine '{selector}' matches both the local host and a paired peer; specify the exact installation id"
                ),
            ));
        }
        return Ok(ResolvedTargetMachine {
            installation_id: own_id,
            machine_name: own_name,
            is_remote: false,
        });
    }

    let (peer_id, peer_name) =
        crate::mesh_routes::relay::resolve_secure_input_peer(state, selector)?;
    Ok(ResolvedTargetMachine {
        installation_id: peer_id,
        machine_name: peer_name,
        is_remote: true,
    })
}

pub(super) fn validate_tab_requester(
    state: &AppState,
    tab_id: &str,
    is_remote: bool,
    consumer: &SecureInputConsumer,
) -> Result<(), (StatusCode, String)> {
    let mux = state.svc.mux.read();
    let Some(tab) = mux.get_tab(tab_id) else {
        return Err((
            StatusCode::FORBIDDEN,
            "Requesting tab is no longer registered".to_owned(),
        ));
    };
    if tab.neighbor_authority.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "Neighbor tabs cannot create owner secure input requests".to_owned(),
        ));
    }
    if is_remote && tab.restorable_launch.execution_sandbox.is_some() {
        return Err((
            StatusCode::FORBIDDEN,
            "Sandboxed agent tabs cannot request secure input for remote machines".to_owned(),
        ));
    }
    if !is_remote {
        let target_tab = match consumer {
            SecureInputConsumer::ProviderLogin { tab_id, .. } => Some(tab_id.as_str()),
            SecureInputConsumer::ProviderKey { tab_id, .. } => tab_id.as_deref(),
            SecureInputConsumer::VaultSlot { .. } | SecureInputConsumer::PluginInput { .. } => None,
        };
        if let Some(target_tab) = target_tab {
            let allowed_cross_tab = tab_id == target_tab
                || codeterm_service_core::service::general_agent::identity::is_general_agent(tab)
                || (tab.role
                    == Some(codeterm_service_core::multiplexer::types::AgentRole::Manager)
                    && tab.role_profile.as_deref() == Some("orchestrator"));
            if !allowed_cross_tab {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Only the owning tab, General Agent, or Orchestrator may target another local tab for sign-in or provider key input"
                        .to_owned(),
                ));
            }
        }
    }
    Ok(())
}

fn map_plugin_input_refusal(
    refusal: codeterm_service_core::plugin::plugin_input::PluginInputRefusal,
) -> (StatusCode, String) {
    use codeterm_service_core::plugin::plugin_input::PluginInputRefusalCode::*;
    let status = match refusal.code {
        PluginNotFound => StatusCode::NOT_FOUND,
        PluginDisabled | PluginUntrusted | PluginSecretsGrantMissing => StatusCode::FORBIDDEN,
        PluginInputHandlerMissing | PluginInputReplayRefused => StatusCode::CONFLICT,
        PluginTargetInvalid
        | PluginSlotNotDeclared
        | PluginSlotKindMismatch
        | PluginVaultNameInvalid
        | PluginInputDeliveryFailed
        | PluginInputDeliveryUncertain => StatusCode::BAD_REQUEST,
    };
    let body = serde_json::json!({
        "code": refusal.code.as_str(),
        "error": refusal.message,
    })
    .to_string();
    (status, body)
}

#[derive(Default)]
pub(super) struct BrowserActionMeta {
    pub(super) account_label: Option<String>,
    pub(super) billing_mode: Option<String>,
    pub(super) cli_auth_state: Option<String>,
    pub(super) sdk_auth_state: Option<String>,
    pub(super) entitlement_state: Option<String>,
    pub(super) next_action: Option<String>,
    pub(super) recovery_action: Option<String>,
    pub(super) callback_supported: Option<bool>,
}

fn sanitize_optional_meta(value: Option<String>, max_chars: usize) -> Option<String> {
    value
        .map(|raw| secure_input::scrub_urls_from_text(&secure_input::sanitize_detail(&raw)))
        .map(|clean| clean.chars().take(max_chars).collect::<String>())
        .filter(|s| !s.is_empty())
}

pub(super) fn validate_verified_browser_action(
    state: &AppState,
    resolved_provider_id: Option<&str>,
    raw_url: &str,
    meta: BrowserActionMeta,
) -> Result<SecureInputBrowserAction, (StatusCode, String)> {
    let provider = resolved_provider_id
        .and_then(|id| state.svc.agent_registry.provider_arc(id))
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                "Provider sign-in destination could not be verified".to_owned(),
            )
        })?;
    let cli_login = provider.cli_login().ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            "Provider does not declare an official HTTPS sign-in destination".to_owned(),
        )
    })?;
    let (url, destination_host) =
        secure_input::validate_official_provider_login_url(raw_url, &cli_login.url_pattern)
            .map_err(|reason| (StatusCode::BAD_REQUEST, reason))?;

    Ok(SecureInputBrowserAction {
        url,
        destination_host,
        account_label: sanitize_optional_meta(meta.account_label, 128),
        billing_mode: sanitize_optional_meta(meta.billing_mode, 32),
        cli_auth_state: sanitize_optional_meta(meta.cli_auth_state, 32),
        sdk_auth_state: sanitize_optional_meta(meta.sdk_auth_state, 32),
        entitlement_state: sanitize_optional_meta(meta.entitlement_state, 32),
        next_action: sanitize_optional_meta(meta.next_action, 160),
        recovery_action: sanitize_optional_meta(meta.recovery_action, 200),
        callback_supported: Some(meta.callback_supported.unwrap_or(cli_login.code_input)),
    })
}

pub(super) async fn resolve_browser_action(
    state: &AppState,
    is_tab_requester: bool,
    target_installation_id: &str,
    is_remote: bool,
    consumer: &SecureInputConsumer,
    browser_url: Option<&str>,
    meta: BrowserActionMeta,
) -> Result<Option<SecureInputBrowserAction>, (StatusCode, String)> {
    let SecureInputConsumer::ProviderLogin {
        tab_id,
        provider_id,
        account,
        login_id,
        nonce,
        epoch,
        ..
    } = consumer
    else {
        if browser_url.is_some() {
            return Err((
                StatusCode::BAD_REQUEST,
                "Browser sign-in action is only valid for provider-login requests".to_owned(),
            ));
        }
        return Ok(None);
    };

    if is_tab_requester && browser_url.is_some() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Agents cannot supply redirect URLs; only verified host-captured provider sign-in URLs are allowed"
                .to_owned(),
        ));
    }

    if !is_tab_requester {
        if let Some(raw_url) = browser_url {
            let resolved_provider_id = provider_id.clone().or_else(|| {
                state
                    .svc
                    .mux
                    .read()
                    .get_tab(tab_id)
                    .and_then(|tab| tab.agent_type.clone())
            });
            return validate_verified_browser_action(
                state,
                resolved_provider_id.as_deref(),
                raw_url,
                meta,
            )
            .map(Some);
        }
    }

    if !is_remote {
        let Some(local) =
            codeterm_service_core::service::agent_runtime::login::pending_cli_browser_action(
                &state.svc,
                tab_id,
                provider_id.as_deref(),
                account.as_deref(),
                login_id.as_deref(),
                nonce.as_deref(),
                *epoch,
            )
        else {
            return Ok(None);
        };
        return validate_verified_browser_action(
            state,
            Some(local.provider_id.as_str()),
            &local.url,
            BrowserActionMeta {
                account_label: meta.account_label.or(local.account_label),
                billing_mode: meta.billing_mode.or(local.billing_mode),
                cli_auth_state: meta.cli_auth_state.or(local.cli_auth_state),
                sdk_auth_state: meta.sdk_auth_state.or(local.sdk_auth_state),
                entitlement_state: meta.entitlement_state.or(local.entitlement_state),
                next_action: meta.next_action,
                recovery_action: meta.recovery_action,
                callback_supported: meta.callback_supported.or(local.callback_supported),
            },
        )
        .map(Some);
    }

    // Remote target: retrieve verified browser action directly from the Full-access paired
    // peer using the owner daemon's signed Owner origin and exact pending scope, then
    // independently re-validate URL and metadata on the owner host.
    let (Some(pid), Some(lid), Some(n), Some(ep)) = (
        provider_id.as_deref(),
        login_id.as_deref(),
        nonce.as_deref(),
        *epoch,
    ) else {
        return Ok(None);
    };
    let scope = serde_json::json!({
        "targetInstallationId": target_installation_id,
        "tabId": tab_id,
        "providerId": pid,
        "account": account,
        "loginId": lid,
        "nonce": n,
        "epoch": ep,
    });
    let reply = match crate::mesh_routes::relay::fetch_owner_remote_browser_action(
        state,
        target_installation_id,
        scope,
    )
    .await
    {
        Ok(resp) => resp,
        Err((StatusCode::FORBIDDEN, reason)) => return Err((StatusCode::FORBIDDEN, reason)),
        Err((status, reason)) => {
            log::debug!(
                "[secure_input] remote owner browser-action lookup skipped: status={status} reason={reason}"
            );
            return Ok(None);
        }
    };
    if !reply.ok {
        if reply.status == StatusCode::FORBIDDEN.as_u16() {
            return Err((
                StatusCode::FORBIDDEN,
                reply
                    .error
                    .unwrap_or_else(|| "Remote peer denied owner browser-action lookup".to_owned()),
            ));
        }
        return Ok(None);
    }
    let Some(data) = reply.data else {
        return Ok(None);
    };
    let remote_action: codeterm_service_core::service::agent_runtime::login::PendingCliBrowserAction =
        serde_json::from_value(data).map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                "Remote peer returned malformed sign-in browser action metadata".to_owned(),
            )
        })?;
    if remote_action.provider_id != pid
        || account
            .as_deref()
            .is_some_and(|expected| expected != remote_action.account)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Remote peer returned sign-in metadata for a mismatched provider or account".to_owned(),
        ));
    }
    validate_verified_browser_action(
        state,
        Some(pid),
        &remote_action.url,
        BrowserActionMeta {
            account_label: remote_action.account_label.or(meta.account_label),
            billing_mode: remote_action.billing_mode.or(meta.billing_mode),
            cli_auth_state: remote_action.cli_auth_state.or(meta.cli_auth_state),
            sdk_auth_state: remote_action.sdk_auth_state.or(meta.sdk_auth_state),
            entitlement_state: remote_action.entitlement_state.or(meta.entitlement_state),
            next_action: meta.next_action,
            recovery_action: meta.recovery_action,
            callback_supported: remote_action.callback_supported.or(meta.callback_supported),
        },
    )
    .map(Some)
}

async fn fetch_pending_browser_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BrowserActionScopeBody>,
) -> Result<
    (
        HeaderMap,
        Json<codeterm_service_core::service::agent_runtime::login::PendingCliBrowserAction>,
    ),
    (StatusCode, String),
> {
    require_delivery_authority(&state, &headers)?;
    let own_id = state.mesh.lock().status().instance_id;
    if body.target_installation_id != own_id {
        return Err((
            StatusCode::CONFLICT,
            "Browser action request belongs to a different installation".to_owned(),
        ));
    }
    let action = codeterm_service_core::service::agent_runtime::login::pending_cli_browser_action(
        &state.svc,
        &body.tab_id,
        Some(body.provider_id.as_str()),
        body.account.as_deref(),
        Some(body.login_id.as_str()),
        Some(body.nonce.as_str()),
        Some(body.epoch),
    )
    .ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            "No matching pending provider sign-in for the exact binding".to_owned(),
        )
    })?;
    let provider = state
        .svc
        .agent_registry
        .provider_arc(&action.provider_id)
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                "Provider sign-in destination could not be verified".to_owned(),
            )
        })?;
    let cli_login = provider.cli_login().ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            "Provider does not declare an official HTTPS sign-in destination".to_owned(),
        )
    })?;
    secure_input::validate_official_provider_login_url(&action.url, &cli_login.url_pattern)
        .map_err(|reason| (StatusCode::BAD_REQUEST, reason))?;
    Ok(no_store_json(action))
}

async fn create_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateRequestBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let requester_tab_id = match authenticated_request(&state, &headers)? {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => None,
        (CallerIdentity::Tab(caller), _) => Some(caller.tab_id),
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                "Secure input requests may only be created locally by the owner or an authorized local agent tab"
                    .to_owned(),
            ));
        }
    };

    let consumer = SecureInputConsumer::parse_target(
        &body.target,
        ConsumerParseOptions {
            overwrite: body.overwrite,
            provider_id: body.provider_id,
            account: body.account,
            login_id: body.login_id,
            session_id: body.session_id,
            nonce: body.nonce,
            epoch: body.epoch,
            tab_id: body.tab_id,
            method_id: body.method_id,
        },
    )
    .map_err(|reason| {
        if body.target.trim().starts_with("plugin-input:") {
            map_plugin_input_refusal(
                codeterm_service_core::plugin::plugin_input::PluginInputRefusal::new(
                    codeterm_service_core::plugin::plugin_input::PluginInputRefusalCode::PluginTargetInvalid,
                    reason,
                ),
            )
        } else {
            (StatusCode::BAD_REQUEST, reason)
        }
    })?;

    let target_machine = resolve_target_machine(&state, body.machine.as_deref())?;
    if let Some(tab_id) = requester_tab_id.as_deref() {
        validate_tab_requester(&state, tab_id, target_machine.is_remote, &consumer)?;
    }

    let plugin_input = if !target_machine.is_remote {
        if let SecureInputConsumer::PluginInput { plugin_id, slot } = &consumer {
            Some(
                secure_input::resolve_local_plugin_input(&state.svc, plugin_id, slot, body.kind)
                    .map_err(map_plugin_input_refusal)?,
            )
        } else {
            None
        }
    } else {
        None
    };

    let browser_action = resolve_browser_action(
        &state,
        requester_tab_id.is_some(),
        &target_machine.installation_id,
        target_machine.is_remote,
        &consumer,
        body.browser_url.as_deref(),
        BrowserActionMeta {
            account_label: body.account_label,
            billing_mode: body.billing_mode,
            cli_auth_state: body.cli_auth_state,
            sdk_auth_state: body.sdk_auth_state,
            entitlement_state: body.entitlement_state,
            next_action: body.next_action,
            recovery_action: body.recovery_action,
            callback_supported: body.callback_supported,
        },
    )
    .await?;

    let vault_destination = match &consumer {
        SecureInputConsumer::VaultSlot { name, .. }
            if !target_machine.is_remote
                && !codeterm_service_core::startup::is_telegram_host_secret_slot(name) =>
        {
            let secrets_cfg = state.svc.configuration().integrations.secrets;
            state
                .svc
                .secure_input()
                .describe_vault_destination(&secrets_cfg)
        }
        _ => None,
    };

    let vault_access_managed_by_backend = !target_machine.is_remote
        && matches!(&consumer, SecureInputConsumer::VaultSlot { .. })
        && !secure_input::supports_vault_slot_agent_access(state.svc.secrets.read().await.id());
    let is_tab_requester = requester_tab_id.is_some();
    let view = state
        .svc
        .secure_input()
        .create(
            SecureInputCreateParams {
                target_installation_id: target_machine.installation_id,
                target_machine_name: target_machine.machine_name,
                is_remote: target_machine.is_remote,
                consumer,
                kind: body.kind,
                reason: body.reason,
                requester_tab_id,
                requester_peer_id: None,
                ttl_secs: body.ttl_secs,
                plugin_input,
                browser_action,
                target_profile: None,
                awaiting_owner_start: false,
                owner_start_methods: None,
                vault_destination,
                vault_access_managed_by_backend,
            },
            secure_input::now_ms(),
        )
        .map_err(map_service_error)?;

    secure_input::emit_requests_changed(&state.svc);
    let response_view = if is_tab_requester {
        view.redacted_for_requester()
    } else {
        view
    };
    Ok(no_store_json(response_view))
}

async fn list_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(HeaderMap, Json<serde_json::Value>), (StatusCode, String)> {
    require_local_owner(&state, &headers)?;
    let now = secure_input::now_ms();
    browser_refresh::reconcile_stale_browser_actions(&state, now);
    let requests = state.svc.secure_input().list(now);
    Ok(no_store_json(serde_json::json!({ "requests": requests })))
}

async fn get_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let caller = authenticated_request(&state, &headers)?;
    let now = secure_input::now_ms();
    if matches!(caller, (CallerIdentity::Local, AuthenticatedOrigin::Owner)) {
        browser_refresh::reconcile_stale_browser_actions(&state, now);
    }
    let view = state.svc.secure_input().get(&id, now).ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            format!("Secure input request '{id}' not found"),
        )
    })?;
    match caller {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => Ok(no_store_json(view)),
        (CallerIdentity::Tab(caller), _)
            if view.requester_peer_id.is_none()
                && view.requester_tab_id.as_deref() == Some(caller.tab_id.as_str()) =>
        {
            Ok(no_store_json(view.redacted_for_requester()))
        }
        _ => Err((
            StatusCode::FORBIDDEN,
            "Only the owner or the requesting tab may read this secure input request".to_owned(),
        )),
    }
}

async fn cancel_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<CancelRequestBody>>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    let (is_owner, requester_tab) = match authenticated_request(&state, &headers)? {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => (true, None),
        (CallerIdentity::Tab(caller), _) => (false, Some(caller.tab_id)),
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                "Only the owner or the requesting tab may cancel this secure input request"
                    .to_owned(),
            ));
        }
    };
    let detail = body.and_then(|Json(b)| b.reason);
    let view = state
        .svc
        .secure_input()
        .cancel(
            &id,
            requester_tab.as_deref(),
            is_owner,
            detail.as_deref(),
            secure_input::now_ms(),
        )
        .map_err(map_service_error)?;
    secure_input::emit_requests_changed(&state.svc);
    let response_view = if is_owner {
        view
    } else {
        view.redacted_for_requester()
    };
    Ok(no_store_json(response_view))
}

async fn retry_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    require_local_owner(&state, &headers)?;
    let view = state
        .svc
        .secure_input()
        .retry(&id, secure_input::now_ms())
        .map_err(map_service_error)?;
    secure_input::emit_requests_changed(&state.svc);
    Ok(no_store_json(view))
}

async fn submit_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<SubmitRequestBody>,
) -> Result<(HeaderMap, Json<SecureInputRequestView>), (StatusCode, String)> {
    require_local_owner(&state, &headers)?;
    if body.value.as_str().trim().is_empty()
        || body.value.as_str().len() > secure_input::MAX_VALUE_BYTES
        || body.value.as_str().contains('\0')
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Secret value must be non-empty, within size limits, and free of NUL bytes".to_owned(),
        ));
    }

    let now = secure_input::now_ms();
    let mut claimed = state
        .svc
        .secure_input()
        .claim_submission(&id, body.expected_installation_id.as_deref(), now)
        .map_err(map_service_error)?;
    // Publish `Submitting` state immediately so any concurrent UI refresh stays locked.
    secure_input::emit_requests_changed(&state.svc);

    let allow_agent_access = if claimed.allow_agent_access_toggle {
        body.allow_agent_access
    } else {
        claimed.default_agent_access
    };
    let delivery = if !claimed.is_remote {
        let own_id = state.mesh.lock().status().instance_id;
        secure_input::deliver_to_consumer(
            &state.svc,
            &own_id,
            false,
            SecureInputDeliveryPayload {
                request_id: claimed.request_id.clone(),
                target_installation_id: claimed.target_installation_id.clone(),
                consumer: claimed.consumer.clone(),
                kind: claimed.kind,
                expires_at_ms: claimed.expires_at_ms,
                value: body.value,
                allow_agent_access,
            },
            secure_input::now_ms(),
        )
        .await
    } else {
        submit_remote_delivery(&state, &headers, &claimed, body.value, allow_agent_access).await
    };

    let updated = state
        .svc
        .secure_input()
        .settle_submission_with_outcome(&id, &delivery)
        .unwrap_or_else(|| {
            claimed.status = delivery.status;
            claimed.reason_detail = delivery.reason.map(|r| secure_input::sanitize_detail(&r));
            claimed.refusal_code = delivery
                .refusal_code
                .map(|c| secure_input::sanitize_detail(&c));
            claimed.agent_usable = if delivery.status == SecureInputStatus::Delivered {
                delivery.agent_usable
            } else {
                None
            };
            claimed
        });
    secure_input::emit_requests_changed(&state.svc);
    Ok(no_store_json(updated))
}

async fn submit_remote_delivery(
    state: &AppState,
    headers: &HeaderMap,
    claimed: &SecureInputRequestView,
    value: SecretString,
    allow_agent_access: bool,
) -> SecureInputDeliveryResult {
    // Re-verify peer Full access and live traffic before transmitting any secret bytes.
    let authorized = {
        let mesh = state.mesh.lock();
        mesh.paired_peers
            .get(&claimed.target_installation_id)
            .is_some_and(|peer| {
                peer.access_level == AccessLevel::Full && mesh.traffic_open(&peer.instance_id)
            })
    };
    if !authorized {
        return SecureInputDeliveryResult::refused(
            "Target machine no longer has active Full access; nothing was sent",
        );
    }

    let is_vault = matches!(claimed.consumer, SecureInputConsumer::VaultSlot { .. });
    let mut payload_json = serde_json::json!({
        "requestId": claimed.request_id,
        "targetInstallationId": claimed.target_installation_id,
        "consumer": claimed.consumer,
        "kind": claimed.kind,
        "expiresAtMs": claimed.expires_at_ms,
        "value": value.as_str(),
    });
    // Only send `allowAgentAccess` when true so older peers with `deny_unknown_fields` accept
    // protected deliveries without an extra round-trip.
    if allow_agent_access && is_vault {
        if let Some(obj) = payload_json.as_object_mut() {
            obj.insert("allowAgentAccess".to_owned(), serde_json::Value::Bool(true));
        }
    }
    if !allow_agent_access || !is_vault {
        drop(value);
        let relay_result = crate::mesh_routes::relay::send_owner_secure_delivery(
            state,
            headers,
            &claimed.target_installation_id,
            &claimed.request_id,
            &mut payload_json,
        )
        .await;
        secure_input::zeroize_secure_input_json_value(&mut payload_json);
        let mut result = classify_remote_delivery_result(relay_result);
        if is_vault
            && result.status == SecureInputStatus::Delivered
            && result.agent_usable.is_none()
        {
            result.agent_usable = Some(false);
        }
        return result;
    }

    let relay_result = crate::mesh_routes::relay::send_owner_secure_delivery(
        state,
        headers,
        &claimed.target_installation_id,
        &claimed.request_id,
        &mut payload_json,
    )
    .await;
    secure_input::zeroize_secure_input_json_value(&mut payload_json);

    // An older peer with `deny_unknown_fields` rejects `allowAgentAccess` with HTTP 400 before
    // writing anything; fall back once without the field so it saves protected and tell the truth.
    let older_peer_rejected_field = matches!(
        &relay_result,
        Ok(resp) if resp.status == 400
            && resp
                .error
                .as_deref()
                .is_some_and(|msg| msg.contains("allowAgentAccess"))
    );
    if older_peer_rejected_field {
        let mut fallback_json = serde_json::json!({
            "requestId": claimed.request_id,
            "targetInstallationId": claimed.target_installation_id,
            "consumer": claimed.consumer,
            "kind": claimed.kind,
            "expiresAtMs": claimed.expires_at_ms,
            "value": value.as_str(),
        });
        drop(value);
        let fallback_relay = crate::mesh_routes::relay::send_owner_secure_delivery(
            state,
            headers,
            &claimed.target_installation_id,
            &claimed.request_id,
            &mut fallback_json,
        )
        .await;
        secure_input::zeroize_secure_input_json_value(&mut fallback_json);
        let mut result = classify_remote_delivery_result(fallback_relay);
        if result.status == SecureInputStatus::Delivered {
            result.agent_usable = Some(false);
            result.reason = Some(format!(
                "Saved on {}, which runs an older Domios version so the key stayed protected.",
                claimed.target_machine_name
            ));
        }
        return result;
    }

    drop(value);
    let mut result = classify_remote_delivery_result(relay_result);
    if result.status == SecureInputStatus::Delivered && result.agent_usable.is_none() {
        result.agent_usable = Some(false);
    }
    result
}

pub(crate) fn classify_remote_delivery_result(
    relay_result: Result<RelayResponse, RelayResponse>,
) -> SecureInputDeliveryResult {
    match relay_result {
        Ok(resp) if resp.ok => {
            if let Some(data) = resp.data {
                if let Ok(parsed) = serde_json::from_value::<SecureInputDeliveryResult>(data) {
                    return parsed;
                }
            }
            SecureInputDeliveryResult::delivered()
        }
        Ok(resp) => {
            let proven_unwritten = relay_response_bytes_written(&resp) == Some(false)
                || matches!(resp.status, 400 | 401 | 403 | 404);
            let reason = resp
                .error
                .unwrap_or_else(|| "Remote machine refused secure input delivery".to_owned());
            if proven_unwritten {
                SecureInputDeliveryResult::refused(reason)
            } else {
                SecureInputDeliveryResult::uncertain(reason)
            }
        }
        Err(resp) => {
            let proven_unwritten = relay_response_bytes_written(&resp) == Some(false);
            let reason = resp
                .error
                .unwrap_or_else(|| "Secure input delivery outcome was uncertain".to_owned());
            if proven_unwritten {
                SecureInputDeliveryResult::refused(reason)
            } else {
                SecureInputDeliveryResult::uncertain(reason)
            }
        }
    }
}

/// Extracts `data["error"]["bytes_written"]` as populated by `relay_failure()`.
/// Absent or `Some(true)` is never treated as "nothing written".
fn relay_response_bytes_written(resp: &RelayResponse) -> Option<bool> {
    resp.data
        .as_ref()?
        .pointer("/error/bytes_written")?
        .as_bool()
}

async fn deliver_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SecureInputDeliveryPayload>,
) -> Result<(HeaderMap, Json<SecureInputDeliveryResult>), (StatusCode, String)> {
    let is_remote = require_delivery_authority(&state, &headers)?;
    let own_id = state.mesh.lock().status().instance_id;
    let result = secure_input::deliver_to_consumer(
        &state.svc,
        &own_id,
        is_remote,
        payload,
        secure_input::now_ms(),
    )
    .await;
    Ok(no_store_json(result))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod vault_agent_access_tests;

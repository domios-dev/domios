use serde_json::{json, Value};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCliLoginBinding {
    pub provider_id: String,
    pub account: String,
    pub login_id: String,
    pub nonce: String,
    pub epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method_id: Option<String>,
}

pub(super) fn extract_login_binding(
    provider: &str,
    account: &str,
    nonce: Option<&str>,
    epoch: u64,
    state: &Value,
) -> Option<PendingCliLoginBinding> {
    let login = state.get("login")?;
    let login_id = login.get("loginId").and_then(Value::as_str)?.to_owned();
    let nonce = nonce.filter(|s| !s.is_empty())?.to_owned();
    let method_id = login
        .get("choice")
        .or_else(|| login.get("methodId"))
        .or_else(|| login.get("method"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some(PendingCliLoginBinding {
        provider_id: provider.to_owned(),
        account: account.to_owned(),
        login_id,
        nonce,
        epoch,
        method_id,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCliBrowserAction {
    pub url: String,
    pub provider_id: String,
    pub account: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_auth_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sdk_auth_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entitlement_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback_supported: Option<bool>,
}

pub(super) fn extract_browser_action(
    provider: &str,
    account: &str,
    state: &Value,
    url: String,
) -> PendingCliBrowserAction {
    let auth = state.get("authAuthority");
    PendingCliBrowserAction {
        url,
        provider_id: provider.to_owned(),
        account: account.to_owned(),
        account_label: auth
            .and_then(|a| a.get("accountLabel"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        billing_mode: auth
            .and_then(|a| a.get("billingMode"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        cli_auth_state: auth
            .and_then(|a| a.get("cliAuth"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        sdk_auth_state: auth
            .and_then(|a| a.get("sdkAuth"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        entitlement_state: auth
            .and_then(|a| a.get("entitlement"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        callback_supported: state.get("loginCodeInput").and_then(Value::as_bool),
    }
}

pub(super) fn validate_confirm_billing_choice<'a>(
    request: &'a super::LoginRequest,
) -> Result<&'a str, String> {
    if !request.owner_confirmed {
        return Err("Explicit owner confirmation is required for billing selection".into());
    }
    if request.api_key.is_some() || request.code.is_some() {
        return Err("Billing confirmation cannot carry credentials or codes".into());
    }
    if request.account.is_some()
        && request.method_id.is_some()
        && request.account != request.method_id
    {
        return Err("Conflicting billing confirmation selection".into());
    }
    request
        .account
        .as_deref()
        .or(request.method_id.as_deref())
        .ok_or_else(|| "Explicit billing method is required".into())
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct CliAuthObservation {
    pub(super) logged_in: bool,
    pub(super) account_label: Option<String>,
    pub(super) auth_method: Option<String>,
    pub(super) subscription_type: Option<String>,
    pub(super) config_directory: Option<String>,
}

fn is_canonical_billing_method(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "subscription"
            | "oauth"
            | "pro"
            | "max"
            | "team"
            | "console"
            | "api"
            | "api_key"
            | "apikey"
            | "sso"
            | "enterprise_sso"
    )
}

fn is_paid_billing_method(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "console" | "api" | "api_key" | "apikey"
    )
}

pub(super) fn normalize_observed_auth_method(
    provider: &dyn codeterm_plugin::provider::AgentProvider,
    raw: String,
) -> String {
    if is_canonical_billing_method(&raw) {
        return raw;
    }
    provider
        .cli_login()
        .and_then(|cap| cap.resolve_method_id(&raw).map(str::to_owned))
        .filter(|resolved| !is_paid_billing_method(resolved))
        .unwrap_or(raw)
}

pub(super) fn classify_billing_mode(obs: &CliAuthObservation) -> &'static str {
    let method = obs
        .auth_method
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(method.as_str(), "api" | "api_key" | "apikey" | "console") {
        return "api";
    }
    if matches!(method.as_str(), "sso" | "enterprise_sso") {
        return "sso";
    }
    if matches!(
        method.as_str(),
        "subscription" | "oauth" | "pro" | "max" | "team"
    ) || obs
        .subscription_type
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return "subscription";
    }
    "unknown"
}

pub(super) async fn confirm_billing_async(
    svc: &crate::service::ServiceContext,
    installation_id: Option<String>,
    provider: String,
    account: String,
    profile: Option<String>,
    selected_method: String,
    observed_mode: &'static str,
    expected_generation: u64,
) -> Result<String, String> {
    let svc = svc.clone();
    tokio::task::spawn_blocking(move || {
        crate::service::provider_accounts::confirm_billing_selection(
            &svc,
            crate::service::provider_accounts::BillingConfirmationRequest {
                installation_id: installation_id.as_deref(),
                provider: &provider,
                account: &account,
                profile: profile.as_deref(),
                selected_method: &selected_method,
                observed_mode,
                expected_generation,
            },
        )
    })
    .await
    .map_err(|err| format!("Billing confirmation task failed: {err}"))?
}

pub(super) async fn clear_billing_async(
    svc: &crate::service::ServiceContext,
    installation_id: Option<String>,
    provider: String,
    account: String,
    profile: Option<String>,
) -> Result<(), String> {
    let svc = svc.clone();
    tokio::task::spawn_blocking(move || {
        crate::service::provider_accounts::clear_confirmed_billing_method(
            &svc,
            installation_id.as_deref(),
            &provider,
            &account,
            profile.as_deref(),
        )
    })
    .await
    .map_err(|err| format!("Billing clear task failed: {err}"))?
}

#[cfg(test)]
pub(super) fn classify_auth_authority(
    obs: &CliAuthObservation,
    target_installation_id: Option<&str>,
    target_account: &str,
    confirmed_billing_method: Option<&str>,
    sdk_ready: bool,
    subscriber_approved: bool,
) -> Value {
    classify_auth_authority_for_scope(
        obs,
        target_installation_id,
        target_account,
        confirmed_billing_method,
        sdk_ready,
        subscriber_approved,
        false,
    )
}

pub(super) fn classify_auth_authority_for_scope(
    obs: &CliAuthObservation,
    target_installation_id: Option<&str>,
    target_account: &str,
    confirmed_billing_method: Option<&str>,
    sdk_ready: bool,
    subscriber_approved: bool,
    local_owner_subscription_eligible: bool,
) -> Value {
    let billing_mode = classify_billing_mode(obs);
    let cli_auth = if obs.logged_in {
        "authenticated"
    } else {
        "signed_out"
    };
    let sdk_auth = if sdk_ready || (billing_mode == "api" && obs.logged_in) {
        "authorized"
    } else {
        "missing"
    };
    build_host_auth_authority(
        obs.logged_in,
        obs.account_label.as_deref(),
        billing_mode,
        cli_auth,
        sdk_auth,
        target_installation_id,
        target_account,
        confirmed_billing_method,
        subscriber_approved,
        local_owner_subscription_eligible,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_host_auth_authority(
    logged_in: bool,
    account_label: Option<&str>,
    billing_mode: &'static str,
    cli_auth: &'static str,
    sdk_auth: &'static str,
    target_installation_id: Option<&str>,
    target_account: &str,
    confirmed_billing_method: Option<&str>,
    subscriber_approved: bool,
    local_owner_subscription_eligible: bool,
    plugin_reported_blocked: bool,
) -> Value {
    let subscription_allowed_here = subscriber_approved || local_owner_subscription_eligible;
    let subscriber_unapproved = billing_mode == "subscription" && !subscription_allowed_here;
    let seamless_local_owner_subscription = local_owner_subscription_eligible
        && logged_in
        && billing_mode == "subscription"
        && sdk_auth == "authorized"
        && matches!(confirmed_billing_method, None | Some("subscription"))
        && !plugin_reported_blocked;
    let billing_confirmation_required = logged_in
        && confirmed_billing_method.is_none()
        && !subscriber_unapproved
        && !(local_owner_subscription_eligible
            && billing_mode == "subscription"
            && !plugin_reported_blocked);
    let billing_mismatch = logged_in
        && billing_mode != "unknown"
        && confirmed_billing_method.is_some_and(|confirmed| confirmed != billing_mode);
    let entitlement =
        if billing_confirmation_required || billing_mismatch || plugin_reported_blocked {
            "blocked_unverified"
        } else if billing_mode == "api" && logged_in && confirmed_billing_method == Some("api") {
            "api_key_authorized"
        } else if billing_mode == "sso" && logged_in && confirmed_billing_method == Some("sso") {
            "verified"
        } else if billing_mode == "subscription" {
            if subscriber_approved && confirmed_billing_method == Some("subscription") {
                "verified"
            } else if seamless_local_owner_subscription {
                "not_required"
            } else if local_owner_subscription_eligible
                && logged_in
                && matches!(confirmed_billing_method, None | Some("subscription"))
                && sdk_auth != "authorized"
            {
                "unknown"
            } else {
                "blocked_unverified"
            }
        } else {
            "unknown"
        };
    let allowed_for_inference = logged_in
        && !billing_confirmation_required
        && !billing_mismatch
        && !plugin_reported_blocked
        && sdk_auth == "authorized"
        && ((billing_mode == "api" && entitlement == "api_key_authorized")
            || (billing_mode == "sso" && entitlement == "verified")
            || (billing_mode == "subscription"
                && ((subscriber_approved && entitlement == "verified")
                    || (seamless_local_owner_subscription && entitlement == "not_required"))));
    // Skip redundant CLI login whenever the selected installation/profile is already authenticated.
    let skip_login = logged_in;
    let recovery_action: Option<&'static str> = if billing_confirmation_required {
        Some("CLI is already signed in for this installation and profile; explicitly confirm the billing method without repeating sign-in.")
    } else if logged_in && billing_mismatch {
        Some("Selected billing method does not match the active account; update account setup or billing selection without repeating sign-in.")
    } else if logged_in && entitlement == "blocked_unverified" {
        Some("Subscriber SDK entitlement is unverified; wait for provider approval or switch explicitly to an approved Console API key.")
    } else if logged_in && sdk_auth == "missing" {
        Some("CLI sign-in is already active for this installation; configure SDK access without repeating sign-in.")
    } else if !logged_in {
        Some("Sign in through the approved provider flow.")
    } else {
        None
    };
    json!({
        "targetInstallationId": target_installation_id,
        "targetAccount": target_account,
        "accountLabel": account_label,
        "billingMode": billing_mode,
        "confirmedBillingMethod": confirmed_billing_method,
        "billingConfirmationRequired": billing_confirmation_required,
        "cliAuth": cli_auth,
        "sdkAuth": sdk_auth,
        "entitlement": entitlement,
        "skipLogin": skip_login,
        "allowedForInference": allowed_for_inference,
        "recoveryAction": recovery_action,
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UntrustedAuthAuthorityDetail {
    kind: String,
    version: u8,
    #[serde(default)]
    target_installation_id: Option<String>,
    #[serde(default)]
    target_account: Option<String>,
    #[serde(default)]
    account_label: Option<String>,
    #[serde(default)]
    billing_mode: Option<String>,
    #[serde(default)]
    confirmed_billing_method: Option<String>,
    #[serde(default)]
    billing_confirmation_required: Option<bool>,
    #[serde(default)]
    cli_auth: Option<String>,
    #[serde(default)]
    sdk_auth: Option<String>,
    #[serde(default)]
    entitlement: Option<String>,
    #[serde(default)]
    skip_login: Option<bool>,
    #[serde(default)]
    allowed_for_inference: Option<bool>,
}

fn sanitize_account_label(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains("://")
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '<' | '>' | '/' | '\\'))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn parse_strict_billing_mode(
    raw: Option<&str>,
    fallback: Option<codeterm_usage::contract::BillingMode>,
) -> Option<&'static str> {
    match raw {
        Some("subscription") => Some("subscription"),
        Some("api") => Some("api"),
        Some("sso") => Some("sso"),
        Some("unknown") | None => Some(match fallback {
            Some(codeterm_usage::contract::BillingMode::Subscription) => "subscription",
            Some(codeterm_usage::contract::BillingMode::Api) => "api",
            Some(codeterm_usage::contract::BillingMode::Unknown) | None => "unknown",
        }),
        Some(_) => None,
    }
}

fn parse_strict_cli_auth(raw: Option<&str>) -> Option<&'static str> {
    match raw {
        Some("authenticated") => Some("authenticated"),
        Some("signed_out") => Some("signed_out"),
        Some("unknown") | None => Some("unknown"),
        Some(_) => None,
    }
}

fn parse_strict_sdk_auth(raw: Option<&str>) -> Option<&'static str> {
    match raw {
        Some("authorized") => Some("authorized"),
        Some("missing") => Some("missing"),
        Some("unknown") | None => Some("unknown"),
        Some(_) => None,
    }
}

/// Validates an untrusted runtime `Auth.detail` payload against the tab's exact host session
/// identity and recomputes authority strictly from host-owned billing confirmation and approval.
pub(in crate::service::agent_runtime) fn parse_runtime_auth_authority(
    svc: &crate::service::ServiceContext,
    session: &crate::service::agent_runtime::engine::Session,
    auth_state: &codeterm_plugin::agent_runtime::RuntimeAuthState,
    billing_mode_event: Option<codeterm_usage::contract::BillingMode>,
    detail: Option<&str>,
) -> Option<Value> {
    let raw = detail?.trim();
    if !raw.starts_with('{') || raw.len() > 4096 {
        return None;
    }
    let parsed: UntrustedAuthAuthorityDetail = serde_json::from_str(raw).ok()?;
    validate_untrusted_auth_authority(svc, session, auth_state, billing_mode_event, parsed)
}

fn parse_runtime_auth_authority_value(
    svc: &crate::service::ServiceContext,
    session: &crate::service::agent_runtime::engine::Session,
    auth_state: &codeterm_plugin::agent_runtime::RuntimeAuthState,
    billing_mode_event: Option<codeterm_usage::contract::BillingMode>,
    value: Option<&Value>,
) -> Option<Value> {
    let raw = value?;
    let parsed: UntrustedAuthAuthorityDetail = serde_json::from_value(raw.clone()).ok()?;
    validate_untrusted_auth_authority(svc, session, auth_state, billing_mode_event, parsed)
}

fn validate_untrusted_auth_authority(
    svc: &crate::service::ServiceContext,
    session: &crate::service::agent_runtime::engine::Session,
    auth_state: &codeterm_plugin::agent_runtime::RuntimeAuthState,
    billing_mode_event: Option<codeterm_usage::contract::BillingMode>,
    parsed: UntrustedAuthAuthorityDetail,
) -> Option<Value> {
    if parsed.kind != "auth_authority" || parsed.version != 1 {
        return None;
    }
    let context = session.context.lock().clone();
    let account = session.account.lock().clone();
    let (profile, local_owner_subscription_eligible) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(&context.tab_id)?;
        if target.agent_type.as_deref() != Some(session.provider.as_str())
            || target.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
            || crate::service::provider_accounts::selected_account(target) != account
        {
            return None;
        }
        (
            crate::service::agent_runtime::launch_profile::of_tab(target),
            super::send_scope::tab_supports_local_owner_subscription(svc, target),
        )
    };
    let installation_id = crate::service::agent_runtime::login::local_installation_id(svc);
    if let Some(reported_inst) = parsed.target_installation_id.as_deref() {
        if installation_id.as_deref() != Some(reported_inst) {
            return None;
        }
    }
    if let Some(reported_account) = parsed.target_account.as_deref() {
        if reported_account != account {
            return None;
        }
    }
    let observed_cli_auth = parse_strict_cli_auth(parsed.cli_auth.as_deref())?;
    let observed_sdk_auth = parse_strict_sdk_auth(parsed.sdk_auth.as_deref())?;
    let billing_mode =
        parse_strict_billing_mode(parsed.billing_mode.as_deref(), billing_mode_event)?;
    // Validate optional entitlement/billing fields are well-formed enums; never grant authority from them.
    if let Some(ent) = parsed.entitlement.as_deref() {
        if !matches!(
            ent,
            "verified" | "blocked_unverified" | "api_key_authorized" | "not_required" | "unknown"
        ) {
            return None;
        }
    }
    if let Some(conf) = parsed.confirmed_billing_method.as_deref() {
        if !matches!(conf, "subscription" | "api" | "sso") {
            return None;
        }
    }
    let _ = (parsed.billing_confirmation_required, parsed.skip_login);
    let logged_in = matches!(
        auth_state,
        codeterm_plugin::agent_runtime::RuntimeAuthState::SignedIn
    ) && observed_cli_auth == "authenticated";
    let cli_auth = if logged_in {
        "authenticated"
    } else if matches!(
        auth_state,
        codeterm_plugin::agent_runtime::RuntimeAuthState::SignedOut
    ) || observed_cli_auth == "signed_out"
    {
        "signed_out"
    } else {
        "unknown"
    };
    // Preserve independent SDK readiness: never elevate SDK readiness from CLI sign-in alone.
    let sdk_auth = if observed_sdk_auth == "authorized" {
        "authorized"
    } else {
        "missing"
    };
    let confirmed_billing = crate::service::provider_accounts::confirmed_billing_method(
        svc,
        installation_id.as_deref(),
        &session.provider,
        &account,
        profile.as_deref(),
    );
    let account_label = sanitize_account_label(parsed.account_label.as_deref());
    // Fail closed if the runtime reported a restriction or stale/mismatched billing confirmation;
    // never allow a plugin to grant approval or override host-owned billing confirmation.
    let stale_plugin_confirmation = parsed
        .confirmed_billing_method
        .as_deref()
        .is_some_and(|reported| Some(reported) != confirmed_billing.as_deref());
    let plugin_reported_blocked = parsed.allowed_for_inference == Some(false)
        || parsed.entitlement.as_deref() == Some("blocked_unverified")
        || parsed.billing_confirmation_required == Some(true)
        || stale_plugin_confirmation;
    Some(build_host_auth_authority(
        logged_in,
        account_label.as_deref(),
        billing_mode,
        cli_auth,
        sdk_auth,
        installation_id.as_deref(),
        &account,
        confirmed_billing.as_deref(),
        false,
        local_owner_subscription_eligible,
        plugin_reported_blocked,
    ))
}

pub(in crate::service::agent_runtime) fn auth_authority_blocks_inference(
    authority: Option<&Value>,
) -> bool {
    let Some(auth) = authority else {
        return false;
    };
    if !auth
        .get("skipLogin")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return false;
    }
    if auth.get("allowedForInference").and_then(Value::as_bool) == Some(false) {
        return true;
    }
    auth.get("billingConfirmationRequired")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || auth.get("sdkAuth").and_then(Value::as_str) == Some("missing")
        || auth.get("entitlement").and_then(Value::as_str) == Some("blocked_unverified")
}

/// Classifies a pre-acceptance refusal strictly from the exact typed `RpcReply::Error` and
/// `RuntimeFailureCode::AuthenticationRequired` — independent of mutable session state or
/// notification order. Publishes the host-validated authority immediately when blocked.
pub(in crate::service::agent_runtime) fn classify_prewrite_auth_refusal(
    svc: &crate::service::ServiceContext,
    session: &crate::service::agent_runtime::engine::Session,
    reply: &codeterm_plugin::agent_runtime::RpcReply,
    code: codeterm_plugin::agent_runtime::RuntimeFailureCode,
    before_acceptance: bool,
    input_only: bool,
    observed: bool,
) -> Option<crate::service::agent_runtime::model::RuntimeFailure> {
    if !before_acceptance
        || input_only
        || observed
        || code != codeterm_plugin::agent_runtime::RuntimeFailureCode::AuthenticationRequired
    {
        return None;
    }
    let codeterm_plugin::agent_runtime::RpcReply::Error { error } = reply else {
        return None;
    };
    let authority = parse_runtime_auth_authority_value(
        svc,
        session,
        &codeterm_plugin::agent_runtime::RuntimeAuthState::SignedIn,
        None,
        error.data.as_ref(),
    )?;
    if !auth_authority_blocks_inference(Some(&authority)) {
        return None;
    }
    let tab_id = session.context.lock().tab_id.clone();
    {
        let mut login = session.login.lock();
        login.auth_authority = Some(authority);
        login.auth_authority_seq = login.auth_authority_seq.saturating_add(1);
    }
    crate::service::agent_runtime::engine::publish(svc, &tab_id, session);
    Some(
        crate::service::agent_runtime::model::RuntimeFailure::PrewriteRefused(
            crate::service::agent_runtime::capacity_retry::AUTH_AUTHORITY_BLOCKED_STOP_REASON
                .into(),
        ),
    )
}

#[derive(Clone, Copy)]
pub(in crate::service::agent_runtime) struct LiveRefreshScope<'a> {
    pub tab: &'a str,
    pub provider: &'a str,
    pub account: &'a str,
    pub profile: Option<&'a str>,
    pub nonce: Option<&'a str>,
    pub expected_epoch: u64,
}

pub(super) fn live_session_for_tab(
    tab: &str,
    provider: &str,
    account: &str,
    nonce: Option<&str>,
) -> Option<std::sync::Arc<crate::service::agent_runtime::engine::Session>> {
    let session = crate::service::agent_runtime::engine::for_tab(tab)?;
    let matches = session.provider == provider
        && *session.account.lock() == account
        && Some(session.context.lock().binding_nonce.as_str()) == nonce;
    matches.then_some(session)
}

fn verify_live_scope(
    svc: &crate::service::ServiceContext,
    session: &std::sync::Arc<crate::service::agent_runtime::engine::Session>,
    scope: &LiveRefreshScope<'_>,
    require_exact_epoch: bool,
) -> Result<(), String> {
    if let Some(current) = crate::service::agent_runtime::engine::for_tab(scope.tab) {
        if !std::sync::Arc::ptr_eq(&current, session) {
            return Err("Runtime session was replaced during recheck; try again.".into());
        }
    }
    crate::service::agent_runtime::engine::validate_binding(svc, session)
        .map_err(|_| "Tab runtime binding changed during recheck; try again.".to_owned())?;
    let context = session.context.lock().clone();
    let account = session.account.lock().clone();
    let profile = svc
        .mux
        .read()
        .get_tab(scope.tab)
        .and_then(crate::service::agent_runtime::launch_profile::of_tab);
    if session.provider != scope.provider
        || account != scope.account
        || profile.as_deref() != scope.profile
        || Some(context.binding_nonce.as_str()) != scope.nonce
        || (require_exact_epoch && context.epoch != scope.expected_epoch)
    {
        return Err("Tab session scope changed during recheck; try again.".into());
    }
    Ok(())
}

/// Refreshes a live runtime session's auth authority in place without sending any prompt.
/// Validates exact session/process/epoch/account/profile before and after awaits, rechecks idle
/// under the session gate, propagates busy/failure errors, and requires fresh authority evidence.
pub(in crate::service::agent_runtime) async fn refresh_live_session_authority(
    svc: &crate::service::ServiceContext,
    session: &std::sync::Arc<crate::service::agent_runtime::engine::Session>,
    scope: &LiveRefreshScope<'_>,
    cli_authority: &Value,
    force_respawn: bool,
) -> Result<(u64, Value), String> {
    verify_live_scope(svc, session, scope, true)?;
    let initial_process = session.process.lock().clone();
    let creds_changed =
        crate::service::agent_runtime::engine::credentials_changed(svc, session).await;
    verify_live_scope(svc, session, scope, true)?;
    let permit = tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| "Agent is busy; wait for the current operation to finish and recheck again.")?
        .map_err(|_| "Runtime session closed during recheck; try again.")?;
    verify_live_scope(svc, session, scope, true)?;
    let process_matches = match (&initial_process, session.process.lock().as_ref()) {
        (Some(expected), Some(current)) => std::sync::Arc::ptr_eq(expected, current),
        (None, None) => true,
        _ => false,
    };
    if !process_matches {
        return Err("Runtime process changed during recheck; try again.".into());
    }
    let busy =
        session.context.lock().active_turn_id.is_some() || !session.turn_requests.lock().is_empty();
    if busy {
        return Err(
            "Cannot recheck access while a turn is active; wait for it to finish and try again."
                .into(),
        );
    }
    let confirmed_changed = session
        .login
        .lock()
        .auth_authority
        .as_ref()
        .and_then(|auth| auth.get("confirmedBillingMethod"))
        != cli_authority.get("confirmedBillingMethod");
    let process_live = session
        .process
        .lock()
        .as_ref()
        .is_some_and(|p| p.ended.borrow().is_none());
    let should_respawn = force_respawn || confirmed_changed || creds_changed || !process_live;
    if should_respawn {
        let old_process = session.process.lock().take();
        if let Some(process) = old_process {
            let _ = crate::service::agent_runtime::client_bridge::cancel_all(
                svc, session, &process, true,
            )
            .await;
            let _ = process.finish().await;
        }
        *session.hook_state.lock() = Value::Null;
        {
            let mut login = session.login.lock();
            login.auth_authority = None;
            login.auth_authority_seq = 0;
        }
        session.initialization.reset();
        drop(permit);
        match crate::service::agent_runtime::engine::ensure(svc, scope.tab).await {
            Ok(ensured) => {
                if !std::sync::Arc::ptr_eq(&ensured, session) {
                    return Err("Runtime session was replaced during recheck; try again.".into());
                }
                verify_live_scope(svc, session, scope, false)?;
                let epoch = session.context.lock().epoch;
                if epoch <= scope.expected_epoch {
                    return Err(
                        "Runtime did not advance to a fresh session during recheck; try again."
                            .into(),
                    );
                }
                let (seq, fresh) = {
                    let login = session.login.lock();
                    (login.auth_authority_seq, login.auth_authority.clone())
                };
                if seq == 0 {
                    return Err(
                        "Runtime restarted without fresh account authority; try rechecking again."
                            .into(),
                    );
                }
                let fresh = fresh.ok_or_else(|| {
                    "Runtime restarted without verified account authority; try rechecking again."
                        .to_owned()
                })?;
                Ok((epoch, fresh))
            }
            Err(crate::service::agent_runtime::model::RuntimeFailure::SignInRequired)
                if cli_authority.get("cliAuth").and_then(Value::as_str) == Some("signed_out") =>
            {
                verify_live_scope(svc, session, scope, false)?;
                let epoch = session.context.lock().epoch;
                {
                    let mut login = session.login.lock();
                    login.auth_authority = Some(cli_authority.clone());
                    login.auth_authority_seq = login.auth_authority_seq.saturating_add(1);
                }
                crate::service::agent_runtime::engine::publish(svc, scope.tab, session);
                Ok((epoch, cli_authority.clone()))
            }
            Err(err) => Err(format!("Could not refresh runtime to verify access: {err}")),
        }
    } else {
        let process = session
            .process
            .lock()
            .clone()
            .filter(|p| p.ended.borrow().is_none())
            .ok_or_else(|| "Runtime process ended during recheck; try again.".to_owned())?;
        let thread_id = session.context.lock().thread_id.clone();
        let seq_before = session.login.lock().auth_authority_seq;
        crate::service::agent_runtime::engine::run(
            svc,
            &session.provider,
            session,
            &process,
            codeterm_plugin::agent_runtime::RuntimeOperation::Control {
                thread_id,
                action: "auth".into(),
                value: Value::Null,
            },
        )
        .await
        .map_err(|err| format!("Could not verify SDK access: {err}"))?;
        verify_live_scope(svc, session, scope, true)?;
        if !session
            .process
            .lock()
            .as_ref()
            .is_some_and(|cur| std::sync::Arc::ptr_eq(cur, &process))
        {
            return Err("Runtime process changed during recheck; try again.".into());
        }
        let (seq_after, fresh) = {
            let login = session.login.lock();
            (login.auth_authority_seq, login.auth_authority.clone())
        };
        if seq_after <= seq_before {
            return Err(
                "Runtime did not report fresh account authority; try rechecking again.".into(),
            );
        }
        let fresh = fresh.ok_or_else(|| {
            "Runtime did not report verified account authority; try rechecking again.".to_owned()
        })?;
        drop(permit);
        crate::service::agent_runtime::engine::publish(svc, scope.tab, session);
        Ok((scope.expected_epoch, fresh))
    }
}

pub(super) fn expected_non_code_binding(
    svc: &crate::service::ServiceContext,
    tab: &str,
    provider_id: &str,
    account: &str,
    session_id: Option<&str>,
    nonce: Option<&str>,
    job_bindings: (
        Option<crate::service::agent_runtime::login::LoginBinding>,
        Option<crate::service::agent_runtime::login::LoginBinding>,
    ),
) -> crate::service::agent_runtime::login::LoginBinding {
    if let Some(pending) = job_bindings.0 {
        return pending;
    }
    if let Some(session) = live_session_for_tab(tab, provider_id, account, nonce) {
        return crate::service::agent_runtime::login::session_login_binding(svc, tab, &session);
    }
    if let Some(job) = job_bindings.1 {
        return job;
    }
    crate::service::agent_runtime::login::build_login_binding(
        svc,
        tab,
        provider_id,
        Some(account),
        session_id,
        nonce.unwrap_or(""),
        0,
    )
}

pub(super) fn mark_login_expired(state: &mut Value) {
    if let Some(login) = state.get_mut("login").and_then(Value::as_object_mut) {
        login.insert("status".into(), json!("failed"));
        login.insert(
            "error".into(),
            json!("Sign-in expired. Cancel it and try again."),
        );
        for field in ["url", "userCode", "instructions", "codeInput"] {
            login.remove(field);
        }
    }
}

pub(super) fn project_job_state(state: &Value, expires_at_ms: Option<u64>, now: u64) -> Value {
    let mut snapshot = state.clone();
    if state["login"]["status"] == "pending" && expires_at_ms.is_some_and(|expiry| expiry <= now) {
        mark_login_expired(&mut snapshot);
    }
    snapshot
}

pub(super) fn validate_code_submission_status(
    record: Option<&crate::service::agent_runtime::login::CodeSubmissionRecord>,
) -> Result<(), String> {
    use crate::service::agent_runtime::login::CodeSubmissionStatus;
    match record.map(|entry| &entry.status) {
        None => Ok(()),
        Some(CodeSubmissionStatus::Uncertain) => Err(
            "Previous sign-in code delivery is uncertain and cannot be replayed. Cancel and start a new sign-in."
                .into(),
        ),
        Some(
            CodeSubmissionStatus::Submitted
            | CodeSubmissionStatus::Accepted
            | CodeSubmissionStatus::Completed,
        ) => Err(
            "A sign-in code was already submitted for this flow. Wait for completion or cancel and start a new sign-in."
                .into(),
        ),
        Some(CodeSubmissionStatus::Failed) => {
            Err("This sign-in flow failed. Cancel and start a new sign-in.".into())
        }
    }
}

pub(super) fn empty_cli_login_show(
    svc: &crate::service::ServiceContext,
    tab: &str,
    provider: &dyn codeterm_plugin::provider::AgentProvider,
    cap: &codeterm_plugin::provider::CliLoginCapability,
    account: &str,
    nonce: Option<&str>,
    session_id: Option<&str>,
) -> Value {
    let binding = crate::service::agent_runtime::login::build_login_binding(
        svc,
        tab,
        provider.id(),
        Some(account),
        session_id,
        nonce.unwrap_or(""),
        0,
    );
    let mut snapshot = base_cli_login_state(provider, cap, false, 0);
    snapshot["auth"] = json!("unknown");
    snapshot["loginBinding"] = serde_json::to_value(&binding).unwrap_or(Value::Null);
    json!({"login": null, "state": snapshot, "loginBinding": binding})
}

pub(super) async fn probe_auth_observation(
    provider: std::sync::Arc<dyn codeterm_plugin::provider::AgentProvider>,
) -> Result<CliAuthObservation, String> {
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        let probe = provider
            .auth_status_probe()
            .ok_or("Provider has no authentication status probe")?;
        let binary = provider
            .cli_binary()
            .ok_or("Provider has no authentication binary")?;
        let install_dirs =
            provider.cli_install_dirs(crate::agent::provider::current_platform_tag());
        let record =
            crate::service::provider_signals_probe::capture_in(binary, &install_dirs, &probe)
                .ok_or("Authentication status could not be verified")?;
        let status = provider
            .parse_auth_status(&record)
            .ok_or("Provider returned an invalid authentication status")?;
        let account_label = provider
            .account_identity(Some(&record))
            .ok()
            .flatten()
            .map(|id| id.label);
        Ok(CliAuthObservation {
            logged_in: status.logged_in,
            account_label,
            auth_method: status
                .auth_method
                .map(|raw| normalize_observed_auth_method(provider.as_ref(), raw)),
            subscription_type: status.subscription_type,
            config_directory: status.config_directory,
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(str::to_string)
}

pub(super) fn base_cli_login_state(
    provider: &dyn codeterm_plugin::provider::AgentProvider,
    cap: &codeterm_plugin::provider::CliLoginCapability,
    signed_in: bool,
    epoch: u64,
) -> Value {
    json!({
        "state": if signed_in { "loaded" } else { "loginPending" },
        "epoch": epoch,
        "auth": if signed_in { "signedIn" } else { "signedOut" },
        "loginCodeInput": cap.code_input,
        "loginMethods": ["browser"],
        "loginProviderName": provider.display_name(),
        "loginChoices": cap
            .methods
            .iter()
            .map(|method| json!({"id": method.id, "label": method.label}))
            .collect::<Vec<_>>()
    })
}

pub(in super::super) async fn probe_authenticated(
    svc: &crate::service::ServiceContext,
    tab: &str,
    provider: Option<&str>,
    expected_account: Option<&str>,
    expected_profile: Option<&str>,
) -> Result<bool, String> {
    let (actual_account, actual_profile) = super::tab_scope(svc, tab)?;
    if expected_account.is_some_and(|exp| exp != actual_account) {
        return Err("Target tab account binding does not match requested account".into());
    }
    if expected_profile.is_some_and(|exp| actual_profile.as_deref() != Some(exp)) {
        return Err("Target tab profile binding does not match requested profile".into());
    }
    let provider_arc = super::provider_for(svc, tab, provider)?;
    let owner = svc.clone();
    let target = tab.to_owned();
    let requested = provider.map(str::to_owned);
    let inv = codeterm_plugin::js_runtime::spawn_blocking(move || {
        super::invocation(&owner, &target, requested.as_deref())
    })
    .await
    .map_err(|err| err.to_string())??;
    let obs =
        codeterm_plugin::provider_account::scope(inv, probe_auth_observation(provider_arc)).await?;
    if super::tab_scope(svc, tab)? != (actual_account, actual_profile) {
        return Err("Sign-in tab binding changed during authentication probe".into());
    }
    Ok(obs.logged_in)
}

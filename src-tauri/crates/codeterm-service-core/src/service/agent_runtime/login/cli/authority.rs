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

pub(super) fn classify_auth_authority(
    obs: &CliAuthObservation,
    target_installation_id: Option<&str>,
    target_account: &str,
    confirmed_billing_method: Option<&str>,
    sdk_ready: bool,
    subscriber_approved: bool,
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
    let billing_confirmation_required = obs.logged_in && confirmed_billing_method.is_none();
    let entitlement = if billing_confirmation_required {
        "blocked_unverified"
    } else if billing_mode == "api" && obs.logged_in && confirmed_billing_method == Some("api") {
        "api_key_authorized"
    } else if billing_mode == "sso" && obs.logged_in && confirmed_billing_method == Some("sso") {
        "verified"
    } else if billing_mode == "subscription" {
        if subscriber_approved && confirmed_billing_method == Some("subscription") {
            "verified"
        } else {
            "blocked_unverified"
        }
    } else {
        "unknown"
    };
    // Skip redundant CLI login whenever the selected installation/profile is already authenticated.
    let skip_login = obs.logged_in;
    let recovery_action: Option<&'static str> = if billing_confirmation_required {
        Some("CLI is already signed in for this installation and profile; explicitly confirm the billing method without repeating sign-in.")
    } else if obs.logged_in && entitlement == "blocked_unverified" {
        Some("Subscriber SDK entitlement is unverified; wait for provider approval or switch explicitly to an approved Console API key.")
    } else if obs.logged_in && sdk_auth == "missing" {
        Some("CLI sign-in is already active for this installation; configure SDK access without repeating sign-in.")
    } else if !obs.logged_in {
        Some("Sign in through the approved provider flow.")
    } else {
        None
    };
    json!({
        "targetInstallationId": target_installation_id,
        "targetAccount": target_account,
        "accountLabel": obs.account_label,
        "billingMode": billing_mode,
        "confirmedBillingMethod": confirmed_billing_method,
        "billingConfirmationRequired": billing_confirmation_required,
        "cliAuth": cli_auth,
        "sdkAuth": sdk_auth,
        "entitlement": entitlement,
        "skipLogin": skip_login,
        "recoveryAction": recovery_action,
    })
}

pub(super) fn project_job_state(state: &Value, expires_at_ms: Option<u64>, now: u64) -> Value {
    let mut snapshot = state.clone();
    if state["login"]["status"] == "pending" && expires_at_ms.is_some_and(|expiry| expiry <= now) {
        if let Some(login) = snapshot.get_mut("login").and_then(Value::as_object_mut) {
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
    snapshot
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

use serde_json::{json, Value};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct CliAuthObservation {
    pub(super) logged_in: bool,
    pub(super) account_label: Option<String>,
    pub(super) auth_method: Option<String>,
    pub(super) subscription_type: Option<String>,
    pub(super) config_directory: Option<String>,
}

fn classify_billing_mode(obs: &CliAuthObservation) -> &'static str {
    let method = obs
        .auth_method
        .as_deref()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if matches!(method.as_str(), "api_key" | "apikey" | "console") {
        return "api";
    }
    if obs
        .subscription_type
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        || matches!(method.as_str(), "claudeai" | "oauth" | "subscription" | "sso")
    {
        return "subscription";
    }
    "unknown"
}

pub(super) fn classify_auth_authority(
    obs: &CliAuthObservation,
    target_installation_id: Option<&str>,
    target_account: &str,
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
    let entitlement = if billing_mode == "api" && obs.logged_in {
        "api_key_authorized"
    } else if billing_mode == "subscription" {
        if subscriber_approved {
            "verified"
        } else {
            "blocked_unverified"
        }
    } else {
        "unknown"
    };
    // Skip redundant CLI login whenever the selected installation/profile is already authenticated.
    let skip_login = obs.logged_in;
    let recovery_action: Option<&'static str> = if obs.logged_in && entitlement == "blocked_unverified"
    {
        Some("Claude subscriber SDK entitlement is unverified; wait for provider approval or switch explicitly to an approved Console API key.")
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
        "cliAuth": cli_auth,
        "sdkAuth": sdk_auth,
        "entitlement": entitlement,
        "skipLogin": skip_login,
        "recoveryAction": recovery_action,
    })
}

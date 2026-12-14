//! Which account a conversation already uses, and whether the current sign-in is still that account.

use crate::service::agent_runtime::login::LoginState;
use serde_json::{json, Value};

const IDENTITY_FIELDS: [&str; 5] = [
    "targetInstallationId",
    "targetAccount",
    "accountLabel",
    "billingMode",
    "apiProvider",
];

pub(super) fn text<'a>(authority: &'a Value, field: &str) -> Option<&'a str> {
    authority.get(field).and_then(Value::as_str)
}

pub(in crate::service::agent_runtime) fn usable(authority: &Value) -> bool {
    text(authority, "cliAuth") == Some("authenticated")
        && text(authority, "sdkAuth") == Some("authorized")
        && authority
            .get("allowedForInference")
            .and_then(Value::as_bool)
            == Some(true)
}

pub(super) fn same_account(left: &Value, right: &Value) -> bool {
    IDENTITY_FIELDS
        .iter()
        .all(|field| text(left, field) == text(right, field))
}

/// Paid for outside a subscription, so reaching it without a choice would cost money.
pub(super) fn separately_paid(authority: &Value) -> bool {
    matches!(text(authority, "billingMode"), Some("api" | "sso"))
        || text(authority, "apiProvider").is_some()
}

pub(super) fn name(authority: &Value) -> String {
    let access = match text(authority, "apiProvider") {
        Some("bedrock") => "Amazon Bedrock",
        Some("vertex") => "Google Vertex AI",
        Some("foundry") => "Microsoft Foundry",
        Some("anthropicAws") => "Claude on AWS",
        Some("anthropicGoogleCloud") => "Claude on Google Cloud",
        Some("mantle") => "Mantle",
        Some(_) => "a gateway",
        None => match text(authority, "billingMode") {
            Some("api") => "an API key",
            Some("sso") => "an organization sign-in",
            Some("subscription") => "a subscription",
            _ => "another sign-in",
        },
    };
    match text(authority, "accountLabel") {
        Some(label) if separately_paid(authority) => format!("{label} with {access}"),
        Some(label) => label.to_owned(),
        None => access.to_owned(),
    }
}

/// The account in use and the one signed in now, when they differ.
pub(super) fn change(login: &LoginState) -> Option<(String, String)> {
    let accepted = login.initial_auth_authority.as_ref()?;
    let current = login.auth_authority.as_ref()?;
    (usable(accepted) && usable(current) && !same_account(accepted, current))
        .then(|| (name(accepted), name(current)))
}

/// `before_restart` stands in until the new agent names an account, so a restart cannot lose it.
pub(in crate::service::agent_runtime) fn project(
    login: &LoginState,
    before_restart: Option<Value>,
) -> Value {
    json!({
        "accepted": login.initial_auth_authority.clone().or(before_restart),
        "change": change(login).map(|(from, to)| json!({"from": from, "to": to})),
    })
}

/// Keeps the first account a conversation used. Only a choice made in Domios replaces it: another
/// account slot, or a billing method the owner confirmed.
pub(in crate::service::agent_runtime) fn observe(login: &mut LoginState, authority: &Value) {
    if !usable(authority) {
        return;
    }
    let replace = login
        .initial_auth_authority
        .as_ref()
        .is_none_or(|accepted| {
            !usable(accepted)
                || text(accepted, "targetAccount") != text(authority, "targetAccount")
                || text(accepted, "targetInstallationId") != text(authority, "targetInstallationId")
                || chose_billing(accepted, authority)
        });
    if replace {
        login.initial_auth_authority = Some(authority.clone());
    }
}

fn chose_billing(accepted: &Value, authority: &Value) -> bool {
    let confirmed = text(authority, "confirmedBillingMethod");
    let paid_for_as = if text(authority, "apiProvider").is_some() {
        Some("api")
    } else {
        text(authority, "billingMode")
    };
    confirmed.is_some()
        && confirmed != text(accepted, "confirmedBillingMethod")
        && confirmed == paid_for_as
        && (text(accepted, "billingMode") != text(authority, "billingMode")
            || text(accepted, "apiProvider") != text(authority, "apiProvider"))
}

/// Ends a lost sign-in once the same account is back.
pub(in crate::service::agent_runtime) fn settle_lost(login: &mut LoginState) {
    let back = match (&login.initial_auth_authority, &login.auth_authority) {
        (Some(accepted), Some(current)) => usable(current) && same_account(accepted, current),
        _ => false,
    };
    if back {
        login.lost_subscription_scope = None;
        login.temporary_subscription_scope = None;
    }
}

#[cfg(test)]
mod tests;

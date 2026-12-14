//! Which account a conversation already uses, and whether the current sign-in is still that account.

use crate::service::agent_runtime::login::LoginState;
use serde_json::{json, Value};

const IDENTITY_FIELDS: [&str; 7] = [
    "targetInstallationId",
    "targetAccount",
    "accountLabel",
    "organization",
    "credentialFingerprint",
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

/// How this access is paid for; a cloud or gateway counts as separately paid use.
pub(super) fn paid_as(authority: &Value) -> Option<&str> {
    if text(authority, "apiProvider").is_some() {
        return Some("api");
    }
    text(authority, "billingMode").filter(|mode| *mode != "unknown")
}

/// Paid for outside a subscription, so reaching it without a choice would cost money.
pub(super) fn separately_paid(authority: &Value) -> bool {
    matches!(paid_as(authority), Some("api" | "sso"))
}

/// Names one exact account without revealing it, so a choice cannot land on another one.
pub(super) fn id(authority: &Value) -> String {
    use sha2::Digest;
    let fields = IDENTITY_FIELDS.map(|field| text(authority, field));
    let digest = sha2::Sha256::digest(json!(fields).to_string().as_bytes());
    digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(super) fn name(authority: &Value) -> String {
    let access = match text(authority, "apiProvider") {
        Some("bedrock") => "Amazon Bedrock",
        Some("vertex") => "Google Vertex AI",
        Some("foundry") => "Microsoft Foundry",
        Some("anthropicAws") => "Anthropic on AWS",
        Some("anthropicGoogleCloud") => "Anthropic on Google Cloud",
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

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub(super) struct Change {
    pub from: String,
    pub to: String,
    /// The account signed in now.
    pub id: String,
}

/// The account in use and the one signed in now, when they differ.
pub(super) fn change(login: &LoginState) -> Option<Change> {
    let accepted = login.initial_auth_authority.as_ref()?;
    let current = login.auth_authority.as_ref()?;
    if !usable(accepted) || !usable(current) || same_account(accepted, current) {
        return None;
    }
    let (mut from, mut to) = (name(accepted), name(current));
    if from == to {
        for (shown, authority) in [(&mut from, accepted), (&mut to, current)] {
            if let Some(organization) = text(authority, "organization") {
                *shown = format!("{shown} in {organization}");
            }
        }
    }
    if from == to {
        to = match text(current, "accountLabel") {
            Some(_) => format!("{to} with other access"),
            None => format!("another one ({to})"),
        };
    }
    Some(Change {
        from,
        to,
        id: id(current),
    })
}

pub(in crate::service::agent_runtime) fn project(login: &LoginState) -> Value {
    json!({ "change": change(login) })
}

/// The account to remember with the conversation, so sleep, a fork or a restart keeps it.
pub(in crate::service::agent_runtime) fn remembered(login: &LoginState) -> Option<Value> {
    login.initial_auth_authority.clone().filter(usable)
}

/// Keeps the first account a conversation used. Only a choice made in this tab replaces it: another
/// account slot, or the billing answer the owner just gave here.
pub(in crate::service::agent_runtime) fn observe(login: &mut LoginState, authority: &Value) {
    if !usable(authority) {
        return;
    }
    let chosen = login
        .chosen_billing
        .take_if(|chosen| text(authority, "confirmedBillingMethod") == Some(chosen.as_str()))
        .is_some_and(|chosen| paid_as(authority) == Some(chosen.as_str()));
    let replace = login
        .initial_auth_authority
        .as_ref()
        .is_none_or(|accepted| {
            !usable(accepted)
                || text(accepted, "targetAccount") != text(authority, "targetAccount")
                || text(accepted, "targetInstallationId") != text(authority, "targetInstallationId")
                || (chosen && same_person(accepted, authority))
        });
    if replace {
        login.initial_auth_authority = Some(authority.clone());
    }
}

/// A billing answer says how to pay, not that another person's account is fine.
fn same_person(accepted: &Value, authority: &Value) -> bool {
    match (
        text(accepted, "accountLabel"),
        text(authority, "accountLabel"),
    ) {
        (Some(before), Some(now)) => {
            before == now && text(accepted, "organization") == text(authority, "organization")
        }
        _ => true,
    }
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

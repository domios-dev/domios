use super::authority::auth_authority_blocks_inference;
use crate::{
    multiplexer::types::Tab,
    service::{
        agent_runtime::{
            engine::{self, Session},
            launch_profile,
            login::local_installation_id,
            model::RuntimeFailure,
        },
        provider_accounts::{confirmed_billing_method, selected_account},
        ServiceContext,
    },
};
use serde_json::{json, Value};

pub(crate) const OWNER_SUBSCRIPTION_SCOPE: &str = "owner";
pub(crate) const NO_SUBSCRIPTION_SCOPE: &str = "none";
pub(crate) const AUTH_REFUSED_BEFORE_WRITE: &str = "runtime_auth_refused: ";

mod refresh;
pub(super) use refresh::{
    commit_credential_login, credential_login_start, finish_credential_login,
};
pub(in crate::service::agent_runtime) use refresh::{
    probe_reply_authority, recheck_send_access, verify_send_auth_authority,
};

const NOT_OWNER_TAB: &str =
    "This tab works for a Neighbor, so it cannot use the owner's subscription.";
const NOT_OWNER_WORK: &str =
    "This message does not come from the owner of this computer, so it cannot use their subscription.";

pub(crate) fn provider_supports_local_owner_subscription(
    svc: &ServiceContext,
    provider_id: &str,
) -> bool {
    svc.agent_registry
        .with_provider(provider_id, |provider| {
            provider
                .agent_runtime()
                .and_then(|cap| cap.sdk_runtime)
                .is_some_and(|sdk| sdk.native_local_owner_subscription)
        })
        .unwrap_or(false)
}

fn provider_uses_sdk_runtime(svc: &ServiceContext, provider_id: &str) -> bool {
    svc.agent_registry
        .with_provider(provider_id, |provider| {
            provider
                .agent_runtime()
                .and_then(|cap| cap.sdk_runtime)
                .is_some()
        })
        .unwrap_or(false)
}

/// Every tab that works for the owner may run on the owner's native CLI sign-in; a Neighbor's may not.
pub(crate) fn tab_supports_local_owner_subscription(svc: &ServiceContext, tab: &Tab) -> bool {
    tab.neighbor_authority.is_none()
        && tab
            .agent_type
            .as_deref()
            .is_some_and(|provider| provider_supports_local_owner_subscription(svc, provider))
}

pub(crate) fn tab_id_supports_local_owner_subscription(svc: &ServiceContext, tab_id: &str) -> bool {
    svc.mux
        .read()
        .get_tab(tab_id)
        .is_some_and(|tab| tab_supports_local_owner_subscription(svc, tab))
}

pub(crate) fn subscription_scope_for_tab(svc: &ServiceContext, tab: &Tab) -> &'static str {
    if tab_supports_local_owner_subscription(svc, tab) {
        OWNER_SUBSCRIPTION_SCOPE
    } else {
        NO_SUBSCRIPTION_SCOPE
    }
}

pub(crate) fn auth_refusal_message(authority: &Value) -> String {
    if let Some(action) = authority
        .get("recoveryAction")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        return action.to_owned();
    }
    if authority
        .get("billingConfirmationRequired")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return "Confirm how this account is billed before sending.".into();
    }
    if authority.get("billingMode").and_then(Value::as_str) == Some("subscription") {
        return "Subscription access is unavailable for this scope.".into();
    }
    "Message was not sent because account access is currently blocked.".into()
}

fn refusal_before_write(reason: impl AsRef<str>) -> String {
    format!("{AUTH_REFUSED_BEFORE_WRITE}{}", reason.as_ref())
}

/// Host preflight before admitting a `/api/tabs/{id}/chat-send` turn.
/// Rejects blocked, stale or mismatched account access before reservation.
pub fn preflight_chat_send_auth_authority(
    svc: &ServiceContext,
    tab_id: &str,
) -> Result<(), String> {
    let snapshot = {
        let mux = svc.mux.read();
        let Some(tab) = mux.get_tab(tab_id) else {
            return Ok(());
        };
        let Some(provider_id) = tab.agent_type.clone() else {
            return Ok(());
        };
        let account = selected_account(tab).to_owned();
        let profile = launch_profile::of_tab(tab);
        let eligible = tab_supports_local_owner_subscription(svc, tab);
        let authority = tab
            .agent_runtime_state
            .as_ref()
            .and_then(|state| state.get("authAuthority"))
            .cloned();
        let live_bound = engine::for_tab(tab_id).is_some();
        (
            provider_id,
            account,
            profile,
            eligible,
            authority,
            live_bound,
            tab.restored_from_snapshot,
        )
    };
    let (provider_id, account, profile, eligible, authority, live_bound, restored) = snapshot;
    if !provider_uses_sdk_runtime(svc, &provider_id) {
        return Ok(());
    }
    // Restored tabs without a live runtime yet will verify readiness when the runtime launches.
    if restored && !live_bound && authority.is_none() {
        return Ok(());
    }
    let installation_id = local_installation_id(svc);
    let confirmed = confirmed_billing_method(
        svc,
        installation_id.as_deref(),
        &provider_id,
        &account,
        profile.as_deref(),
    );
    if let Some(auth) = authority.as_ref() {
        if auth_authority_blocks_inference(Some(auth)) {
            return Err(refusal_before_write(auth_refusal_message(auth)));
        }
        if auth
            .get("targetAccount")
            .and_then(Value::as_str)
            .is_some_and(|reported| reported != account)
            || auth
                .get("targetInstallationId")
                .and_then(Value::as_str)
                .is_some_and(|reported| installation_id.as_deref() != Some(reported))
        {
            return Err(refusal_before_write(
                "Account scope changed since readiness was checked; recheck account access before sending.",
            ));
        }
        let billing_mode = auth.get("billingMode").and_then(Value::as_str);
        let auth_confirmed = auth.get("confirmedBillingMethod").and_then(Value::as_str);
        if billing_mode == Some("subscription") {
            if !eligible {
                return Err(refusal_before_write(NOT_OWNER_TAB));
            }
            if !matches!(confirmed.as_deref(), None | Some("subscription")) {
                return Err(refusal_before_write(
                    "Confirmed billing method conflicts with the active subscription account; update billing selection or recheck account access.",
                ));
            }
            if auth_confirmed != confirmed.as_deref() {
                return Err(refusal_before_write(
                    "Account billing state changed since readiness was checked; recheck account access before sending.",
                ));
            }
            let live_ready = auth.get("cliAuth").and_then(Value::as_str) == Some("authenticated")
                && auth.get("sdkAuth").and_then(Value::as_str) == Some("authorized")
                && auth.get("allowedForInference").and_then(Value::as_bool) == Some(true)
                && matches!(
                    auth.get("entitlement").and_then(Value::as_str),
                    Some("not_required" | "verified")
                );
            if !live_ready {
                return Err(refusal_before_write(auth_refusal_message(auth)));
            }
        } else if matches!(billing_mode, Some("api" | "sso")) {
            if confirmed.as_deref() != billing_mode || auth_confirmed != confirmed.as_deref() {
                return Err(refusal_before_write(
                    "Confirmed billing method no longer matches the active account; recheck account access.",
                ));
            }
        } else {
            return Err(refusal_before_write(
                "Account billing mode is unknown or unverified; recheck account access before sending.",
            ));
        }
    } else if provider_supports_local_owner_subscription(svc, &provider_id)
        && confirmed.as_deref() == Some("subscription")
        && !eligible
    {
        return Err(refusal_before_write(NOT_OWNER_TAB));
    }
    Ok(())
}

/// Synchronous pre-write scope and authority verification for `PrewriteGuard` and `SubmitTurn`
/// stamping. Returns the host-computed `expectedScope` payload for SDK runtimes.
pub(in crate::service::agent_runtime) fn verify_send_auth_authority_sync(
    svc: &ServiceContext,
    session: &Session,
    owner_work: bool,
) -> Result<Option<Value>, RuntimeFailure> {
    if session.login.lock().lost_subscription_scope.is_some() {
        return Err(refresh::subscription_login_required());
    }
    verify_send_auth_scope(svc, session, owner_work, None)
}

fn verify_send_auth_scope(
    svc: &ServiceContext,
    session: &Session,
    owner_work: bool,
    original: Option<&Value>,
) -> Result<Option<Value>, RuntimeFailure> {
    if !provider_uses_sdk_runtime(svc, &session.provider) {
        return Ok(None);
    }
    let context = session.context.lock().clone();
    let account = session.account.lock().clone();
    let authority = original
        .cloned()
        .or_else(|| session.login.lock().auth_authority.clone());
    let (profile, eligible) = {
        let mux = svc.mux.read();
        let target = mux
            .get_tab(&context.tab_id)
            .ok_or(RuntimeFailure::Superseded)?;
        if target.agent_type.as_deref() != Some(session.provider.as_str())
            || target.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
            || selected_account(target) != account
        {
            return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                "Tab account or runtime binding changed before write; recheck account access.",
            )));
        }
        (
            launch_profile::of_tab(target),
            tab_supports_local_owner_subscription(svc, target),
        )
    };
    let installation_id = local_installation_id(svc);
    let confirmed = confirmed_billing_method(
        svc,
        installation_id.as_deref(),
        &session.provider,
        &account,
        profile.as_deref(),
    );
    let scope = if eligible {
        OWNER_SUBSCRIPTION_SCOPE
    } else {
        NO_SUBSCRIPTION_SCOPE
    };
    let not_owner = if !eligible {
        Some(NOT_OWNER_TAB)
    } else {
        (!owner_work).then_some(NOT_OWNER_WORK)
    };
    if let Some(auth) = authority.as_ref() {
        if auth_authority_blocks_inference(Some(auth)) {
            return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                auth_refusal_message(auth),
            )));
        }
        if auth
            .get("targetAccount")
            .and_then(Value::as_str)
            .is_some_and(|reported| reported != account)
            || auth
                .get("targetInstallationId")
                .and_then(Value::as_str)
                .is_some_and(|reported| installation_id.as_deref() != Some(reported))
        {
            return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                "Account scope changed since readiness was checked; recheck account access.",
            )));
        }
        let billing_mode = auth.get("billingMode").and_then(Value::as_str);
        let auth_confirmed = auth.get("confirmedBillingMethod").and_then(Value::as_str);
        if billing_mode == Some("subscription") {
            if let Some(reason) = not_owner {
                #[cfg(debug_assertions)]
                log::debug!(
                    "[sub-origin] stage=verify_send_auth_sync refused=origin_or_tab eligible={eligible} owner_work={owner_work}"
                );
                return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                    reason,
                )));
            }
            if !matches!(confirmed.as_deref(), None | Some("subscription")) {
                return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                    "Confirmed billing method conflicts with the active subscription account; update billing selection or recheck account access.",
                )));
            }
            if auth_confirmed != confirmed.as_deref() {
                return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                    "Account billing state changed since readiness was checked; recheck account access before sending.",
                )));
            }
            let live_ready = auth.get("cliAuth").and_then(Value::as_str) == Some("authenticated")
                && auth.get("sdkAuth").and_then(Value::as_str) == Some("authorized")
                && auth.get("allowedForInference").and_then(Value::as_bool) == Some(true)
                && matches!(
                    auth.get("entitlement").and_then(Value::as_str),
                    Some("not_required" | "verified")
                );
            if !live_ready {
                return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                    auth_refusal_message(auth),
                )));
            }
        } else if matches!(billing_mode, Some("api" | "sso")) {
            if confirmed.as_deref() != billing_mode || auth_confirmed != confirmed.as_deref() {
                return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                    "Confirmed billing method no longer matches the active account; recheck account access.",
                )));
            }
        } else {
            return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                "Account billing mode is unknown or unverified; recheck account access before sending.",
            )));
        }
    } else if provider_supports_local_owner_subscription(svc, &session.provider)
        && confirmed.as_deref() == Some("subscription")
    {
        if let Some(reason) = not_owner {
            return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                reason,
            )));
        }
    }
    Ok(Some(json!({
        "installationId": installation_id,
        "accountId": account,
        "launchProfile": profile,
        "selectedBillingMethod": confirmed,
        "subscriptionScope": scope,
    })))
}

#[cfg(test)]
mod tests;

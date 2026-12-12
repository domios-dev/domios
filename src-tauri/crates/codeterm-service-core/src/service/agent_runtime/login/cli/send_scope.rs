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
        delivery_error::DeliveryError,
        provider_accounts::{confirmed_billing_method, selected_account},
        ServiceContext,
    },
};
use serde_json::{json, Value};

pub(crate) const LOCAL_OWNER_GENERAL_SCOPE: &str = "local_owner_general";
pub(crate) const NO_SUBSCRIPTION_SCOPE: &str = "none";
pub(crate) const DIRECT_LOCAL_OWNER_ORIGIN: &str = "direct_local_owner";
pub(crate) const AUTH_REFUSED_BEFORE_WRITE: &str = "runtime_auth_refused: ";

const SIGN_IN_CONTEXT_DESCRIPTION: &str = "domios:provider-account-sign-in";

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

/// Only the local owner's own General tab on a capability-declaring SDK runtime
/// may run native CLI subscription readiness without a separate distribution approval.
pub(crate) fn tab_supports_local_owner_subscription(svc: &ServiceContext, tab: &Tab) -> bool {
    let Some(provider_id) = tab.agent_type.as_deref() else {
        return false;
    };
    provider_supports_local_owner_subscription(svc, provider_id)
        && crate::service::general_agent::is_general_agent(tab)
        && !tab.id.starts_with("mesh:")
        && tab.team_id.is_none()
        && tab.parent_tab_id.is_none()
        && tab.ownership.is_none()
        && tab.remote_origin_peer_id.is_none()
        && tab.neighbor_authority.is_none()
        && tab.watcher.is_none()
        && tab.managed.is_none()
        && tab.worker_id.is_none()
        && !tab.hidden
        && tab.description.as_deref() != Some(SIGN_IN_CONTEXT_DESCRIPTION)
}

pub(crate) fn tab_id_supports_local_owner_subscription(svc: &ServiceContext, tab_id: &str) -> bool {
    svc.mux
        .read()
        .get_tab(tab_id)
        .is_some_and(|tab| tab_supports_local_owner_subscription(svc, tab))
}

pub(crate) fn subscription_scope_for_tab(svc: &ServiceContext, tab: &Tab) -> &'static str {
    if tab_supports_local_owner_subscription(svc, tab) {
        LOCAL_OWNER_GENERAL_SCOPE
    } else {
        NO_SUBSCRIPTION_SCOPE
    }
}

pub(crate) fn session_requires_direct_local_owner(svc: &ServiceContext, session: &Session) -> bool {
    if !provider_supports_local_owner_subscription(svc, &session.provider) {
        return false;
    }
    let authority = session.login.lock().auth_authority.clone();
    if authority
        .as_ref()
        .and_then(|auth| auth.get("billingMode"))
        .and_then(Value::as_str)
        == Some("subscription")
    {
        return true;
    }
    let tab_id = session.context.lock().tab_id.clone();
    let account = session.account.lock().clone();
    let profile = svc
        .mux
        .read()
        .get_tab(&tab_id)
        .and_then(launch_profile::of_tab);
    let installation_id = local_installation_id(svc);
    confirmed_billing_method(
        svc,
        installation_id.as_deref(),
        &session.provider,
        &account,
        profile.as_deref(),
    )
    .as_deref()
        == Some("subscription")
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
/// Rejects blocked, stale, mismatched, or non-owner subscription sends before reservation.
pub fn preflight_chat_send_auth_authority(
    svc: &ServiceContext,
    tab_id: &str,
    direct_local_owner: bool,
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
                return Err(refusal_before_write(
                    "Native subscription turns are only permitted in a direct local General tab.",
                ));
            }
            if !direct_local_owner {
                return Err(refusal_before_write(
                    "Native subscription turns require a direct local owner send from General.",
                ));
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
    {
        if !eligible {
            return Err(refusal_before_write(
                "Native subscription turns are only permitted in a direct local General tab.",
            ));
        }
        if !direct_local_owner {
            return Err(refusal_before_write(
                "Native subscription turns require a direct local owner send from General.",
            ));
        }
    }
    Ok(())
}

/// Synchronous pre-write scope and authority verification for `PrewriteGuard` and `SubmitTurn`
/// stamping. Returns the host-computed `expectedScope` payload for SDK runtimes.
pub(in crate::service::agent_runtime) fn verify_send_auth_authority_sync(
    svc: &ServiceContext,
    session: &Session,
    direct_local_owner: bool,
) -> Result<Option<Value>, RuntimeFailure> {
    if !provider_uses_sdk_runtime(svc, &session.provider) {
        return Ok(None);
    }
    let context = session.context.lock().clone();
    let account = session.account.lock().clone();
    let authority = session.login.lock().auth_authority.clone();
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
        LOCAL_OWNER_GENERAL_SCOPE
    } else {
        NO_SUBSCRIPTION_SCOPE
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
            if !eligible || !direct_local_owner {
                #[cfg(debug_assertions)]
                log::debug!(
                    "[sub-origin] stage=verify_send_auth_sync refused=origin_or_tab eligible={eligible} direct_local_owner={direct_local_owner}"
                );
                return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                    "Native subscription turns require a direct local owner send in General.",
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
        && (!eligible || !direct_local_owner)
    {
        return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
            "Native subscription turns require a direct local owner send in General.",
        )));
    }
    Ok(Some(json!({
        "installationId": installation_id,
        "accountId": account,
        "launchProfile": profile,
        "selectedBillingMethod": confirmed,
        "subscriptionScope": scope,
    })))
}

/// Async pre-submit check called in `transport::submit_loaded` before binding any RPC handoff.
/// Also checks filesystem metadata credential stamp (without reading credential contents).
pub(in crate::service::agent_runtime) async fn verify_send_auth_authority(
    svc: &ServiceContext,
    session: &Session,
    direct_local_owner: bool,
) -> Result<(), DeliveryError> {
    let tab = session.context.lock().tab_id.clone();
    match verify_send_auth_authority_sync(svc, session, direct_local_owner) {
        Ok(None) => return Ok(()),
        Ok(Some(_)) => {}
        Err(RuntimeFailure::PrewriteRefused(detail)) => {
            return Err(DeliveryError::TabBusyRefused { tab, detail });
        }
        Err(other) => {
            return Err(DeliveryError::TabBusyRefused {
                tab,
                detail: format!("runtime_preflight_before_write: {other}"),
            });
        }
    }
    if engine::credentials_changed(svc, session).await {
        return Err(DeliveryError::TabBusyRefused {
            tab,
            detail: refusal_before_write(
                "Account credentials changed since this session started; recheck account access before sending.",
            ),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests;

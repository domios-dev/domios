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
        messenger::WorkOrigin,
        provider_accounts::{billing_answer, selected_account},
        ServiceContext,
    },
};
use billing_choice::confirmed_for;
use serde_json::{json, Value};

pub(crate) const OWNER_SUBSCRIPTION_SCOPE: &str = "owner";
pub(crate) const NO_SUBSCRIPTION_SCOPE: &str = "none";
pub(crate) const AUTH_REFUSED_BEFORE_WRITE: &str = "runtime_auth_refused: ";

pub(in crate::service::agent_runtime) mod billing_choice;
pub(in crate::service::agent_runtime) mod identity;
mod refresh;
pub(in crate::service::agent_runtime) use refresh::{
    accept_account, probe_reply_authority, recheck_send_access, verify_send_auth_authority,
};
pub(super) use refresh::{
    commit_credential_login, credential_login_start, finish_credential_login,
};

const NOT_OWNER_TAB: &str = "This tab works for a Neighbor, so it cannot use the owner's account.";
const NOT_OWNER_WORK: &str =
    "This message comes from a Neighbor, so it cannot use the owner's account.";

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
    "Message was not sent because account access is currently blocked.".into()
}

fn refusal_before_write(reason: impl AsRef<str>) -> String {
    format!("{AUTH_REFUSED_BEFORE_WRITE}{}", reason.as_ref())
}

const COULD_NOT_CHECK: &str =
    "access_temporary: Couldn't check the account. Domios tries again by itself.";

/// The agent could not read the account, which says nothing about the account itself.
pub(super) fn unchecked_refusal() -> RuntimeFailure {
    RuntimeFailure::PrewriteRefused(refusal_before_write(COULD_NOT_CHECK))
}

/// Why this account may not serve the work now. `not_owner` is set when the work is not the owner's;
/// such work may use only access the owner confirmed, and never a subscription.
fn account_refusal(
    auth: &Value,
    account: &str,
    installation_id: Option<&str>,
    confirmed: Option<&str>,
    not_owner: Option<&str>,
) -> Option<String> {
    if identity::text(auth, "targetAccount").is_some_and(|reported| reported != account)
        || identity::text(auth, "targetInstallationId")
            .is_some_and(|reported| installation_id != Some(reported))
    {
        return Some("The account for this tab changed. Check the account again.".into());
    }
    let billing_mode = identity::text(auth, "billingMode");
    let unchecked = identity::text(auth, "cliAuth").is_none_or(|state| state == "unknown");
    if unchecked && (not_owner.is_none() || matches!(confirmed, Some("api" | "sso"))) {
        return Some(COULD_NOT_CHECK.into());
    }
    if let Some(reason) = not_owner {
        if billing_mode == Some("subscription") || confirmed.is_none() || confirmed != billing_mode
        {
            return Some(reason.to_owned());
        }
    }
    if identity::text(auth, "confirmedBillingMethod") != confirmed {
        return Some(
            "The billing choice for this account changed. Check the account again.".into(),
        );
    }
    let paid_as = identity::paid_as(auth);
    let changed = confirmed.is_some() && paid_as.is_some() && confirmed != paid_as;
    (changed || auth_authority_blocks_inference(Some(auth)) || !identity::usable(auth))
        .then(|| auth_refusal_message(auth))
}

/// A sign-in the running agent has to check again before anything can be decided from it.
fn needs_check(auth: &Value) -> bool {
    identity::text(auth, "cliAuth") != Some("authenticated")
        || identity::text(auth, "sdkAuth") != Some("authorized")
}

const UNCONFIRMED_PAID: &str = "This work comes from another computer with limited access. The owner must first confirm that it may use separately paid access.";

fn unconfirmed_paid(auth: &Value, confirmed: Option<&str>) -> bool {
    identity::separately_paid(auth) && confirmed != identity::paid_as(auth)
}

/// Whether a computer without full access started this tab.
fn started_by_limited_peer(svc: &ServiceContext, tab_id: &str) -> bool {
    let Some(peer) = svc
        .mux
        .read()
        .get_tab(tab_id)
        .and_then(|tab| tab.ownership.as_ref())
        .map(|owner| owner.peer_id.clone())
        .filter(|peer| !peer.is_empty())
    else {
        return false;
    };
    svc.try_ext::<crate::MeshStateHandle>().is_some_and(|mesh| {
        !mesh
            .lock()
            .paired_peers
            .get(&peer)
            .is_some_and(|peer| matches!(peer.access_level, crate::mesh::types::AccessLevel::Full))
    })
}

/// Work from a peer without full access may cost money only after the owner confirmed that access.
/// Starts a sleeping agent first, because only the running one knows its account.
pub async fn refuse_unconfirmed_paid_access(
    svc: &ServiceContext,
    tab_id: &str,
) -> Result<(), String> {
    let provider = svc
        .mux
        .read()
        .get_tab(tab_id)
        .and_then(|tab| tab.agent_type.clone());
    let Some(provider) = provider.filter(|id| provider_uses_sdk_runtime(svc, id)) else {
        return Ok(());
    };
    let unchecked = || refusal_before_write(COULD_NOT_CHECK);
    let running = engine::for_tab(tab_id).filter(|session| {
        let login = session.login.lock();
        login
            .auth_authority
            .as_ref()
            .is_some_and(|auth| !needs_check(auth))
    });
    let session = match running {
        Some(session) => session,
        None => {
            let (owner, target) = (svc.clone(), tab_id.to_owned());
            crate::async_runtime::spawn_blocking(move || owner.wake_frozen_tab(&target))
                .await
                .map_err(|_| unchecked())??;
            engine::ensure(svc, tab_id).await.map_err(|_| unchecked())?
        }
    };
    refresh::check_now(svc, tab_id, &session).await?;
    let auth = session.login.lock().auth_authority.clone();
    let auth = auth
        .filter(|auth| !needs_check(auth))
        .ok_or_else(unchecked)?;
    let account = session.account.lock().clone();
    let profile = svc
        .mux
        .read()
        .get_tab(tab_id)
        .and_then(launch_profile::of_tab);
    let answer = billing_answer(
        svc,
        local_installation_id(svc).as_deref(),
        &provider,
        &account,
        profile.as_deref(),
    );
    if unconfirmed_paid(
        &auth,
        confirmed_for(answer.as_ref(), Some(&auth)).as_deref(),
    ) {
        return Err(refusal_before_write(UNCONFIRMED_PAID));
    }
    Ok(())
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
    let answer = billing_answer(
        svc,
        installation_id.as_deref(),
        &provider_id,
        &account,
        profile.as_deref(),
    );
    let confirmed = confirmed_for(answer.as_ref(), authority.as_ref());
    if let Some(auth) = authority.as_ref() {
        // The running agent checks these again before anything is written.
        let chosen_since =
            live_bound && identity::text(auth, "confirmedBillingMethod") != confirmed.as_deref();
        if eligible && (needs_check(auth) || chosen_since) {
            return Ok(());
        }
        if let Some(reason) = account_refusal(
            auth,
            &account,
            installation_id.as_deref(),
            confirmed.as_deref(),
            (!eligible).then_some(NOT_OWNER_TAB),
        ) {
            return Err(refusal_before_write(reason));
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
    origin: WorkOrigin,
) -> Result<Option<Value>, RuntimeFailure> {
    if session.login.lock().lost_subscription_scope.is_some() {
        return Err(refresh::subscription_login_required());
    }
    let scope = verify_send_auth_scope(svc, session, origin, None)?;
    match refresh::account_changed(session) {
        Some(changed) if scope.is_some() => Err(changed),
        _ => Ok(scope),
    }
}

fn verify_send_auth_scope(
    svc: &ServiceContext,
    session: &Session,
    origin: WorkOrigin,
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
                "The account for this tab changed. Check the account again.",
            )));
        }
        (
            launch_profile::of_tab(target),
            tab_supports_local_owner_subscription(svc, target),
        )
    };
    let installation_id = local_installation_id(svc);
    let answer = billing_answer(
        svc,
        installation_id.as_deref(),
        &session.provider,
        &account,
        profile.as_deref(),
    );
    let confirmed = confirmed_for(answer.as_ref(), authority.as_ref());
    let not_owner = if !eligible {
        Some(NOT_OWNER_TAB)
    } else {
        (!origin.may_use_subscription()).then_some(NOT_OWNER_WORK)
    };
    if let Some(auth) = authority.as_ref() {
        let limited = || {
            (unconfirmed_paid(auth, confirmed.as_deref())
                && (origin == WorkOrigin::LimitedPeer
                    || started_by_limited_peer(svc, &context.tab_id)))
            .then(|| UNCONFIRMED_PAID.to_owned())
        };
        if let Some(reason) = account_refusal(
            auth,
            &account,
            installation_id.as_deref(),
            confirmed.as_deref(),
            not_owner,
        )
        .or_else(limited)
        {
            return Err(RuntimeFailure::PrewriteRefused(refusal_before_write(
                reason,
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
    host_scope(svc, session, authority.as_ref()).map(Some)
}

/// The scope the host stamps on a turn: the tab, and the owner's answer if it is about this account.
fn host_scope(
    svc: &ServiceContext,
    session: &Session,
    authority: Option<&Value>,
) -> Result<Value, RuntimeFailure> {
    let tab = session.context.lock().tab_id.clone();
    let account = session.account.lock().clone();
    let (profile, scope) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(&tab).ok_or(RuntimeFailure::Superseded)?;
        (
            launch_profile::of_tab(target),
            subscription_scope_for_tab(svc, target),
        )
    };
    let installation_id = local_installation_id(svc);
    let answer = billing_answer(
        svc,
        installation_id.as_deref(),
        &session.provider,
        &account,
        profile.as_deref(),
    );
    let confirmed = confirmed_for(answer.as_ref(), authority);
    Ok(json!({
        "installationId": installation_id,
        "accountId": account,
        "launchProfile": profile,
        "selectedBillingMethod": confirmed,
        "subscriptionScope": scope,
    }))
}

#[cfg(test)]
mod tests;

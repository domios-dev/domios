//! The owner's answer to "which account pays": giving it, naming what it is about, and who it reaches.

use super::{
    super::{
        authority::{
            classify_billing_mode, confirm_billing_async, live_session_for_tab,
            offered_billing_mode, probe_auth_observation, validate_confirm_billing_choice,
        },
        finish_idle_cli_action, tab_identity, tab_profile,
    },
    identity, provider_uses_sdk_runtime,
};
use crate::service::{
    agent_runtime::{
        engine::{self, Session},
        launch_profile,
        login::{local_installation_id, LoginRequest},
    },
    provider_accounts::{self, billing_answer, bind_billing_answer, binding_for, BillingAnswer},
    ServiceContext,
};
use codeterm_plugin::provider::{AgentProvider, CliLoginCapability};
use serde_json::Value;
use std::sync::Arc;

/// The choice that keeps the account already signed in and leaves the key beside it unused.
const KEEP_SIGN_IN: &str = "account";

/// The stored answer for a session, whichever account or key it is about.
fn stored_answer(svc: &ServiceContext, session: &Session) -> Option<BillingAnswer> {
    let tab = session.context.lock().tab_id.clone();
    let account = session.account.lock().clone();
    let profile = svc
        .mux
        .read()
        .get_tab(&tab)
        .and_then(launch_profile::of_tab);
    billing_answer(
        svc,
        local_installation_id(svc).as_deref(),
        &session.provider,
        &account,
        profile.as_deref(),
    )
}

/// The stored method, only when it was given about the account and key in `authority`.
pub(super) fn confirmed_for(
    answer: Option<&BillingAnswer>,
    authority: Option<&Value>,
) -> Option<String> {
    answer
        .filter(|answer| authority.is_none_or(|authority| answer.applies_to(authority)))
        .map(|answer| answer.method.clone())
}

/// Whether the owner answered for this idle agent's own account and key after it started.
pub(in crate::service::agent_runtime) fn billing_choice_changed(
    svc: &ServiceContext,
    session: &Session,
) -> bool {
    if !provider_uses_sdk_runtime(svc, &session.provider)
        || session.context.lock().active_turn_id.is_some()
        || !session.turn_requests.lock().is_empty()
    {
        return false;
    }
    let Some(started_with) = session.login.lock().auth_authority.clone() else {
        return false;
    };
    confirmed_for(stored_answer(svc, session).as_ref(), Some(&started_with)).as_deref()
        != identity::text(&started_with, "confirmedBillingMethod")
}

/// Tabs that wait for the same question pick up the answer; a working conversation keeps its account.
fn share_billing_choice(
    svc: &ServiceContext,
    chosen_in: &str,
    provider: &str,
    account: &str,
    chosen: &str,
) {
    for (tab, session) in engine::all_sessions() {
        if tab == chosen_in
            || session.provider != provider
            || *session.account.lock() != account
            || !waits_for_answer(&session)
            || !billing_choice_changed(svc, &session)
        {
            continue;
        }
        session.login.lock().chosen_billing = Some(chosen.to_owned());
        let owner = svc.clone();
        crate::async_runtime::spawn(async move {
            if let Err(error) = engine::ensure(&owner, &tab).await {
                log::debug!("[account] tab={tab} did not pick up the billing choice: {error}");
            }
        });
    }
}

fn waits_for_answer(session: &Session) -> bool {
    session
        .login
        .lock()
        .auth_authority
        .as_ref()
        .is_some_and(|authority| authority["billingConfirmationRequired"] == true)
}

/// Ties an answer given by signing in to the account the agent now reports.
pub(in crate::service::agent_runtime) fn bind_sign_in_answer(
    svc: &ServiceContext,
    session: &Session,
) {
    let Some(authority) = session
        .login
        .lock()
        .auth_authority
        .clone()
        .filter(identity::usable)
    else {
        return;
    };
    let Some(answer) = stored_answer(svc, session)
        .filter(|answer| answer.unnamed() && answer.applies_to(&authority))
    else {
        return;
    };
    let binding = binding_for(&authority, true);
    if identity::paid_as(&authority) != Some(answer.method.as_str())
        || (BillingAnswer {
            binding: binding.clone(),
            ..answer.clone()
        })
        .unnamed()
    {
        return;
    }
    let tab = session.context.lock().tab_id.clone();
    let (provider, account) = (session.provider.clone(), session.account.lock().clone());
    let profile = svc
        .mux
        .read()
        .get_tab(&tab)
        .and_then(launch_profile::of_tab);
    let svc = svc.clone();
    crate::async_runtime::spawn_blocking(move || {
        if let Err(error) = bind_billing_answer(
            &svc,
            local_installation_id(&svc).as_deref(),
            &provider,
            &account,
            profile.as_deref(),
            &answer,
            binding,
        ) {
            log::warn!("[account] tab={tab} could not save which account was chosen: {error}");
        }
    });
}

/// Saves the owner's answer, restarts this tab's idle agent on it, and tells the tabs that wait.
pub(in crate::service::agent_runtime::login::cli) async fn confirm(
    svc: &ServiceContext,
    tab: &str,
    provider: Arc<dyn AgentProvider>,
    cap: &CliLoginCapability,
    request: &LoginRequest,
) -> Result<Value, String> {
    let (account, nonce, session_id) = tab_identity(svc, tab)?;
    let choice = validate_confirm_billing_choice(request)?.to_owned();
    let profile = tab_profile(svc, tab);
    let installation_id = local_installation_id(svc);
    let expected_generation = provider_accounts::current_scope_generation(
        svc,
        installation_id.as_deref(),
        provider.id(),
        &account,
        profile.as_deref(),
    );
    let session = live_session_for_tab(tab, provider.id(), &account, nonce.as_deref());
    // Without a running agent the tab still shows the account it last reported.
    let reported = match session.as_ref() {
        Some(session) => session.login.lock().auth_authority.clone(),
        None => svc
            .mux
            .read()
            .get_tab(tab)
            .and_then(|tab| Some(tab.agent_runtime_state.as_ref()?["authAuthority"].clone())),
    }
    .filter(Value::is_object);
    let asked = reported
        .as_ref()
        .is_some_and(|authority| authority["billingConfirmationRequired"] == true);
    let keep_sign_in = asked
        && (choice == KEEP_SIGN_IN
            || provider_accounts::normalize_billing_method(&choice) == Some("subscription"));
    if choice == KEEP_SIGN_IN && !asked {
        return Err("The account was already chosen. Check the account again.".into());
    }
    let obs = probe_auth_observation(provider.clone()).await?;
    let offered = offered_billing_mode(reported.as_ref(), keep_sign_in);
    if !obs.logged_in && offered.is_none() {
        return Err("Account is signed out; complete provider sign-in first".into());
    }
    if tab_identity(svc, tab)? != (account.clone(), nonce.clone(), session_id.clone())
        || tab_profile(svc, tab) != profile
    {
        return Err("Sign-in tab binding changed during billing confirmation".into());
    }
    let observed_mode = offered.unwrap_or_else(|| classify_billing_mode(&obs));
    let selected = if choice == KEEP_SIGN_IN {
        observed_mode.to_owned()
    } else {
        choice
    };
    let committed = confirm_billing_async(
        svc,
        installation_id.clone(),
        provider.id().to_owned(),
        account.clone(),
        profile.clone(),
        selected,
        observed_mode,
        expected_generation,
        reported
            .as_ref()
            .map(|authority| binding_for(authority, keep_sign_in)),
    )
    .await?;
    if let Some(session) = session {
        session.login.lock().chosen_billing = Some(committed.clone());
    }
    share_billing_choice(svc, tab, provider.id(), &account, &committed);
    finish_idle_cli_action(
        svc,
        tab,
        provider.as_ref(),
        cap,
        installation_id,
        account,
        profile,
        session_id,
        nonce,
        &obs,
        Some(committed.as_str()),
        true,
    )
    .await
}

#[cfg(test)]
mod tests;

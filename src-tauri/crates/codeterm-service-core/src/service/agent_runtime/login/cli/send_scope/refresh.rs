use super::{
    identity, needs_check, refusal_before_write, verify_send_auth_authority_sync,
    verify_send_auth_scope,
};
use crate::service::{
    agent_runtime::{
        engine::{self, CredentialStamp, Session},
        login::{
            has_live_pending, parse_runtime_auth_authority, pending_cli_login_binding,
            session_login_binding, LoginBinding, LoginRequest,
        },
        model::RuntimeFailure,
        process::Process,
        rpc::PrewriteGuard,
    },
    messenger::WorkOrigin,
    ServiceContext,
};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeAuthState, RuntimeContext};
use serde_json::Value;
use std::sync::Arc;

pub(in crate::service::agent_runtime) fn subscription_login_required() -> RuntimeFailure {
    refusal("access_sign_in: You're signed out. Sign in here or in your terminal.")
}

fn temporary(session: &Session, scope: &Value) -> RuntimeFailure {
    session.login.lock().temporary_subscription_scope = Some(scope.clone());
    refusal("access_temporary: Couldn't check the account. Domios tries again by itself.")
}

fn settings_required() -> RuntimeFailure {
    refusal("access_settings: The account can't be used here. Open Account settings to check it.")
}

/// The refusal for a sign-in that now belongs to another account than this conversation used.
pub(super) fn account_changed(session: &Session) -> Option<RuntimeFailure> {
    identity::change(&session.login.lock())?;
    Some(refusal(
        "access_account: This tab used another account. Choose which one to continue with.",
    ))
}

fn refusal(detail: &str) -> RuntimeFailure {
    RuntimeFailure::PrewriteRefused(refusal_before_write(detail))
}

fn require_login(session: &Session, scope: &Value) -> RuntimeFailure {
    let mut login = session.login.lock();
    login.temporary_subscription_scope = None;
    login
        .lost_subscription_scope
        .get_or_insert_with(|| scope.clone());
    subscription_login_required()
}

fn access_result(error: &RuntimeFailure) -> &'static str {
    match error {
        RuntimeFailure::PrewriteRefused(detail) => match detail
            .strip_prefix(super::AUTH_REFUSED_BEFORE_WRITE)
            .and_then(|detail| detail.split_once(':'))
        {
            Some(("access_sign_in", _)) => "signIn",
            Some(("access_temporary", _)) => "temporary",
            Some(("access_account", _)) => "account",
            _ => "settings",
        },
        RuntimeFailure::Superseded => "stopped",
        _ => "settings",
    }
}

pub(in crate::service::agent_runtime) fn probe_reply_authority(
    svc: &ServiceContext,
    session: &Session,
    events: &[AgentRuntimeEvent],
) -> Option<Value> {
    let mut observations = events.iter().filter_map(|event| match event {
        AgentRuntimeEvent::Auth {
            state,
            billing_mode,
            detail,
        } => Some((state, *billing_mode, detail.as_deref())),
        _ => None,
    });
    let (state, billing_mode, detail) = observations.next()?;
    if observations.next().is_some() {
        return None;
    }
    parse_runtime_auth_authority(svc, session, state, billing_mode, detail)
}

struct SendAuthority {
    scope: Value,
    account: Option<Value>,
    origin: WorkOrigin,
}

impl SendAuthority {
    fn validate(&self, svc: &ServiceContext, session: &Session) -> Result<(), RuntimeFailure> {
        let scope = verify_send_auth_scope(svc, session, self.origin, None)?;
        if let Some(changed) = account_changed(session) {
            return Err(changed);
        }
        if scope.as_ref() != Some(&self.scope)
            || session.login.lock().auth_authority != self.account
        {
            return Err(settings_required());
        }
        Ok(())
    }
}

/// A subscription lives in the credential file; other sign-ins may work without one.
fn lives_in_file(authority: &Value) -> bool {
    identity::text(authority, "billingMode") == Some("subscription")
}

fn login_pending(svc: &ServiceContext, session: &Session, context: &RuntimeContext) -> bool {
    has_live_pending(session)
        || pending_cli_login_binding(
            svc,
            &context.tab_id,
            Some(&session.provider),
            None,
            None,
            Some(&context.binding_nonce),
            None,
        )
        .is_some()
}

fn verify_probe_target(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    finishing_login: bool,
) -> Result<(), RuntimeFailure> {
    engine::validate_binding(svc, session)?;
    let same_context = {
        let current = session.context.lock();
        current.epoch == context.epoch
            && current.binding_nonce == context.binding_nonce
            && current.thread_id == context.thread_id
            && current.active_turn_id.is_none()
    };
    if !same_context
        || !session.turn_requests.lock().is_empty()
        || (!finishing_login && login_pending(svc, session, context))
        || !engine::for_tab(&context.tab_id).is_some_and(|live| Arc::ptr_eq(&live, session))
        || !session
            .process
            .lock()
            .as_ref()
            .is_some_and(|live| Arc::ptr_eq(live, process))
        || process.ended.borrow().is_some()
    {
        return Err(RuntimeFailure::Superseded);
    }
    Ok(())
}

async fn observe(stamp: CredentialStamp) -> Result<CredentialStamp, RuntimeFailure> {
    codeterm_plugin::js_runtime::spawn_blocking(move || stamp.current())
        .await
        .map_err(|_| settings_required())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Check {
    Send {
        origin: WorkOrigin,
    },
    Retry,
    /// The owner is choosing an account, so only a check started now counts.
    Choice,
    Login,
}

pub(in crate::service::agent_runtime) async fn verify_send_auth_authority(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    origin: WorkOrigin,
) -> Result<Option<PrewriteGuard>, RuntimeFailure> {
    prepare_send_authority(svc, session, process, context, Check::Send { origin })
        .await
        .map_err(|error| match error {
            RuntimeFailure::Superseded => refusal(
                "access_temporary: The agent was busy while the account was checked. Try again in a moment.",
            ),
            other => other,
        })
}

async fn prepare_send_authority(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    check: Check,
) -> Result<Option<PrewriteGuard>, RuntimeFailure> {
    let finishing_login = check == Check::Login;
    let origin = match check {
        Check::Send { origin } => origin,
        Check::Retry | Check::Choice | Check::Login => WorkOrigin::Owner,
    };
    let owner_work = origin.may_use_subscription();
    let idle = context.active_turn_id.is_none() && session.turn_requests.lock().is_empty();
    let (accepted, current, unsettled) = {
        let login = session.login.lock();
        (
            login
                .initial_auth_authority
                .clone()
                .filter(identity::usable),
            login.auth_authority.clone(),
            login.lost_subscription_scope.is_some()
                || login.temporary_subscription_scope.is_some()
                || identity::change(&login).is_some(),
        )
    };
    let accepted_stamp = session.credential_stamp.lock().clone();
    let observed = match accepted_stamp.clone() {
        Some(stamp) => Some(observe(stamp).await?),
        None => None,
    };
    let moved = observed != accepted_stamp;
    let signed_out = matches!(*session.auth.lock(), RuntimeAuthState::SignedOut);
    // Trying again reads a working account only when something points to a change, so being offline
    // stops nobody whose account worked a moment ago.
    let asked = match check {
        Check::Send { .. } => false,
        Check::Retry => !current.as_ref().is_some_and(identity::usable),
        Check::Choice | Check::Login => true,
    };
    let refresh =
        asked || unsettled || signed_out || moved || current.as_ref().is_some_and(needs_check);
    if !owner_work && idle && current.as_ref().is_some_and(unread) {
        verify_probe_target(svc, session, process, context, finishing_login)?;
        // Without an answer the refusal below says that the account could not be checked.
        let _ = engine::run_auth_probe(
            svc,
            session,
            process,
            context.thread_id.clone(),
            true,
            false,
        )
        .await;
        verify_probe_target(svc, session, process, context, finishing_login)?;
    }
    if !refresh || !owner_work {
        let scope = verify_send_auth_authority_sync(svc, session, origin)?;
        let (Some(scope), Some(observed)) = (scope, observed) else {
            return Ok(None);
        };
        if moved {
            return Err(refusal(
                "access_temporary: The sign-in on this computer changed. Try again in a moment.",
            ));
        }
        let authority = SendAuthority {
            scope,
            account: session.login.lock().auth_authority.clone(),
            origin,
        };
        return Ok(Some(guard(svc, session, authority, observed, None)));
    }
    // The account in use proves the scope; the check below decides who is signed in now.
    let basis = accepted
        .as_ref()
        .filter(|accepted| same_choice(svc, session, accepted));
    let first_check = basis.is_none() && current.as_ref().is_some_and(needs_check);
    let scope = if first_check {
        unchecked_owner_scope(svc, session)?
    } else {
        verify_send_auth_scope(svc, session, origin, basis)?
    };
    let Some(scope) = scope else {
        return Ok(None);
    };
    if context.active_turn_id.is_some() {
        if let Some(changed) = account_changed(session) {
            return Err(changed);
        }
        if signed_out || session.login.lock().lost_subscription_scope.is_some() {
            return Err(subscription_login_required());
        }
        return Err(temporary(session, &scope));
    }
    verify_probe_target(svc, session, process, context, finishing_login)?;
    if observed
        .as_ref()
        .is_some_and(CredentialStamp::temporarily_unavailable)
    {
        return Err(temporary(session, &scope));
    }
    let shared = matches!(check, Check::Send { .. } | Check::Retry);
    let reply = engine::run_auth_probe(
        svc,
        session,
        process,
        context.thread_id.clone(),
        shared,
        false,
    )
    .await;
    let after = match observed.as_ref() {
        Some(observed) => Some(observe(observed.clone()).await?),
        None => None,
    };
    verify_probe_target(svc, session, process, context, finishing_login)?;
    // A sign-in file read while it was being written proves nothing, not even a sign-out.
    if observed != after {
        return Err(temporary(session, &scope));
    }
    // The running agent may still hold a sign-in whose file is gone for good.
    let from_file = match &reply {
        Ok(Some(fresh)) if !needs_check(fresh) => lives_in_file(fresh),
        _ => accepted.as_ref().is_some_and(lives_in_file),
    };
    if let (Some(before), Some(now)) = (accepted_stamp.as_ref(), after.as_ref()) {
        if from_file && before.lost_required_file(now) {
            return Err(require_login(session, &scope));
        }
    }
    let fresh = match reply {
        Ok(Some(fresh)) if identity::text(&fresh, "cliAuth") == Some("signed_out") => {
            return Err(require_login(session, &scope))
        }
        Ok(Some(fresh)) if !needs_check(&fresh) => fresh,
        Err(RuntimeFailure::SignInRequired) => return Err(require_login(session, &scope)),
        Err(RuntimeFailure::Superseded) => return Err(RuntimeFailure::Superseded),
        _ => return Err(temporary(session, &scope)),
    };
    let scope =
        verify_send_auth_scope(svc, session, origin, None)?.ok_or_else(settings_required)?;
    let authority = SendAuthority {
        scope,
        account: Some(fresh),
        origin,
    };
    authority.validate(svc, session)?;
    {
        let mut stamp = session.credential_stamp.lock();
        if *stamp != accepted_stamp {
            return Err(RuntimeFailure::Superseded);
        }
        stamp.clone_from(&observed);
    }
    if !finishing_login {
        identity::settle_lost(&mut session.login.lock());
        engine::publish(svc, &context.tab_id, session);
    }
    Ok(observed.map(|observed| guard(svc, session, authority, observed, Some(context.clone()))))
}

fn unread(authority: &Value) -> bool {
    identity::text(authority, "cliAuth") == Some("unknown")
}

/// The account in use can prove the scope only under the billing choice it was accepted with.
fn same_choice(svc: &ServiceContext, session: &Session, accepted: &Value) -> bool {
    super::host_scope(svc, session, Some(accepted)).is_ok_and(|scope| {
        identity::text(&scope, "selectedBillingMethod")
            == identity::text(accepted, "confirmedBillingMethod")
    })
}

/// The owner's scope for a first check, when no account has been confirmed as usable yet.
fn unchecked_owner_scope(
    svc: &ServiceContext,
    session: &Session,
) -> Result<Option<Value>, RuntimeFailure> {
    let current = session.login.lock().auth_authority.clone();
    let scope = super::host_scope(svc, session, current.as_ref())?;
    if scope["subscriptionScope"] != super::OWNER_SUBSCRIPTION_SCOPE {
        return Err(settings_required());
    }
    Ok(Some(scope))
}

fn guard(
    svc: &ServiceContext,
    session: &Arc<Session>,
    authority: SendAuthority,
    observed: CredentialStamp,
    refresh_context: Option<RuntimeContext>,
) -> PrewriteGuard {
    let owner = svc.clone();
    let runtime = session.clone();
    Arc::new(move || {
        if runtime.login.lock().lost_subscription_scope.is_some() {
            return Err(subscription_login_required());
        }
        authority.validate(&owner, &runtime)?;
        if refresh_context.as_ref().is_some_and(|context| {
            login_pending(&owner, &runtime, context)
                || !matches!(*runtime.auth.lock(), RuntimeAuthState::SignedIn)
        }) || runtime.credential_stamp.lock().as_ref() != Some(&observed)
        {
            return Err(RuntimeFailure::Superseded);
        }
        let current = tokio::task::block_in_place(|| observed.current());
        if !observed.matches_usable(&current) {
            return Err(temporary(&runtime, &authority.scope));
        }
        Ok(())
    })
}

/// Continues this conversation on the account that is signed in now, exactly as shown to the owner.
pub(in crate::service::agent_runtime) async fn accept_account(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
) -> Result<Value, String> {
    if request.api_key.is_some()
        || request.code.is_some()
        || request.method.is_some()
        || request.method_id.is_some()
        || !request.owner_confirmed
    {
        return Err("Choosing an account needs only your confirmation.".into());
    }
    let (session, binding) = exact_request(svc, tab, &request)
        .ok_or("The agent restarted. Choose the account again.")?;
    match check_without_send(svc, tab, &session, &binding, Check::Choice).await {
        Ok(()) => return Ok(serde_json::json!({ "access": "ready" })),
        Err(error) if access_result(&error) == "account" => {}
        Err(_) => return Err("Couldn't check the account. Try again in a moment.".into()),
    }
    let _permit = session
        .gate
        .try_acquire()
        .map_err(|_| "The agent is busy. Wait for it to finish, then choose again.")?;
    {
        let mut login = session.login.lock();
        let shown = identity::change(&login).map(|change| change.id);
        if shown.is_none() || shown != request.account {
            return Err("The sign-in changed again. Check which account is shown now.".into());
        }
        login.initial_auth_authority = login.auth_authority.clone();
        login.lost_subscription_scope = None;
        login.temporary_subscription_scope = None;
    }
    engine::publish(svc, tab, &session);
    Ok(serde_json::json!({ "access": "ready" }))
}

pub(in crate::service::agent_runtime) async fn recheck_send_access(
    svc: &ServiceContext,
    tab: &str,
    request: LoginRequest,
) -> Result<Value, String> {
    if request.api_key.is_some()
        || request.code.is_some()
        || request.method.is_some()
        || request.method_id.is_some()
        || request.account.is_some()
        || request.owner_confirmed
    {
        return Err("Account access recheck only accepts the current session binding.".into());
    }
    let result = if let Some((session, binding)) = exact_request(svc, tab, &request) {
        match check_without_send(svc, tab, &session, &binding, Check::Retry).await {
            Ok(()) => "ready",
            Err(RuntimeFailure::Superseded)
                if session_login_binding(svc, tab, &session) == binding
                    && session
                        .process
                        .lock()
                        .as_ref()
                        .is_some_and(|process| process.ended.borrow().is_none()) =>
            {
                "temporary"
            }
            Err(error) => access_result(&error),
        }
    } else {
        "stopped"
    };
    Ok(serde_json::json!({ "access": result }))
}

fn exact_request(
    svc: &ServiceContext,
    tab: &str,
    request: &LoginRequest,
) -> Option<(Arc<Session>, LoginBinding)> {
    let session = engine::for_tab(tab)?;
    let binding = session_login_binding(svc, tab, &session);
    if binding.session_id.is_none()
        || request.binding.as_ref() != Some(&binding)
        || request.provider_id.as_deref() != binding.provider_id.as_deref()
    {
        return None;
    }
    Some((session, binding))
}

fn original_scope(svc: &ServiceContext, session: &Session) -> Result<Value, RuntimeFailure> {
    let (initial, lost_scope) = {
        let login = session.login.lock();
        (
            login.initial_auth_authority.clone(),
            login.lost_subscription_scope.clone(),
        )
    };
    let initial = initial
        .as_ref()
        .filter(|auth| identity::usable(auth))
        .ok_or_else(settings_required)?;
    let scope = verify_send_auth_scope(svc, session, WorkOrigin::Owner, Some(initial))?
        .ok_or_else(settings_required)?;
    if lost_scope.as_ref() != Some(&scope) {
        return Err(settings_required());
    }
    Ok(scope)
}

pub(in crate::service::agent_runtime) fn credential_login_start(
    svc: &ServiceContext,
    tab: &str,
    request: &LoginRequest,
) -> Result<LoginBinding, String> {
    if request.account.is_some()
        || request.method_id.is_some()
        || request.owner_confirmed
        || !matches!(
            request.method,
            Some(codeterm_plugin::agent_runtime::RuntimeLoginMethod::Browser)
        )
    {
        return Err("Continue with browser sign-in.".into());
    }
    let (session, binding) =
        exact_request(svc, tab, request).ok_or("The agent restarted. Try again.")?;
    let _permit = session
        .gate
        .try_acquire()
        .map_err(|_| "Wait for the current agent operation to finish.")?;
    if session.context.lock().active_turn_id.is_some() {
        return Err("Wait for the current agent operation to finish.".into());
    }
    let signed_out = {
        let login = session.login.lock();
        login.lost_subscription_scope.is_none()
            && login
                .auth_authority
                .as_ref()
                .is_some_and(|auth| auth["cliAuth"] == "signed_out")
    };
    if signed_out {
        let original = session.login.lock().initial_auth_authority.clone();
        if let Some(initial) = original.as_ref().filter(|auth| identity::usable(auth)) {
            if let Some(scope) =
                verify_send_auth_scope(svc, &session, WorkOrigin::Owner, Some(initial))
                    .map_err(|_| "This tab's account changed. Check the account again.")?
            {
                require_login(&session, &scope);
            }
        }
    }
    original_scope(svc, &session)
        .map_err(|_| "This tab's account changed. Check the account again.")?;
    Ok(binding)
}

/// Reads the account again when it was never read or something points to a change. A busy agent
/// keeps the account it works with.
pub(super) async fn check_now(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
) -> Result<(), String> {
    let binding = session_login_binding(svc, tab, session);
    match check_without_send(svc, tab, session, &binding, Check::Retry).await {
        Ok(()) | Err(RuntimeFailure::Superseded) => Ok(()),
        Err(RuntimeFailure::PrewriteRefused(detail)) => Err(detail),
        Err(_) => Err(refusal_before_write(super::COULD_NOT_CHECK)),
    }
}

async fn check_without_send(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    binding: &LoginBinding,
    check: Check,
) -> Result<(), RuntimeFailure> {
    let _permit = session
        .gate
        .try_acquire()
        .map_err(|_| RuntimeFailure::Superseded)?;
    if session_login_binding(svc, tab, session) != *binding {
        return Err(RuntimeFailure::Superseded);
    }
    if check == Check::Login {
        original_scope(svc, session)?;
    }
    let context = session.context.lock().clone();
    let process = session
        .process
        .lock()
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    prepare_send_authority(svc, session, &process, &context, check).await?;
    if session_login_binding(svc, tab, session) != *binding {
        return Err(RuntimeFailure::Superseded);
    }
    if check == Check::Retry {
        session.login.lock().temporary_subscription_scope = None;
    }
    Ok(())
}

pub(in crate::service::agent_runtime::login::cli) async fn finish_credential_login(
    svc: &ServiceContext,
    tab: &str,
    binding: &LoginBinding,
    observation: &super::super::authority::CliAuthObservation,
) -> Result<(), String> {
    let session = engine::for_tab(tab).ok_or("The agent restarted. Try again.")?;
    let same_subject = {
        let login = session.login.lock();
        let observed = super::super::authority::classify_billing_mode(observation);
        login.initial_auth_authority.as_ref().is_some_and(|auth| {
            let label = identity::text(auth, "accountLabel");
            (label.is_none() || observation.account_label.as_deref() == label)
                && (observed == "unknown" || Some(observed) == identity::paid_as(auth))
        })
    };
    if !observation.logged_in || !same_subject {
        return Err(
            "You signed in with another account. Send your message to choose which one to use."
                .into(),
        );
    }
    check_without_send(svc, tab, &session, binding, Check::Login)
        .await
        .map_err(|_| "Couldn't check the account. Try again.".into())
}

pub(in crate::service::agent_runtime) fn commit_credential_login(
    svc: &ServiceContext,
    tab: &str,
    binding: &LoginBinding,
) -> Result<Value, String> {
    let session = engine::for_tab(tab).ok_or("The agent restarted. Try again.")?;
    if session_login_binding(svc, tab, &session) != *binding {
        return Err("The agent restarted. Try again.".into());
    }
    original_scope(svc, &session)
        .map_err(|_| "This tab's account changed. Check the account again.")?;
    let mut login = session.login.lock();
    let verified = login
        .auth_authority
        .clone()
        .filter(|auth| {
            identity::usable(auth)
                && login
                    .initial_auth_authority
                    .as_ref()
                    .is_some_and(|accepted| identity::same_account(accepted, auth))
        })
        .ok_or("Couldn't check the account. Try again.")?;
    login.lost_subscription_scope = None;
    Ok(verified)
}

#[cfg(test)]
mod tests;

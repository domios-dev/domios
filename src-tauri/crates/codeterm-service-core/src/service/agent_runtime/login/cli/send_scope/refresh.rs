use super::{refusal_before_write, verify_send_auth_authority_sync, verify_send_auth_scope};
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
    ServiceContext,
};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeAuthState, RuntimeContext};
use serde_json::Value;
use std::sync::Arc;

pub(in crate::service::agent_runtime) fn subscription_login_required() -> RuntimeFailure {
    refusal("access_sign_in: Sign in with the original subscription account.")
}

fn temporary(session: &Session, scope: &Value) -> RuntimeFailure {
    session.login.lock().temporary_subscription_scope = Some(scope.clone());
    refusal("access_temporary: Account access is temporarily unavailable.")
}

fn settings_required() -> RuntimeFailure {
    refusal("access_settings: Verify the original account in Account settings.")
}

fn credentials_changed() -> RuntimeFailure {
    refusal("Account credentials changed. Review access before sending.")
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
    direct_local_owner: bool,
}

impl SendAuthority {
    fn local_subscription(&self) -> bool {
        self.direct_local_owner
            && self.scope["subscriptionScope"] == super::LOCAL_OWNER_GENERAL_SCOPE
            && self
                .account
                .as_ref()
                .is_some_and(|auth| auth["billingMode"] == "subscription")
    }

    fn validate(&self, svc: &ServiceContext, session: &Session) -> Result<(), RuntimeFailure> {
        let scope = verify_send_auth_scope(svc, session, self.direct_local_owner, None)?;
        let login = session.login.lock();
        if scope.as_ref() != Some(&self.scope)
            || login.auth_authority != self.account
            || login
                .initial_auth_authority
                .as_ref()
                .is_some_and(|initial| {
                    subscription_subject(initial).is_some_and(|original| {
                        self.account.as_ref().and_then(subscription_subject) != Some(original)
                    })
                })
        {
            return Err(settings_required());
        }
        Ok(())
    }

    fn permits_refresh(&self, initial: Option<&Value>) -> bool {
        self.local_subscription()
            && self.account.as_ref() == initial
            && self
                .account
                .as_ref()
                .and_then(subscription_subject)
                .is_some()
    }
}

fn subscription_subject(authority: &Value) -> Option<&str> {
    if authority["billingMode"] != "subscription" || authority["allowedForInference"] != true {
        return None;
    }
    let subject = authority["accountLabel"].as_str()?;
    let (local, domain) = subject.split_once('@')?;
    (subject.is_ascii() && !local.is_empty() && !domain.is_empty() && !domain.contains('@'))
        .then_some(subject)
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
    Send { direct_local_owner: bool },
    Retry,
    Login,
}

pub(in crate::service::agent_runtime) async fn verify_send_auth_authority(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    direct_local_owner: bool,
) -> Result<Option<PrewriteGuard>, RuntimeFailure> {
    prepare_send_authority(
        svc,
        session,
        process,
        context,
        Check::Send { direct_local_owner },
    )
    .await
    .map_err(|error| match error {
        RuntimeFailure::Superseded => settings_required(),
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
    let direct_local_owner = !matches!(
        check,
        Check::Send {
            direct_local_owner: false
        }
    );
    let initial = session.login.lock().initial_auth_authority.clone();
    if !finishing_login
        && direct_local_owner
        && matches!(*session.auth.lock(), RuntimeAuthState::SignedOut)
        && initial.as_ref().and_then(subscription_subject).is_some()
    {
        if let Some(scope) = verify_send_auth_scope(svc, session, true, initial.as_ref())? {
            if check == Check::Retry
                && session.login.lock().temporary_subscription_scope.as_ref() != Some(&scope)
            {
                return Err(RuntimeFailure::Superseded);
            }
            verify_probe_target(svc, session, process, context, false)?;
            return Err(require_login(session, &scope));
        }
    }
    let scope = if finishing_login {
        verify_send_auth_scope(svc, session, true, initial.as_ref())?
    } else {
        verify_send_auth_authority_sync(svc, session, direct_local_owner)?
    };
    let Some(scope) = scope else {
        return Ok(None);
    };
    if check == Check::Retry
        && session.login.lock().temporary_subscription_scope.as_ref() != Some(&scope)
    {
        return Err(RuntimeFailure::Superseded);
    }
    let Some(accepted_stamp) = session.credential_stamp.lock().clone() else {
        return Ok(None);
    };
    let authority = {
        let login = session.login.lock();
        SendAuthority {
            scope,
            account: if finishing_login {
                initial.clone()
            } else {
                login.auth_authority.clone()
            },
            direct_local_owner,
        }
    };
    let observed = observe(accepted_stamp.clone()).await?;
    let refreshed = !matches!(check, Check::Send { .. }) || observed != accepted_stamp;
    if refreshed {
        if !authority.local_subscription() {
            return Err(credentials_changed());
        }
        verify_probe_target(svc, session, process, context, finishing_login)?;
        if !authority.permits_refresh(initial.as_ref()) {
            return Err(settings_required());
        }
        if !finishing_login {
            authority.validate(svc, session)?;
        }
        if accepted_stamp.lost_required_file(&observed) {
            return Err(require_login(session, &authority.scope));
        }
        if observed.temporarily_unavailable() {
            return Err(temporary(session, &authority.scope));
        }
        if !accepted_stamp.permits_refresh_to(&observed) {
            return Err(settings_required());
        }
        let fresh = engine::run_auth_probe(svc, session, process, context.thread_id.clone()).await;
        verify_probe_target(svc, session, process, context, finishing_login)?;
        match fresh {
            Ok(Some(fresh)) if fresh["cliAuth"] == "signed_out" => {
                return Err(require_login(session, &authority.scope))
            }
            Ok(Some(fresh)) if Some(&fresh) == authority.account.as_ref() => (),
            Err(RuntimeFailure::SignInRequired) => {
                return Err(require_login(session, &authority.scope))
            }
            Err(RuntimeFailure::Deadline) => return Err(temporary(session, &authority.scope)),
            _ => return Err(settings_required()),
        }
        let current = observe(observed.clone()).await?;
        if observed.lost_required_file(&current) {
            return Err(require_login(session, &authority.scope));
        }
        if current != observed {
            return Err(
                if current.temporarily_unavailable() || observed.permits_refresh_to(&current) {
                    temporary(session, &authority.scope)
                } else {
                    settings_required()
                },
            );
        }
        verify_probe_target(svc, session, process, context, finishing_login)?;
        authority.validate(svc, session)?;
        let mut stamp = session.credential_stamp.lock();
        if stamp.as_ref() != Some(&accepted_stamp) {
            return Err(RuntimeFailure::Superseded);
        }
        *stamp = Some(observed.clone());
    }
    let owner = svc.clone();
    let runtime = session.clone();
    let refresh_context = refreshed.then(|| context.clone());
    Ok(Some(Arc::new(move || {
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
            if !authority.local_subscription() {
                return Err(credentials_changed());
            }
            if !authority.permits_refresh(initial.as_ref()) {
                return Err(settings_required());
            }
            if observed.lost_required_file(&current) {
                return Err(require_login(&runtime, &authority.scope));
            }
            return Err(
                if current.temporarily_unavailable() || observed.permits_refresh_to(&current) {
                    temporary(&runtime, &authority.scope)
                } else {
                    settings_required()
                },
            );
        }
        Ok(())
    })))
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
        .filter(|auth| subscription_subject(auth).is_some())
        .ok_or_else(settings_required)?;
    let scope =
        verify_send_auth_scope(svc, session, true, Some(initial))?.ok_or_else(settings_required)?;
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
        return Err("Continue with the original subscription account.".into());
    }
    let (session, binding) = exact_request(svc, tab, request)
        .ok_or("The runtime session changed. Open its current chat.")?;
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
        if let Some(initial) = original
            .as_ref()
            .filter(|auth| subscription_subject(auth).is_some())
        {
            if let Some(scope) = verify_send_auth_scope(svc, &session, true, Some(initial))
                .map_err(|_| "The original subscription scope changed.")?
            {
                require_login(&session, &scope);
            }
        }
    }
    original_scope(svc, &session).map_err(|_| "The original subscription scope changed.")?;
    Ok(binding)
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
    let verified = prepare_send_authority(svc, session, &process, &context, check).await?;
    if verified.is_none() || session_login_binding(svc, tab, session) != *binding {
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
    let session = engine::for_tab(tab).ok_or("The runtime session changed.")?;
    let same_subject = {
        let login = session.login.lock();
        login
            .initial_auth_authority
            .as_ref()
            .and_then(subscription_subject)
            .is_some_and(|subject| observation.account_label.as_deref() == Some(subject))
    };
    if !observation.logged_in
        || !same_subject
        || super::super::authority::classify_billing_mode(observation) != "subscription"
    {
        return Err("Sign in with the original subscription account.".into());
    }
    check_without_send(svc, tab, &session, binding, Check::Login)
        .await
        .map_err(|_| "Access for the original subscription could not be verified.".into())
}

pub(in crate::service::agent_runtime) fn commit_credential_login(
    svc: &ServiceContext,
    tab: &str,
    binding: &LoginBinding,
) -> Result<Value, String> {
    let session = engine::for_tab(tab).ok_or("The runtime session changed.")?;
    if session_login_binding(svc, tab, &session) != *binding {
        return Err("The runtime session changed.".into());
    }
    original_scope(svc, &session).map_err(|_| "The original subscription scope changed.")?;
    let mut login = session.login.lock();
    let verified = login
        .auth_authority
        .clone()
        .filter(|auth| Some(auth) == login.initial_auth_authority.as_ref())
        .ok_or("Access for the original subscription could not be verified.")?;
    login.lost_subscription_scope = None;
    Ok(verified)
}

#[cfg(test)]
mod tests;

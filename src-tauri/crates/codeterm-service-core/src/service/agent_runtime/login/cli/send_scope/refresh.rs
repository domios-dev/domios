use super::{refusal_before_write, verify_send_auth_authority_sync};
use crate::service::{
    agent_runtime::{
        engine::{self, CredentialStamp, Session},
        login::{
            has_live_pending, parse_runtime_auth_authority, pending_cli_login_binding,
            session_login_binding, LoginRequest,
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

fn recheck_required() -> RuntimeFailure {
    RuntimeFailure::PrewriteRefused(refusal_before_write(
        "recheck_access: Account access could not be verified for this session.",
    ))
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
    fn validate(&self, svc: &ServiceContext, session: &Session) -> Result<(), RuntimeFailure> {
        let scope = verify_send_auth_authority_sync(svc, session, self.direct_local_owner)?;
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
            return Err(recheck_required());
        }
        Ok(())
    }

    fn permits_refresh(&self, initial: Option<&Value>) -> bool {
        self.direct_local_owner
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
) -> Result<(), RuntimeFailure> {
    engine::validate_binding(svc, session).map_err(|_| recheck_required())?;
    let same_context = {
        let current = session.context.lock();
        current.epoch == context.epoch
            && current.binding_nonce == context.binding_nonce
            && current.thread_id == context.thread_id
            && current.active_turn_id.is_none()
    };
    if !same_context
        || !session.turn_requests.lock().is_empty()
        || login_pending(svc, session, context)
        || !engine::for_tab(&context.tab_id).is_some_and(|live| Arc::ptr_eq(&live, session))
        || !session
            .process
            .lock()
            .as_ref()
            .is_some_and(|live| Arc::ptr_eq(live, process))
        || process.ended.borrow().is_some()
    {
        return Err(recheck_required());
    }
    Ok(())
}

async fn observe(stamp: CredentialStamp) -> Result<CredentialStamp, RuntimeFailure> {
    codeterm_plugin::js_runtime::spawn_blocking(move || stamp.current())
        .await
        .map_err(|_| recheck_required())
}

pub(in crate::service::agent_runtime) async fn verify_send_auth_authority(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    direct_local_owner: bool,
) -> Result<Option<PrewriteGuard>, RuntimeFailure> {
    prepare_send_authority(svc, session, process, context, direct_local_owner, false).await
}

async fn prepare_send_authority(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    direct_local_owner: bool,
    require_fresh: bool,
) -> Result<Option<PrewriteGuard>, RuntimeFailure> {
    let Some(scope) = verify_send_auth_authority_sync(svc, session, direct_local_owner)? else {
        return Ok(None);
    };
    let Some(accepted_stamp) = session.credential_stamp.lock().clone() else {
        return Ok(None);
    };
    let authority = {
        let login = session.login.lock();
        SendAuthority {
            scope,
            account: if require_fresh {
                login.initial_auth_authority.clone()
            } else {
                login.auth_authority.clone()
            },
            direct_local_owner,
        }
    };
    let observed = observe(accepted_stamp.clone()).await?;
    let refreshed = require_fresh || observed != accepted_stamp;
    if refreshed {
        // The caller already owns the session gate for this send.
        verify_probe_target(svc, session, process, context)?;
        if !accepted_stamp.permits_refresh_to(&observed)
            || !authority.permits_refresh(session.login.lock().initial_auth_authority.as_ref())
            || !matches!(*session.auth.lock(), RuntimeAuthState::SignedIn)
        {
            return Err(recheck_required());
        }
        if !require_fresh {
            authority.validate(svc, session)?;
        }
        let fresh = engine::run_auth_probe(svc, session, process, context.thread_id.clone())
            .await
            .map_err(|_| recheck_required())?;
        if fresh.is_none()
            || fresh != authority.account
            || observe(observed.clone()).await? != observed
        {
            return Err(recheck_required());
        }
        verify_probe_target(svc, session, process, context)?;
        authority.validate(svc, session)?;
        let mut stamp = session.credential_stamp.lock();
        if stamp.as_ref() != Some(&accepted_stamp) {
            return Err(recheck_required());
        }
        *stamp = Some(observed.clone());
    }
    let owner = svc.clone();
    let runtime = session.clone();
    let refresh_context = refreshed.then(|| context.clone());
    Ok(Some(Arc::new(move || {
        authority.validate(&owner, &runtime)?;
        if refresh_context.as_ref().is_some_and(|context| {
            login_pending(&owner, &runtime, context)
                || !matches!(*runtime.auth.lock(), RuntimeAuthState::SignedIn)
        }) || runtime.credential_stamp.lock().as_ref() != Some(&observed)
            || !tokio::task::block_in_place(|| observed.still_current())
        {
            return Err(recheck_required());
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
    let session =
        engine::for_tab(tab).ok_or("The runtime session changed. Open its current chat.")?;
    let _permit = session
        .gate
        .try_acquire()
        .map_err(|_| "Wait for the current agent operation to finish, then recheck access.")?;
    let binding = session_login_binding(svc, tab, &session);
    if binding.session_id.is_none()
        || request.binding.as_ref() != Some(&binding)
        || request.provider_id.as_deref() != Some(session.provider.as_str())
    {
        return Err("The runtime session changed. Open its current chat.".into());
    }
    let context = session.context.lock().clone();
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("The runtime session ended.")?;
    let verified = prepare_send_authority(svc, &session, &process, &context, true, true)
        .await
        .map_err(|_| "Restore access for the original account, then recheck access again.")?;
    if verified.is_none() || session_login_binding(svc, tab, &session) != binding {
        return Err("Account access could not be verified for the current session.".into());
    }
    Ok(serde_json::json!({ "outcome": "completed" }))
}

#[cfg(test)]
mod tests;

use super::super::model::RuntimePhase;
use super::*;
use crate::service::MuxEmitCause;
use std::sync::atomic::Ordering;

fn clear_negative(state: &mut Value) -> bool {
    let kept = state.get("signInRequirement").is_some()
        || state["auth"] == "signedOut"
        || state["authentication"]["state"] == "needs_auth";
    if let Some(fields) = state.as_object_mut() {
        fields.remove("signInRequirement");
    }
    if state["authentication"]["state"] == "needs_auth" {
        state["authentication"]["state"] = "unknown".into();
    }
    if state["auth"] == "signedOut" {
        state["auth"] = "unknown".into();
    }
    if kept && state["state"] == "loginPending" && state["login"]["status"] != "pending" {
        state["state"] = "unloaded".into();
        state["reason"] = Value::Null;
    }
    kept
}

pub(in crate::service::agent_runtime) fn authenticated(
    svc: &ServiceContext,
    source: &Arc<Session>,
) {
    if engine::validate_binding(svc, source).is_err() {
        return;
    }
    let context = source.context.lock().clone();
    let account = source.account.lock().clone();
    let (namespace, tabs) = {
        let mux = svc.mux.read();
        let Some(owner) = mux.get_tab(&context.tab_id).filter(|tab| {
            tab.agent_type.as_deref() == Some(source.provider.as_str())
                && tab
                    .restorable_launch
                    .account_id
                    .as_deref()
                    .unwrap_or("default")
                    == account
                && tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
        }) else {
            return;
        };
        let namespace = owner.restorable_launch.account_namespace.clone();
        let tabs = mux
            .all_tabs()
            .filter(|tab| {
                tab.agent_type.as_deref() == Some(source.provider.as_str())
                    && tab
                        .restorable_launch
                        .account_id
                        .as_deref()
                        .unwrap_or("default")
                        == account
                    && tab.restorable_launch.account_namespace == namespace
            })
            .map(|tab| tab.id.clone())
            .collect::<Vec<_>>();
        (namespace, tabs)
    };
    let mut changed = false;
    for tab in tabs {
        let session = engine::for_tab(&tab).filter(|session| {
            let same_account = *session.account.lock() == account;
            session.provider == source.provider && same_account
        });
        let binding = session
            .as_ref()
            .map(|session| session.context.lock().binding_nonce.clone());
        let mut committed = session
            .as_ref()
            .map(|session| session.publish_commit.lock());
        let update = {
            let mut mux = svc.mux.write();
            let current = engine::for_tab(&tab);
            if !match (&session, &current) {
                (None, None) => true,
                (Some(expected), Some(current)) => Arc::ptr_eq(expected, current),
                _ => false,
            } {
                continue;
            }
            let Some(target) = mux.get_tab_mut(&tab).filter(|target| {
                target.agent_type.as_deref() == Some(source.provider.as_str())
                    && target
                        .restorable_launch
                        .account_id
                        .as_deref()
                        .unwrap_or("default")
                        == account
                    && target.restorable_launch.account_namespace == namespace
                    && binding
                        .as_ref()
                        .is_none_or(|nonce| target.session_binding_nonce.as_ref() == Some(nonce))
            }) else {
                continue;
            };
            let mut cleared = false;
            if let Some(session) = session.as_ref() {
                {
                    let mut auth = session.auth.lock();
                    if *auth == RuntimeAuthState::SignedOut {
                        *auth = RuntimeAuthState::Unknown;
                        cleared = true;
                    }
                }
                {
                    let mut maps = session.maps.lock();
                    if let Some(authentication) = maps
                        .authentication
                        .as_mut()
                        .filter(|auth| auth.state == RuntimeAuthenticationState::NeedsAuth)
                    {
                        authentication.state = RuntimeAuthenticationState::Unknown;
                        cleared = true;
                    }
                }
            }
            if let Some(state) = target.agent_runtime_state.as_mut() {
                cleared |= clear_negative(state);
            }
            if !cleared {
                continue;
            }
            if let Some(session) = session.as_ref() {
                let pending = session
                    .login
                    .lock()
                    .login
                    .as_ref()
                    .is_some_and(|login| login.status == RuntimeLoginStatus::Pending);
                if !pending {
                    let mut state = session.state.lock();
                    if matches!(state.phase, RuntimePhase::LoginPending) {
                        state.phase = RuntimePhase::Unloaded { reason: None };
                    }
                }
            }
            if let (Some(session), Some(committed)) = (session.as_ref(), committed.as_mut()) {
                committed.0 = session.publication_seq.fetch_add(1, Ordering::AcqRel) + 1;
            }
            target
                .agent_runtime_state
                .clone()
                .map(|state| (target.session_binding_nonce.clone(), state))
        };
        if let Some((nonce, state)) = update {
            changed = true;
            svc.notify_event(
                "agent-runtime-state",
                json!({"tab_id":tab,"session_binding_nonce":nonce,"state":state}),
            );
        }
    }
    if changed {
        svc.schedule_session_persist_debounced();
        svc.emit_state_changed(MuxEmitCause::Prompt);
    }
}

pub(super) async fn check_before_start(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    request: &LoginRequest,
) -> Result<bool, String> {
    if request.api_key.is_some() || request.code.is_some() || request.method_id.is_none() {
        return Ok(false);
    }
    let context = session.context.lock().clone();
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("Sign-in runtime unavailable")?;
    let _permit = tokio::time::timeout(Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| "Sign-in check deadline exceeded")?
        .map_err(|_| "Sign-in runtime unavailable")?;
    engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
    let checked = engine::run(
        svc,
        &session.provider,
        session,
        &process,
        RuntimeOperation::Control {
            thread_id: context.thread_id,
            action: "auth".into(),
            value: Value::Null,
        },
    )
    .await;
    super::starts::validate()?;
    engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
    match checked {
        Ok(_) | Err(RuntimeFailure::Refused(_) | RuntimeFailure::SignInRequired) => {}
        Err(reason) => return Err(reason.to_string()),
    }
    if *session.auth.lock() != RuntimeAuthState::SignedIn {
        return Ok(false);
    }
    {
        let mut login = session.login.lock();
        if login.start_id != super::starts::current_id() {
            return Err("This sign-in has ended. Start again.".into());
        }
        login.login = None;
        login.start_id = None;
        login.selected_method = None;
    }
    {
        let mut state = session.state.lock();
        if matches!(state.phase, RuntimePhase::LoginPending) {
            state.phase = RuntimePhase::Unloaded { reason: None };
        }
    }
    forget(session);
    engine::publish(svc, tab, session);
    Ok(true)
}

#[cfg(test)]
mod tests;

//! Keeps a runtime tab's provider-access state in step with its own turns.

use super::{engine, RuntimeEvent, RuntimeFailure, RuntimeTurnState, ServiceContext};
use codeterm_provider_signals::{ApiErrorKind, SessionObservations};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub(super) struct AuthenticationCheck {
    turn: String,
    binding: super::super::login::LoginBinding,
    ready: AtomicBool,
    blocks_submits: bool,
}

pub(in crate::service::agent_runtime) fn submit_refused(
    svc: &ServiceContext,
    session: &engine::Session,
    turn: &str,
) {
    let context = session.context.lock().clone();
    let binding = super::super::login::session_login_binding(svc, &context.tab_id, session);
    session.capacity_retry.lock().authentication_failure_turn =
        Some(Arc::new(AuthenticationCheck {
            turn: turn.into(),
            binding,
            ready: AtomicBool::new(false),
            blocks_submits: true,
        }));
}

pub(in crate::service::agent_runtime) fn blocks_submits(session: &engine::Session) -> bool {
    session
        .capacity_retry
        .lock()
        .authentication_failure_turn
        .as_ref()
        .is_some_and(|pending| pending.blocks_submits)
}

pub(in crate::service::agent_runtime) fn invalidate_auth_check(
    session: &engine::Session,
    event: &RuntimeEvent,
) {
    use codeterm_plugin::agent_runtime::{RuntimeAuthState, RuntimeAuthenticationState};
    let known = match event {
        RuntimeEvent::AuthenticationDeclared { authentication } => matches!(
            authentication.state,
            RuntimeAuthenticationState::Authenticated | RuntimeAuthenticationState::NeedsAuth
        ),
        RuntimeEvent::SessionUpdated {
            auth: Some(auth), ..
        } => matches!(
            auth,
            RuntimeAuthState::SignedIn | RuntimeAuthState::SignedOut
        ),
        _ => false,
    };
    if known {
        session.capacity_retry.lock().authentication_failure_turn = None;
    }
}

/// The reason a provider attaches to its error row.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    api_error: ApiErrorKind,
    action_url: Option<String>,
}

pub(super) async fn observe(
    svc: &ServiceContext,
    session: &engine::Session,
    event: &RuntimeEvent,
) -> Result<(), RuntimeFailure> {
    let context = session.context.lock().clone();
    let Some(thread) = context.thread_id.clone() else {
        return Ok(());
    };
    if let RuntimeEvent::TurnUpdated {
        thread_id,
        turn_id: Some(turn),
        state: RuntimeTurnState::Working,
        ..
    } = event
    {
        if *thread_id == thread {
            let mut retry = session.capacity_retry.lock();
            if retry
                .authentication_failure_turn
                .as_ref()
                .is_some_and(|pending| pending.turn != *turn)
            {
                retry.authentication_failure_turn = None;
            }
        }
    }
    let turn = match event {
        RuntimeEvent::ItemUpdated { thread_id, item } if *thread_id == thread => {
            let Some(turn) = item.tool_flow_id.clone() else {
                return Ok(());
            };
            if item.system_subtype.as_deref() == Some("api_error") {
                if session.completions.lock().contains(&thread, &turn) {
                    return Ok(());
                }
                session.capacity_retry.lock().refused_turn = Some(turn.clone());
                let Some(refusal) = item
                    .tool_input
                    .as_ref()
                    .and_then(|value| serde_json::from_value::<Refusal>(value.clone()).ok())
                else {
                    return Ok(());
                };
                if context.active_turn_id.as_deref() == Some(turn.as_str())
                    && matches!(
                        refusal.api_error,
                        ApiErrorKind::Authentication | ApiErrorKind::AuthExpiry
                    )
                {
                    let binding =
                        super::super::login::session_login_binding(svc, &context.tab_id, session);
                    session.capacity_retry.lock().authentication_failure_turn =
                        Some(Arc::new(AuthenticationCheck {
                            turn: turn.clone(),
                            binding,
                            ready: AtomicBool::new(false),
                            blocks_submits: false,
                        }));
                }
                let observation = SessionObservations {
                    api_error: Some(refusal.api_error),
                    action_url: refusal.action_url,
                    turn_id: Some(turn),
                    ..Default::default()
                };
                return blocking(svc, move |svc| {
                    crate::service::provider_signals::observe_refusal(
                        &svc,
                        &context.tab_id,
                        &thread,
                        &context.binding_nonce,
                        observation,
                    );
                })
                .await;
            }
            // A refusal may arrive as assistant text, so text alone waits for the turn to succeed.
            if !matches!(item.kind.as_str(), "thinking" | "tool_call") {
                return Ok(());
            }
            turn
        }
        RuntimeEvent::TurnUpdated {
            thread_id,
            turn_id: Some(turn),
            state: RuntimeTurnState::Idle,
            detail: None,
            ..
        } if *thread_id == thread => turn.clone(),
        _ => return Ok(()),
    };
    let stopped = svc
        .mux
        .read()
        .get_tab(&context.tab_id)
        .is_some_and(|tab| tab.provider_signals.api_error.is_some());
    if !stopped
        || session.completions.lock().contains(&thread, &turn)
        || session.capacity_retry.lock().refused_turn.as_ref() == Some(&turn)
    {
        return Ok(());
    }
    blocking(svc, move |svc| {
        crate::service::provider_signals::observe_progress(
            &svc,
            &context.tab_id,
            &thread,
            &context.binding_nonce,
        );
    })
    .await
}

pub(in crate::service::agent_runtime) fn recheck_after_failed_turn(
    svc: &ServiceContext,
    session: &std::sync::Arc<engine::Session>,
    turn: Option<&str>,
    detail: Option<codeterm_plugin::agent_runtime::RuntimeTurnDetail>,
) {
    let Some(turn) = turn else {
        return;
    };
    {
        let mut retry = session.capacity_retry.lock();
        let Some(pending) = retry
            .authentication_failure_turn
            .as_ref()
            .filter(|pending| pending.turn == turn)
        else {
            return;
        };
        if detail != Some(codeterm_plugin::agent_runtime::RuntimeTurnDetail::Failed) {
            retry.authentication_failure_turn = None;
            return;
        }
        pending.ready.store(true, Ordering::Release);
    }
    schedule(svc, session);
}

pub(crate) fn resume_after_owner_idle(svc: &ServiceContext, tab: &str) {
    if let Some(session) = engine::for_tab(tab) {
        schedule(svc, &session);
    }
}

fn schedule(svc: &ServiceContext, session: &Arc<engine::Session>) {
    let pending = {
        let mut retry = session.capacity_retry.lock();
        let Some(pending) = retry
            .authentication_failure_turn
            .as_ref()
            .filter(|pending| pending.ready.load(Ordering::Acquire))
            .cloned()
        else {
            return;
        };
        retry.authentication_check_requested = true;
        if retry.authentication_check_running {
            return;
        }
        retry.authentication_check_running = true;
        retry.authentication_check_requested = false;
        pending
    };
    let svc = svc.clone();
    let session = session.clone();
    drop(crate::async_runtime::spawn(async move {
        let finished = Box::pin(run_pending(&svc, &session, &pending)).await;
        let requested = {
            let mut retry = session.capacity_retry.lock();
            if finished
                && retry
                    .authentication_failure_turn
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &pending))
            {
                retry.authentication_failure_turn = None;
            }
            retry.authentication_check_running = false;
            std::mem::take(&mut retry.authentication_check_requested)
        };
        session.control_changes.send_replace(());
        if requested {
            schedule(&svc, &session);
        }
    }));
}

fn is_pending(session: &engine::Session, pending: &Arc<AuthenticationCheck>) -> bool {
    session
        .capacity_retry
        .lock()
        .authentication_failure_turn
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, pending))
}

async fn run_pending(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    pending: &Arc<AuthenticationCheck>,
) -> bool {
    let context = session.context.lock().clone();
    let owner = svc
        .pending_delivery_payloads
        .user_sends
        .tab(&context.tab_id);
    let mut dispatch = owner.dispatch_events.subscribe();
    let mut control = session.control_changes.subscribe();
    if !pending.blocks_submits && owner_work_waiting(svc, &context.tab_id).await {
        return false;
    }
    let permit = session.gate.acquire();
    tokio::pin!(permit);
    let _permit = loop {
        tokio::select! {
            biased;
            changed = dispatch.changed() => {
                if changed.is_err() || !pending.blocks_submits && owner_work_waiting(svc, &context.tab_id).await { return false; }
            }
            changed = control.changed() => {
                if changed.is_err() || !is_pending(session, pending) { return true; }
            }
            permit = &mut permit => match permit { Ok(permit) => break permit, Err(_) => return true },
        }
    };
    if !pending.blocks_submits && owner_work_waiting(svc, &context.tab_id).await {
        return false;
    }
    if session.context.lock().active_turn_id.is_some() || !session.turn_requests.lock().is_empty() {
        return false;
    }
    let Some(process) = session.process.lock().clone() else {
        return true;
    };
    let target_svc = svc.clone();
    let runtime = session.clone();
    let target = context.tab_id.clone();
    let expected_process = process.clone();
    let expected = pending.clone();
    let guard: super::super::rpc::PrewriteGuard = Arc::new(move || {
        if runtime.gate.is_closed()
            || !engine::for_tab(&target).is_some_and(|current| Arc::ptr_eq(&current, &runtime))
            || engine::validate_binding(&target_svc, &runtime).is_err()
            || super::super::login::session_login_binding(&target_svc, &target, &runtime)
                != expected.binding
            || !is_pending(&runtime, &expected)
            || runtime.context.lock().active_turn_id.is_some()
            || !runtime.turn_requests.lock().is_empty()
            || !runtime
                .process
                .lock()
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &expected_process))
        {
            return Err(RuntimeFailure::Superseded);
        }
        Ok(())
    });
    if guard().is_err() {
        return true;
    }
    let probe =
        engine::run_auth_probe_guarded(svc, session, &process, context.thread_id, guard.clone());
    tokio::pin!(probe);
    // Unregister the canceled RPC before releasing the turn gate to the next input.
    loop {
        tokio::select! {
            biased;
            changed = dispatch.changed() => {
                if changed.is_err() || !pending.blocks_submits && owner_work_waiting(svc, &context.tab_id).await { return false; }
            }
            changed = control.changed() => {
                if changed.is_err() || guard().is_err() { return true; }
            }
            _ = &mut probe => return true,
        }
    }
}

#[cfg(test)]
mod tests;

async fn owner_work_waiting(svc: &ServiceContext, tab: &str) -> bool {
    let store = svc.pending_delivery_payloads.user_sends.clone();
    let tab = tab.to_owned();
    tokio::task::spawn_blocking(move || store.has_waiting_owner_work(&tab))
        .await
        .unwrap_or(true)
}

async fn blocking(
    svc: &ServiceContext,
    work: impl FnOnce(ServiceContext) + Send + 'static,
) -> Result<(), RuntimeFailure> {
    let svc = svc.clone();
    tokio::task::spawn_blocking(move || work(svc))
        .await
        .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))
}

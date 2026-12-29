//! Keeps a runtime tab's provider-access state in step with its own turns.

use super::{engine, RuntimeEvent, RuntimeFailure, RuntimeTurnState, ServiceContext};
use codeterm_provider_signals::{ApiErrorKind, SessionObservations};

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
                        Some((turn.clone(), binding));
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
    let observed = session
        .capacity_retry
        .lock()
        .authentication_failure_turn
        .take_if(|(pending, _)| pending == turn);
    let Some((_, binding)) = observed else {
        return;
    };
    if detail != Some(codeterm_plugin::agent_runtime::RuntimeTurnDetail::Failed) {
        return;
    }
    let context = session.context.lock().clone();
    let svc = svc.clone();
    let session = session.clone();
    drop(crate::async_runtime::spawn(async move {
        let owner = svc
            .pending_delivery_payloads
            .user_sends
            .tab(&context.tab_id);
        let mut dispatch = owner.dispatch_events.subscribe();
        if owner_work_waiting(&svc, &context.tab_id).await {
            return;
        }
        let Ok(_permit) = session.gate.try_acquire() else {
            return;
        };
        let process = session.process.lock().clone();
        if let Some(process) = process {
            let target_svc = svc.clone();
            let runtime = session.clone();
            let target = context.tab_id.clone();
            let expected_process = process.clone();
            let guard: super::super::rpc::PrewriteGuard = std::sync::Arc::new(move || {
                if runtime.gate.is_closed()
                    || !engine::for_tab(&target)
                        .is_some_and(|current| std::sync::Arc::ptr_eq(&current, &runtime))
                    || engine::validate_binding(&target_svc, &runtime).is_err()
                    || super::super::login::session_login_binding(&target_svc, &target, &runtime)
                        != binding
                    || runtime.context.lock().active_turn_id.is_some()
                    || !runtime.turn_requests.lock().is_empty()
                    || !runtime
                        .process
                        .lock()
                        .as_ref()
                        .is_some_and(|current| std::sync::Arc::ptr_eq(current, &expected_process))
                {
                    return Err(RuntimeFailure::Superseded);
                }
                Ok(())
            });
            if guard().is_err() {
                return;
            }
            let probe = engine::run_auth_probe_guarded(
                &svc,
                &session,
                &process,
                context.thread_id.clone(),
                guard,
            );
            tokio::pin!(probe);
            // Unregister the canceled RPC before releasing the turn gate to the next input.
            loop {
                tokio::select! {
                    biased;
                    changed = dispatch.changed() => {
                        if changed.is_err() || owner_work_waiting(&svc, &context.tab_id).await {
                            return;
                        }
                    }
                    _ = &mut probe => return,
                }
            }
        }
    }));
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

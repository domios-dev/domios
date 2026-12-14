//! Keeps a runtime tab's provider-access state in step with its own turns.

use super::{engine, RuntimeEvent, RuntimeFailure, RuntimeTurnState, ServiceContext};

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
                if !session.completions.lock().contains(&thread, &turn) {
                    session.capacity_retry.lock().refused_turn = Some(turn);
                }
                return Ok(());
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
    let svc = svc.clone();
    tokio::task::spawn_blocking(move || {
        crate::service::provider_signals::observe_progress(
            &svc,
            &context.tab_id,
            &thread,
            &context.binding_nonce,
        );
    })
    .await
    .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))
}

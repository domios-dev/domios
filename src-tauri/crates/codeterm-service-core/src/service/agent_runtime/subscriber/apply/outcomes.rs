use super::*;
use crate::service::chat_send_transaction::{ChatSendState, RPC_MAY_HAVE_READ};
use std::collections::HashSet;

pub(super) async fn before_idle(
    svc: &ServiceContext,
    session: &Arc<Session>,
    event: &RuntimeEvent,
    evidence: &HashSet<(String, Option<String>)>,
) -> Result<(), RuntimeFailure> {
    let RuntimeEvent::TurnUpdated {
        thread_id,
        turn_id,
        state: RuntimeTurnState::Idle,
        detail,
        ..
    } = event
    else {
        return Ok(());
    };
    let context = session.context.lock().clone();
    if context.thread_id.as_ref() != Some(thread_id)
        || context.active_turn_id.is_none()
        || !super::super::super::model::accepts_turn_transition(
            context.active_turn_id.as_deref(),
            turn_id.as_deref(),
            &RuntimeTurnState::Idle,
        )
        || super::super::super::turn_requests::submit_owns_turn(session)
    {
        return Ok(());
    }
    let claims: Vec<_> = context
        .claimed_sends
        .iter()
        .filter(|claim| {
            claim.thread_id == *thread_id
                && !evidence.iter().any(|(id, _)| id == &claim.send_id)
                && svc
                    .chat_send_ledger
                    .status(&claim.send_id)
                    .is_some_and(|status| {
                        status.state == ChatSendState::Written
                            || status.state == ChatSendState::Unknown
                                && status
                                    .error
                                    .as_deref()
                                    .is_some_and(|error| error.starts_with(RPC_MAY_HAVE_READ))
                    })
        })
        .map(|claim| claim.send_id.clone())
        .collect();
    if claims.is_empty() {
        return Ok(());
    }
    let mut outcomes = claims.clone();
    for send in &claims {
        outcomes.extend(session.maps.lock().digest_members(send));
        if svc
            .chat_send_ledger
            .status(send)
            .is_some_and(|status| status.state == ChatSendState::Written)
        {
            if let Some(status) = svc
                .chat_send_ledger
                .note_rpc_turn_ended_unproven(send, *detail == Some(RuntimeTurnDetail::Interrupted))
            {
                svc.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
            }
        }
        super::super::super::inbound::sync_digest_members(svc, session, &context, send).await;
    }
    super::super::super::inbound::persist_outcomes(svc, outcomes).await?;
    engine::validate_binding(svc, session)?;
    let mut current = session.context.lock();
    if current.epoch != context.epoch {
        return Err(RuntimeFailure::Superseded);
    }
    current
        .claimed_sends
        .retain(|claim| !claims.contains(&claim.send_id));
    Ok(())
}

#[cfg(test)]
#[path = "outcomes/tests.rs"]
mod tests;

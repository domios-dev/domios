//! A prompt whose own reply arrived, but not in a form this host could read.

use super::*;

const UNREADABLE: &str = "The agent replied, but its reply could not be read";

pub(in crate::service::agent_runtime) async fn settle_stopped_reply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    pending: &PendingTurn,
    thread: &str,
    turn: &str,
    interrupted: bool,
) -> Result<(), RuntimeFailure> {
    if pending.input_only
        || pending.context.thread_id.as_deref() != Some(thread)
        || pending.turn != turn
        || !pending.witness.written()
        || pending.observed.load(Ordering::Acquire)
        || !svc
            .chat_send_ledger
            .status(&pending.send_id)
            .is_some_and(|status| {
                matches!(
                    status.state,
                    crate::service::chat_send_transaction::ChatSendState::Written
                        | crate::service::chat_send_transaction::ChatSendState::Unknown
                )
            })
    {
        return Ok(());
    }
    validate(svc, session, &pending.context)?;
    if let Some(status) = svc
        .chat_send_ledger
        .note_rpc_turn_ended_unproven(&pending.send_id, interrupted)
    {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
    let mut sends = session.maps.lock().digest_members(&pending.send_id);
    sends.push(pending.send_id.clone());
    super::super::inbound::sync_digest_members(svc, session, &pending.context, &pending.send_id)
        .await;
    super::super::inbound::persist_outcomes(svc, sends).await?;
    Ok(())
}

/// Decides it without the provider, whose error codes could read as a refusal before the write.
/// A receipt says nothing about the turn; a reply that ends turns still proves this one ended.
pub(super) fn failure(session: &Session, pending: &PendingTurn) -> RuntimeFailure {
    let ended = pending
        .context
        .thread_id
        .as_deref()
        .is_some_and(|thread| session.completions.lock().contains(thread, &pending.turn));
    if !pending.input_only && (ended || completes_with_events(session)) {
        return RuntimeFailure::WrittenAwaitingEvidence;
    }
    RuntimeFailure::InvalidFrame(UNREADABLE.into())
}

/// The turn stays with its completion event, the end of the process or a Stop.
pub(super) fn leaves_turn_open(
    pending: &PendingTurn,
    result: &Result<RuntimeResult, RuntimeFailure>,
) -> bool {
    !pending.input_only && matches!(result, Err(RuntimeFailure::WrittenAwaitingEvidence))
}

pub(super) async fn settle_send(svc: &ServiceContext, pending: &PendingTurn) {
    if !pending.observed.load(Ordering::Acquire) {
        refusal::explain_uncertain(svc, &pending.send_id, UNREADABLE).await;
    }
}

#[cfg(test)]
mod tests;

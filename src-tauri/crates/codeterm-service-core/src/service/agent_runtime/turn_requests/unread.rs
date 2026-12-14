//! A prompt whose own reply arrived, but not in a form this host could read.

use super::*;

const UNREADABLE: &str = "The agent replied, but its reply could not be read";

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

use super::*;
use crate::service::chat_send_transaction::ChatSendState;
use std::time::Duration;

pub(in crate::service::agent_runtime) async fn await_handoff_evidence(
    svc: &ServiceContext,
    tab: &str,
    send_id: &str,
    timeout: Duration,
) -> Result<(), String> {
    if svc
        .chat_send_ledger
        .status(send_id)
        .is_some_and(|status| status.state == ChatSendState::Sent)
    {
        return Ok(());
    }
    let Some(session) = engine::for_tab(tab) else {
        return Err("Runtime session unavailable while awaiting handoff evidence".into());
    };
    let Some(pending) = session.turn_requests.lock().get(send_id).cloned() else {
        return Err("No pending turn-scoped request for handoff".into());
    };
    let mut changes = session.control_changes.subscribe();
    let mut outcome = pending.outcome.subscribe();
    let mut cancelled = pending.cancelled.subscribe();
    let mut ended = session
        .process
        .lock()
        .as_ref()
        .map(|process| process.ended.clone());
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if svc
            .chat_send_ledger
            .status(send_id)
            .is_some_and(|status| status.state == ChatSendState::Sent)
        {
            return Ok(());
        }
        if let Some(result) = outcome.borrow_and_update().clone() {
            return match result {
                Ok(RuntimeResult::TurnAccepted { .. }) => Ok(()),
                Ok(_) => Err("Unexpected turn result while awaiting handoff evidence".into()),
                Err(reason) => Err(reason.to_string()),
            };
        }
        if *cancelled.borrow_and_update() {
            return Err("Handoff turn cancelled before confirmation".into());
        }
        if ended
            .as_mut()
            .is_some_and(|ended| ended.borrow_and_update().is_some())
        {
            return Err("Runtime process ended before handoff confirmation".into());
        }
        if !session.turn_requests.lock().contains_key(send_id) {
            return if svc
                .chat_send_ledger
                .status(send_id)
                .is_some_and(|status| status.state == ChatSendState::Sent)
            {
                Ok(())
            } else {
                Err("Turn request ended without own-session confirmation".into())
            };
        }
        tokio::select! {
            biased;
            changed = changes.changed() => {
                if changed.is_err() {
                    return Err("Runtime control channel closed".into());
                }
            }
            changed = outcome.changed() => {
                if changed.is_err() {
                    return Err("Handoff outcome channel closed".into());
                }
            }
            changed = cancelled.changed() => {
                if changed.is_err() {
                    return Err("Handoff cancel channel closed".into());
                }
            }
            ended_changed = async {
                if let Some(ended) = ended.as_mut() {
                    ended.changed().await
                } else {
                    std::future::pending().await
                }
            } => {
                if ended_changed.is_err() {
                    ended = None;
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                return Err("Timed out waiting for own-session handoff confirmation".into());
            }
        }
    }
}

//! Durable tracking of Stop-parked agent envelopes across owner continuation turns and restarts.

use super::super::engine::Session;
use crate::service::{
    pending_delivery_payloads::user_sends::{continuity::StopContinuation, UserSendRecord},
    ServiceContext,
};
use codeterm_plugin::agent_runtime::{RuntimeContext, RuntimeTurnDetail};

pub(super) fn mark_resume_digest_held(svc: &ServiceContext, record: &UserSendRecord) {
    svc.chat_send_ledger
        .zero_write_user_handoff(&record.send_id);
    if let Some(status) = svc
        .chat_send_ledger
        .set_user_pending_reason(&record.send_id, Some("held_resume_digest_unavailable"))
    {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
}

pub(in crate::service::agent_runtime) fn release_and_emit(
    svc: &ServiceContext,
    tab: &str,
) -> Result<Vec<String>, String> {
    let released = svc
        .pending_delivery_payloads
        .user_sends
        .release_held_after_stop(tab)?;
    for released_id in &released {
        if let Some(status) = svc
            .chat_send_ledger
            .set_user_pending_reason(released_id, None)
        {
            svc.ui.emit(
                "chat-send-status",
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
    }
    Ok(released)
}

/// Applies Stop's two rules for parked agent envelopes:
/// - With queued owner messages: arm a durable continuation so natural completion releases them.
/// - With no queued owner messages: clear any continuation so envelopes stay parked until a new owner send.
pub(in crate::service::agent_runtime) fn record_stop_policy(
    svc: &ServiceContext,
    tab: &str,
    thread_id: Option<String>,
) {
    let store = &svc.pending_delivery_payloads.user_sends;
    if !store.has_held_after_stop(tab) {
        let _ = store.set_stop_continuation(tab, None);
        return;
    }
    let first_owner = store
        .queued(tab)
        .ok()
        .and_then(|records| {
            records
                .into_iter()
                .find(|record| record.is_person_message() && !record.held_after_stop)
        })
        .map(|record| record.send_id);
    let next = first_owner.map(|send_id| StopContinuation {
        thread_id,
        turn_id: None,
        send_id: Some(send_id),
        submitted: false,
    });
    if let Err(reason) = store.set_stop_continuation(tab, next) {
        log::warn!("[tab-stop] persist stop continuation failed tab={tab}: {reason}");
    }
}

pub(in crate::service::agent_runtime) fn is_continuation_candidate(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    context: &RuntimeContext,
    record: &UserSendRecord,
) -> Result<bool, String> {
    if !record.is_person_message() {
        return Ok(false);
    }
    let pending_continuation = svc
        .pending_delivery_payloads
        .user_sends
        .stop_continuation(tab)?
        .filter(|c| !c.submitted);
    Ok(record.requeued_after_stop
        || pending_continuation.as_ref().is_some_and(|c| {
            c.send_id.is_none() || c.send_id.as_deref() == Some(record.send_id.as_str())
        })
        || session
            .maps
            .lock()
            .stop_batch_admissions(context)
            .is_some_and(|admissions| admissions.includes(record)))
}

/// Records a submitted Stop continuation ONLY after the submit succeeded (never on pre-submit claim),
/// binding only the turn id proven by the continuation's own start evidence; a fresh non-continuation
/// owner send releases parked envelopes (serving as fallback if completion proof can never arrive).
pub(super) fn on_submit_succeeded(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    context: &RuntimeContext,
    record: &UserSendRecord,
    joining_turn: bool,
    is_stop_continuation: bool,
) -> Result<(), String> {
    let store = &svc.pending_delivery_payloads.user_sends;
    if is_stop_continuation && !joining_turn && store.has_held_after_stop(tab) {
        let proven_turn = context.thread_id.as_deref().and_then(|thread| {
            session
                .maps
                .lock()
                .turn_opened_by(context.epoch, thread, &record.send_id)
        });
        let existing_turn = store
            .stop_continuation(tab)?
            .and_then(|current| {
                (current.send_id.as_deref() == Some(record.send_id.as_str()))
                    .then_some(current.turn_id)
            })
            .flatten();
        let bound_turn = proven_turn.or(existing_turn);
        if let (Some(thread), Some(turn)) = (context.thread_id.as_deref(), bound_turn.as_deref()) {
            if session.completions.lock().contains_natural(thread, turn) {
                let _ = release_and_emit(svc, tab)?;
                return Ok(());
            }
        }
        store.set_stop_continuation(
            tab,
            Some(StopContinuation {
                thread_id: context.thread_id.clone(),
                turn_id: bound_turn,
                send_id: Some(record.send_id.clone()),
                submitted: true,
            }),
        )?;
        return Ok(());
    }
    if record.is_person_message() && !is_stop_continuation {
        let _ = release_and_emit(svc, tab)?;
    }
    Ok(())
}

/// Binds the continuation's turn id from live own-session `SendEvidence` for its exact `send_id`.
pub(in crate::service::agent_runtime) fn bind_turn_from_evidence(
    svc: &ServiceContext,
    tab: &str,
    thread_id: &str,
    send_id: &str,
    turn_id: &str,
) {
    let store = &svc.pending_delivery_payloads.user_sends;
    let Ok(Some(mut current)) = store.stop_continuation(tab) else {
        return;
    };
    if current.send_id.as_deref() != Some(send_id) {
        return;
    }
    if current
        .thread_id
        .as_deref()
        .is_some_and(|expected| expected != thread_id)
    {
        return;
    }
    current.submitted = true;
    current.turn_id = Some(turn_id.to_owned());
    let _ = store.set_stop_continuation(tab, Some(current));
}

pub(in crate::service::agent_runtime) fn on_turn_ended(
    svc: &ServiceContext,
    tab: &str,
    thread_id: &str,
    turn_id: Option<&str>,
    detail: Option<RuntimeTurnDetail>,
) {
    let store = &svc.pending_delivery_payloads.user_sends;
    let Ok(Some(current)) = store.stop_continuation(tab) else {
        return;
    };
    if !current.submitted {
        return;
    }
    if current
        .thread_id
        .as_deref()
        .is_some_and(|expected| expected != thread_id)
    {
        return;
    }
    match detail {
        None => {
            // Never treat a missing turn id as a wildcard; require the continuation's exact turn.
            let Some(expected) = current.turn_id.as_deref() else {
                return;
            };
            if turn_id != Some(expected) {
                return;
            }
            match release_and_emit(svc, tab) {
                Ok(released) if !released.is_empty() => {
                    svc.wake_user_owner_on_state_change(tab);
                }
                Ok(_) => {}
                Err(reason) => {
                    log::warn!(
                        "[user-delivery] release after continuation failed tab={tab}: {reason}"
                    );
                }
            }
        }
        Some(RuntimeTurnDetail::Failed) => {
            if current.turn_id.is_none() || current.turn_id.as_deref() == turn_id {
                let _ = store.set_stop_continuation(tab, None);
            }
        }
        Some(_) => {}
    }
}

/// Releases parked envelopes after a daemon restart ONLY when the bound continuation turn id
/// has verified restored natural completion; missing turn ids are never wildcards.
pub(in crate::service::agent_runtime) fn reconcile_idle_after_restart(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
) -> bool {
    let (thread_id, active, epoch) = {
        let context = session.context.lock();
        (
            context.thread_id.clone(),
            context.active_turn_id.is_some(),
            context.epoch,
        )
    };
    if active
        || session.compaction.lock().busy(epoch)
        || super::super::turn_requests::waiting(session, epoch)
    {
        return false;
    }
    let Some(thread) = thread_id.as_deref() else {
        return false;
    };
    let store = &svc.pending_delivery_payloads.user_sends;
    let Ok(Some(current)) = store.stop_continuation(tab) else {
        return false;
    };
    if !current.submitted {
        return false;
    }
    let Some(expected_turn) = current.turn_id.as_deref() else {
        return false;
    };
    if current
        .thread_id
        .as_deref()
        .is_some_and(|expected| expected != thread)
    {
        return false;
    }
    if !session
        .completions
        .lock()
        .contains_natural(thread, expected_turn)
    {
        return false;
    }
    match release_and_emit(svc, tab) {
        Ok(released) => !released.is_empty(),
        Err(reason) => {
            log::warn!("[user-delivery] restart continuation release failed tab={tab}: {reason}");
            false
        }
    }
}

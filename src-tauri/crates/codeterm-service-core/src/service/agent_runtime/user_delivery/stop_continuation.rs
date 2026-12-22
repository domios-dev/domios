//! Durable tracking of Stop-parked agent envelopes across owner continuation turns and restarts.

use super::super::engine::Session;
use crate::service::{
    pending_delivery_payloads::user_sends::continuity::StopContinuation, ServiceContext,
};
use codeterm_plugin::agent_runtime::RuntimeTurnDetail;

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

pub(super) fn mark_submitted(
    svc: &ServiceContext,
    tab: &str,
    thread_id: Option<String>,
    send_id: &str,
) -> Result<Option<StopContinuation>, String> {
    let store = &svc.pending_delivery_payloads.user_sends;
    let previous = store.stop_continuation(tab)?;
    store.set_stop_continuation(
        tab,
        Some(StopContinuation {
            thread_id,
            turn_id: None,
            send_id: Some(send_id.to_owned()),
            submitted: true,
        }),
    )?;
    Ok(previous)
}

pub(super) fn bind_turn(svc: &ServiceContext, tab: &str, send_id: &str, turn_id: &str) {
    let store = &svc.pending_delivery_payloads.user_sends;
    if let Ok(Some(mut current)) = store.stop_continuation(tab) {
        if current.submitted && current.send_id.as_deref() == Some(send_id) {
            current.turn_id = Some(turn_id.to_owned());
            let _ = store.set_stop_continuation(tab, Some(current));
        }
    }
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
            if let (Some(expected), Some(actual)) = (current.turn_id.as_deref(), turn_id) {
                if expected != actual {
                    return;
                }
            }
            match release_and_emit(svc, tab) {
                Ok(released) if !released.is_empty() => {
                    svc.wake_user_owner_on_state_change(tab);
                }
                Ok(_) => {}
                Err(reason) => {
                    log::warn!("[user-delivery] release after continuation failed tab={tab}: {reason}");
                }
            }
        }
        Some(RuntimeTurnDetail::Failed) => {
            let _ = store.set_stop_continuation(tab, None);
        }
        Some(_) => {}
    }
}

/// Releases parked envelopes after a daemon restart if the submitted Stop continuation turn
/// already completed while the daemon was offline.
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
    let store = &svc.pending_delivery_payloads.user_sends;
    let Ok(Some(current)) = store.stop_continuation(tab) else {
        return false;
    };
    if !current.submitted {
        return false;
    }
    if current
        .thread_id
        .as_deref()
        .is_some_and(|expected| thread_id.as_deref() != Some(expected))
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

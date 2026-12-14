//! A limited peer's message never joins or ends the owner's work, so it waits for that work.

use super::super::{engine::Session, subscriber, turn_requests};
use super::trace_stage;
use crate::service::{
    messenger::InputProvenance, pending_delivery_payloads::user_sends::UserSendRecord,
    ServiceContext,
};
use codeterm_plugin::agent_runtime::AgentRuntimeEvent;
use std::sync::Arc;

pub(super) const BACKGROUND_HOLD: &str = "held_background_work";

pub(super) fn waits(record: &UserSendRecord) -> bool {
    record.input_provenance == InputProvenance::LimitedPeer
}

/// Why such a message cannot run now; only an agent whose submits own their turn is concerned.
/// Background work comes first, so the owner's own turns do not change the reason it was told with.
pub(super) fn hold(svc: &ServiceContext, tab: &str, session: &Session) -> Option<&'static str> {
    if !turn_requests::submit_owns_turn(session) {
        return None;
    }
    let works = svc
        .mux
        .read()
        .get_tab(tab)
        .is_some_and(|tab| !tab.provider_signals.background.running.is_empty());
    if works {
        return Some(BACKGROUND_HOLD);
    }
    turn_requests::holds_new_submit(session).then_some(turn_requests::ACTIVE_TURN_HOLD)
}

/// Marks the waiting messages, and tells once in the chat that one waits for background work.
pub(super) fn mark(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    queued: &[UserSendRecord],
    reason: &str,
) {
    let mut newly_held = false;
    for record in queued.iter().filter(|record| waits(record)) {
        svc.chat_send_ledger.restore_user_record(record);
        let Some(status) = svc
            .chat_send_ledger
            .set_user_pending_reason(&record.send_id, Some(reason))
        else {
            continue;
        };
        newly_held = true;
        trace_stage(
            &record.send_id,
            "send.held",
            tab,
            &record.authority.provider_id,
            "limited_peer",
        );
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
    if !newly_held || reason != BACKGROUND_HOLD {
        return;
    }
    let (thread_id, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone(), context.epoch)
    };
    let Some(thread_id) = thread_id else {
        return;
    };
    let notice = AgentRuntimeEvent::Notice {
        thread_id,
        message: "A message from a connected computer waits until the background work in this chat is done. Stop that work if the message should start now.".into(),
    };
    let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
    if let Err(error) = crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![notice],
        at,
    )) {
        log::debug!("[chat-send] tab={tab} waiting message not announced: {error}");
    }
}

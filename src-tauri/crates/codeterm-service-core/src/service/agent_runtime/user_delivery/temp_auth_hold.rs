//! Holds zero-write `access_temporary` refusals while a turn is running so the existing
//! `user_sends` queue retries once after the turn ends and notifies the sender if the idle
//! re-probe still fails.

use super::super::{engine::Session, transport};
use crate::service::{
    delivery_error::DeliveryError,
    message_gateway::{DeliveryClass, MessageBody, MessageOrigin, OutboundMessage},
    messenger::MessageEnvelope,
    pending_delivery_payloads::user_sends::UserSendRecord,
    ServiceContext,
};
use codeterm_plugin::agent_runtime::RuntimeContext;

pub(super) const TEMP_AUTH_PENDING_REASON: &str = "access_temporary";

pub(super) fn should_hold(
    zero_write: bool,
    active_turn: bool,
    error: &DeliveryError,
) -> bool {
    zero_write && active_turn && transport::temporary_auth_refused_before_write(error)
}

pub(super) fn is_held(svc: &ServiceContext, send_id: &str) -> bool {
    svc.chat_send_ledger
        .status(send_id)
        .is_some_and(|status| status.pending_reason.as_deref() == Some(TEMP_AUTH_PENDING_REASON))
}

pub(super) fn mark_held(svc: &ServiceContext, record: &UserSendRecord) {
    svc.chat_send_ledger.restore_user_record(record);
    if let Some(status) = svc
        .chat_send_ledger
        .set_user_pending_reason(&record.send_id, Some(TEMP_AUTH_PENDING_REASON))
    {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
}

pub(super) fn mark_queued_held(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    context: &RuntimeContext,
    head: &UserSendRecord,
) -> Result<(), String> {
    mark_held(svc, head);
    for other in svc.pending_delivery_payloads.user_sends.queued(tab)? {
        if other.send_id == head.send_id
            || other.held_after_stop
            || other.authority.provider_id != session.provider
            || other
                .authority
                .observed_session_id
                .as_deref()
                .is_some_and(|thread| context.thread_id.as_deref() != Some(thread))
        {
            continue;
        }
        mark_held(svc, &other);
    }
    Ok(())
}

pub(super) fn hold_while_turn_active(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    context: &RuntimeContext,
    head: &UserSendRecord,
) -> Result<bool, String> {
    if context.active_turn_id.is_none() || !head.input_provenance.work_origin().may_use_subscription()
    {
        return Ok(false);
    }
    let pending_temp = {
        let login = session.login.lock();
        login.temporary_subscription_scope.is_some()
            && login.lost_subscription_scope.is_none()
            && super::super::login::account::project(&login)["change"].is_null()
    };
    if !pending_temp {
        return Ok(false);
    }
    mark_queued_held(svc, tab, session, context, head)?;
    Ok(true)
}

fn sender_tab_from_envelope(text: &str, target_tab: &str) -> Option<String> {
    let frame = codeterm_wire::domios::parse_message(text)?;
    if frame.attr("from") != Some("tab") {
        return None;
    }
    frame
        .attr("tab")
        .map(str::trim)
        .filter(|sender| !sender.is_empty() && *sender != target_tab)
        .map(str::to_string)
}

/// Tells the originating tab when a previously queued envelope fails after its recipient's turn
/// ended and the idle account re-probe still returned a refusal.
pub(super) fn notify_sender_if_failed_after_hold(
    svc: &ServiceContext,
    target_tab: &str,
    record: &UserSendRecord,
    text: &str,
    was_held: bool,
    reason: &str,
) {
    if !was_held || record.is_person_message() {
        return;
    }
    let Some(sender_tab) = sender_tab_from_envelope(text, target_tab) else {
        return;
    };
    let target_title = svc
        .mux
        .read()
        .get_tab(target_tab)
        .map(|tab| tab.title.clone())
        .unwrap_or_else(|| target_tab.to_string());
    let body = format!(
        "[delivery failed] Message to tab {target_title} ({target_tab}) was not delivered after its turn ended: {reason}"
    );
    let idempotency_key = format!("temp-auth-failed:{}", record.send_id);
    let owner = svc.clone();
    crate::async_runtime::spawn_blocking(move || {
        if let Err(error) = owner.gateway.submit(
            &owner,
            OutboundMessage {
                target: sender_tab.clone(),
                body: MessageBody::Text { body },
                envelope: Some(MessageEnvelope::codeterm_reminder("delivery-failed")),
                class: DeliveryClass::SystemNotice,
                origin: MessageOrigin::System,
                idempotency_key: Some(idempotency_key),
            },
        ) {
            log::warn!(
                "[agent-delivery] failed-after-hold notice to {sender_tab} failed: {error:?}"
            );
        }
    });
}

#[cfg(test)]
mod tests;

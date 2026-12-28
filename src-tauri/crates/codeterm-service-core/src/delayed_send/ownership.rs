use super::*;
use crate::service::chat_send_transaction::{ChatSendState, ChatSendStatus};

struct Owner {
    runtime: bool,
    live: bool,
    status: Option<ChatSendStatus>,
}

fn lookup(
    svc: &crate::service::ServiceContext,
    message: &DelayedMessage,
) -> Result<Option<Owner>, String> {
    let claim = DelayedClaim::for_message(message);
    let runtime = svc
        .pending_delivery_payloads
        .user_sends
        .runtime_envelope_owner(
            &message.tab_id,
            &format!("runtime-envelope:{}", claim.delivery_key),
        )?;
    let native = svc
        .pending_delivery_payloads
        .agent_deliveries
        .delayed_envelope_owner(&message.tab_id, &format!("message:{}", claim.delivery_key))?;
    if runtime.is_some() && native.is_some() {
        return Err("Delivery retains more than one durable owner; resend refused".into());
    }
    if let Some((id, live)) = runtime {
        svc.restore_durable_user_statuses(&message.tab_id)?;
        return Ok(Some(Owner {
            runtime: true,
            live,
            status: svc.chat_send_ledger.status(&id),
        }));
    }
    Ok(native.map(|(status, live)| Owner {
        runtime: false,
        live,
        status: Some(status),
    }))
}

fn follow(
    svc: &crate::service::ServiceContext,
    message: &DelayedMessage,
    owner: Owner,
) -> Result<(), String> {
    let queue = svc.ext::<DelayedSendQueue>();
    let claim = DelayedClaim::for_message(message);
    if message.state == DelayedMessageState::Queued {
        queue.adopt_pending(&claim);
    }
    match owner.status.as_ref().map(|status| status.state.clone()) {
        Some(ChatSendState::Pending) => {
            queue.adopt_pending(&claim);
            if owner.runtime {
                svc.wake_user_owner(
                    &message.tab_id,
                    crate::service::parked_user_delivery::UserWake::Readiness,
                );
            } else {
                svc.wake_agent_deliveries_on_state_change(&message.tab_id);
            }
        }
        Some(ChatSendState::Written | ChatSendState::Sent) => {
            queue.finish_claimed_tick(&claim, now_ms(), None, None)?;
        }
        Some(ChatSendState::Failed) => {
            queue.finish_claimed_tick(
                &claim,
                now_ms(),
                owner
                    .status
                    .and_then(|status| status.error)
                    .or_else(|| Some("Delivery refused before write".into())),
                None,
            )?;
        }
        _ => queue.unconfirm_claim(&claim, "Delivery not confirmed".into())?,
    }
    emit_changed(svc, &message.tab_id);
    Ok(())
}

fn legacy_queued(message: &DelayedMessage) -> bool {
    message.admission_incarnation.is_none() && message.state == DelayedMessageState::Queued
}

pub(super) fn before_edit(svc: &crate::service::ServiceContext, id: &str) -> Result<(), String> {
    let message = svc
        .ext::<DelayedSendQueue>()
        .list(None)
        .into_iter()
        .find(|message| message.id == id)
        .ok_or("Delayed message not found")?;
    if legacy_queued(&message) {
        if let Some(owner) = lookup(svc, &message)? {
            follow(svc, &message, owner)?;
            return Err(
                "The original delivery still owns this message; check its outcome before editing."
                    .into(),
            );
        }
        if matches!(
            svc.ext::<DelayedSendQueue>()
                .claim_phase(&DelayedClaim::for_message(&message)),
            Some(ClaimPhase::Admitting)
        ) {
            svc.ext::<DelayedSendQueue>().unconfirm_claim(
                &DelayedClaim::for_message(&message),
                "Delivery not confirmed".into(),
            )?;
            return Err(
                "The original delivery is not confirmed; check its outcome before editing.".into(),
            );
        }
    }
    Ok(())
}

pub(super) fn delete(
    svc: &crate::service::ServiceContext,
    id: &str,
) -> Result<DelayedMessage, String> {
    let unresolved = "Cannot delete this message because it may already have been delivered.";
    let queue = svc.ext::<DelayedSendQueue>();
    let message = queue
        .list(None)
        .into_iter()
        .find(|message| message.id == id)
        .ok_or("Delayed message not found")?;
    match lookup(svc, &message)? {
        Some(owner) => {
            let status = owner.status.ok_or(unresolved)?;
            if status.state != ChatSendState::Failed
                && (owner.live || status.state == ChatSendState::Pending)
            {
                if owner.runtime {
                    let token = format!(
                        "runtime-envelope:{}",
                        DelayedClaim::for_message(&message).delivery_key
                    );
                    if !svc
                        .pending_delivery_payloads
                        .user_sends
                        .cancel_runtime_envelope(&message.tab_id, &token, &status.send_id)?
                    {
                        return Err(unresolved.into());
                    }
                    drop(svc.chat_send_ledger.take_user_submit_claim(&status.send_id));
                    if let Some(status) = svc
                        .chat_send_ledger
                        .expire_owned_before_write(&status.send_id, "cancelled_before_write")
                    {
                        svc.ui.emit(
                            "chat-send-status",
                            serde_json::to_value(status).unwrap_or_default(),
                        );
                    }
                    svc.wake_user_owner(
                        &message.tab_id,
                        crate::service::parked_user_delivery::UserWake::Readiness,
                    );
                } else {
                    let store = &svc.pending_delivery_payloads.agent_deliveries;
                    if !store
                        .refuse_held(&message.tab_id, &status.send_id, "cancelled_before_write")
                        .map_err(|_| unresolved.to_string())?
                    {
                        return Err(unresolved.into());
                    }
                    store.discard_expired(&message.tab_id, &status.send_id)?;
                }
            } else if status.state != ChatSendState::Failed {
                return Err(unresolved.into());
            }
        }
        None if matches!(
            message.state,
            DelayedMessageState::Sending | DelayedMessageState::Unconfirmed
        ) =>
        {
            return Err(unresolved.into());
        }
        None => {}
    }
    queue.delete_checked(id, Some(&message))
}

pub(super) fn claim_manual(svc: &ServiceState, id: &str) -> Result<Option<DelayedMessage>, String> {
    let queue = svc.ext::<DelayedSendQueue>();
    let message = queue
        .list(None)
        .into_iter()
        .find(|message| message.id == id)
        .ok_or("Delayed message not found")?;
    if let Some(owner) = lookup(svc, &message)? {
        let pending = owner.live
            || owner.status.as_ref().is_some_and(|status| {
                matches!(
                    status.state,
                    ChatSendState::Pending | ChatSendState::Written | ChatSendState::Sent
                )
            });
        if pending {
            if let Err(error) = follow(svc, &message, owner) {
                let _ = queue.unconfirm_claim(
                    &DelayedClaim::for_message(&message),
                    format!("Delivery not confirmed: {error}"),
                );
                return Err(error);
            }
            return Ok(None);
        }
    }
    queue.claim_now(id).map(Some)
}

pub(super) fn recover(svc: &ServiceState) {
    let queue = svc.ext::<DelayedSendQueue>();
    for message in queue.list(None).into_iter().filter(|message| {
        matches!(
            message.state,
            DelayedMessageState::Sending | DelayedMessageState::Unconfirmed
        ) || legacy_queued(message)
            || queue
                .claim_phase(&DelayedClaim::for_message(message))
                .is_some()
    }) {
        let claim = DelayedClaim::for_message(&message);
        let recovered = (|| match lookup(svc, &message)? {
            Some(owner) => follow(svc, &message, owner),
            None if queue.release_waiting_claim(&claim)? => Ok(()),
            None if legacy_queued(&message) && queue.claim_phase(&claim).is_none() => Ok(()),
            None => queue.unconfirm_claim(&claim, "Delivery not confirmed after restart".into()),
        })();
        if let Err(error) = recovered {
            let visible = queue.unconfirm_claim(&claim, format!("Delivery not confirmed: {error}"));
            log::warn!(
                "[delayed_send] recovery retained {}: {error}; visibility={visible:?}",
                message.id
            );
        }
        emit_changed(svc, &message.tab_id);
    }
}

#[cfg(test)]
mod tests;

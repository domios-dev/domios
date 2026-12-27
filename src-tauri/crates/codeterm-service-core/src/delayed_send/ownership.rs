use super::*;
use crate::service::chat_send_transaction::{ChatSendState, ChatSendStatus};

struct Owner {
    runtime: bool,
    live: bool,
    status: Option<ChatSendStatus>,
}

fn lookup(svc: &ServiceState, message: &DelayedMessage) -> Result<Option<Owner>, String> {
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

fn follow(svc: &ServiceState, message: &DelayedMessage, owner: Owner) -> Result<(), String> {
    let queue = svc.ext::<DelayedSendQueue>();
    let claim = DelayedClaim::for_message(message);
    match owner.status.as_ref().map(|status| status.state.clone()) {
        Some(ChatSendState::Pending) => {
            queue.adopt_pending(&claim)?;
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
        ) || queue
            .claim_phase(&DelayedClaim::for_message(message))
            .is_some()
    }) {
        let claim = DelayedClaim::for_message(&message);
        let recovered = (|| match lookup(svc, &message)? {
            Some(owner) => follow(svc, &message, owner),
            None if queue.release_waiting_claim(&claim)? => Ok(()),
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

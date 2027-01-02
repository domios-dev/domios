use super::*;

pub(super) fn emit(svc: &ServiceContext, status: impl serde::Serialize) {
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(status).unwrap_or_default(),
    );
}

pub(super) fn matches(receipt: &InboundBoundaryReceipt, pending: &PendingBoundary) -> bool {
    receipt.identity == pending.identity
        && receipt.send_ids
            == pending
                .records
                .iter()
                .map(|record| record.send_id.clone())
                .collect::<Vec<_>>()
}

pub(super) fn terminal(receipt: &InboundBoundaryReceipt, pending: &PendingBoundary) -> bool {
    if receipt.state == InboundBoundaryState::RefusedBeforeAcceptance {
        return receipt.identity == pending.identity
            && (receipt.send_ids.is_empty() || matches(receipt, pending));
    }
    matches(receipt, pending)
        && match receipt.state {
            InboundBoundaryState::Consumed => !pending.records.is_empty(),
            InboundBoundaryState::Released => pending.records.is_empty(),
            _ => false,
        }
}

pub(super) fn release(
    svc: &ServiceContext,
    bound: &BoundSession,
    session: &str,
    pending: &PendingBoundary,
) {
    for record in &pending.records {
        claims::release_handoff(
            svc,
            &bound.tab_id,
            &svc.pending_delivery_payloads.user_sends,
            record,
            &binding(bound, session),
        );
    }
}

pub(super) fn uncertain(svc: &ServiceContext, pending: &PendingBoundary) {
    for record in &pending.records {
        if !pending.retired {
            claims::retire_claim(svc, &record.authority.tab_id, record);
        }
        if let Some(status) = svc.chat_send_ledger.mark_rpc_uncertain(&record.send_id) {
            emit(svc, status);
        }
        claims::persist_outcome(svc, &record.send_id);
    }
}

pub(super) fn deliver(
    svc: &ServiceContext,
    bound: &BoundSession,
    session: &str,
    pending: &PendingBoundary,
) {
    for record in &pending.records {
        if !pending.retired {
            claims::retire_claim_delivered(svc, &record.authority.tab_id, record);
        }
        if let Some(status) = svc.chat_send_ledger.mark_rpc_accepted(&record.send_id) {
            emit(svc, status);
        }
        svc.chat_send_ledger.trace_rpc_turn(
            &bound.tab_id,
            session,
            &bound.binding_nonce,
            &record.send_id,
            &format!("run:{}", pending.identity.run),
            &record.authority.provider_id,
        );
        if let Some(status) = svc.chat_send_ledger.confirm_rpc_send(
            &bound.tab_id,
            session,
            &bound.binding_nonce,
            &record.send_id,
            Some(&record.send_id),
        ) {
            emit(svc, status);
        }
        claims::persist_outcome(svc, &record.send_id);
    }
}

pub(super) fn reconcile(svc: &ServiceContext, plugin: &str, session: &str, bound: &BoundSession) {
    let identities = bound
        .inbound
        .state
        .lock()
        .uncertain
        .iter()
        .map(|pending| pending.identity.clone())
        .collect::<Vec<_>>();
    for identity in identities {
        if !authority::current(svc, plugin, session, bound) {
            return;
        }
        let Ok(receipt) = bound
            .provider
            .inbound_boundary_status(session, &identity.boundary_id)
        else {
            continue;
        };
        let pending = {
            let mut state = bound.inbound.state.lock();
            let Some(index) = state.uncertain.iter().position(|pending| {
                pending.identity == identity
                    && matches(&receipt, pending)
                    && (receipt.state == InboundBoundaryState::Consumed
                        && !pending.records.is_empty()
                        || receipt.state == InboundBoundaryState::Released
                            && pending.records.is_empty())
            }) else {
                continue;
            };
            state.uncertain.remove(index).unwrap()
        };
        if receipt.state == InboundBoundaryState::Consumed {
            deliver(svc, bound, session, &pending);
        }
        completed(bound, pending.identity);
    }
}

pub(in crate::service::tab_transport_chat) fn expire_queued(
    svc: &ServiceContext,
    tab: &str,
    nonce: Option<&str>,
    reason: &str,
) -> Result<(), String> {
    let store = &svc.pending_delivery_payloads.user_sends;
    for record in store.queued(tab)? {
        if nonce.is_some_and(|nonce| nonce != record.authority.binding_nonce) {
            continue;
        }
        expire_record(svc, &record, reason)?;
    }
    Ok(())
}

pub(super) fn expire_record(
    svc: &ServiceContext,
    record: &UserSendRecord,
    reason: &str,
) -> Result<(), String> {
    svc.chat_send_ledger.restore_user_record(record);
    if svc
        .pending_delivery_payloads
        .user_sends
        .discard_queued_from_ended_launch(record)?
    {
        if let Some(status) = svc
            .chat_send_ledger
            .expire_owned_before_write(&record.send_id, reason)
        {
            emit(svc, status);
        }
    }
    Ok(())
}

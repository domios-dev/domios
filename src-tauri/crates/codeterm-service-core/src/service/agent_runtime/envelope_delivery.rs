use crate::service::{
    chat_send_transaction::{ChatSendState, ChatSendStatus},
    messenger::Delivery,
    ServiceContext,
};

fn outcome(status: ChatSendStatus) -> Result<Delivery, String> {
    match status.state {
        ChatSendState::Pending => Ok(Delivery::Pending {
            delivery_id: status.send_id,
        }),
        ChatSendState::Unknown => Ok(Delivery::Unconfirmed {
            delivery_id: status.send_id,
        }),
        ChatSendState::Written | ChatSendState::Sent => Ok(Delivery::ChatBackend {
            message_id: status.send_id,
        }),
        ChatSendState::Failed => Err(status
            .error
            .unwrap_or_else(|| "Runtime envelope was not delivered".into())),
    }
}

pub(super) fn send(
    svc: &ServiceContext,
    tab: &str,
    frame: &crate::service::messenger::FramedDelivery,
    token: &str,
    observer: Option<crate::service::messenger::DeliveryWriteObserver>,
) -> Result<Delivery, String> {
    let rendered = frame.to_message();
    let input = rendered.as_str();
    let delayed_owner = crate::delayed_send::runtime_before_wake(svc, observer.as_ref())?;
    svc.wake_frozen_tab(tab)?;
    let token = format!("runtime-envelope:{token}");
    svc.restore_durable_user_statuses(tab)?;
    let store = &svc.pending_delivery_payloads.user_sends;
    let existing = store.runtime_envelope_id(tab, &token)?;
    if delayed_owner
        .as_ref()
        .is_some_and(|id| existing.as_ref() != Some(id))
    {
        return Err(
            "submit_unconfirmed: original delayed runtime admission could not be established"
                .into(),
        );
    }
    if let Some(id) = existing {
        crate::delayed_send::runtime_admitted(svc, observer.as_ref(), &id)?;
        let status = svc
            .chat_send_ledger
            .status(&id)
            .ok_or("Durable runtime envelope receipt unavailable")?;
        if status.state == ChatSendState::Pending {
            svc.drain_user_owner(tab)?;
        }
        let status = svc
            .chat_send_ledger
            .status(&id)
            .ok_or("Durable runtime envelope status unavailable")?;
        record_write(svc, &status)?;
        return outcome(status);
    }
    // During automatic recovery the envelope is held for the relaunch, not refused by the transient degrade.
    if !svc.chatbackend_inbound_supported(tab)
        && !svc.runtime_recovery_owns_sends(tab)
        && super::user_delivery::ready_session(svc, tab).is_none()
    {
        crate::async_runtime::block_on(super::engine::ensure(svc, tab))
            .map_err(|reason| super::transport::before_write(tab, reason).ledger_message())?;
    }
    crate::delayed_send::runtime_before_admission(svc, observer.as_ref())?;
    let reservation = svc.reserve_user_send(tab, Some(token))?;
    if reservation.wait_existing()? {
        crate::delayed_send::runtime_admitted(svc, observer.as_ref(), &reservation.send_id)?;
        let status = svc
            .chat_send_ledger
            .status(&reservation.send_id)
            .ok_or("Runtime envelope receipt unavailable")?;
        if status.state == ChatSendState::Pending {
            svc.wake_user_owner(
                tab,
                crate::service::parked_user_delivery::UserWake::Readiness,
            );
        }
        record_write(svc, &status)?;
        return outcome(status);
    }
    let store = &svc.pending_delivery_payloads.user_sends;
    svc.require_chatbackend_inbound_input(
        tab,
        &crate::service::messenger::AgentInput::Framed(frame.clone()),
        false,
    )?;
    let record =
        store.admit_runtime_envelope(&reservation, input, observer.clone(), frame.provenance())?;
    crate::delayed_send::runtime_admitted(svc, observer.as_ref(), &record.send_id)?;
    let status = svc.chat_send_ledger.admit_user(&record);
    let status = svc
        .chat_send_ledger
        .attach_system_send(
            &record.send_id,
            input,
            chrono::Utc::now().timestamp_millis().max(0) as u64,
        )
        .unwrap_or(status);
    svc.ui.emit(
        "chat-send-status",
        serde_json::to_value(&status).unwrap_or_default(),
    );
    drop(reservation);
    super::engine::note_send_admission(tab);
    svc.drain_user_owner(tab)?;
    let status = svc
        .chat_send_ledger
        .status(&record.send_id)
        .ok_or("Runtime envelope outcome unavailable")?;
    outcome(status)
}

pub(super) fn record_write(svc: &ServiceContext, status: &ChatSendStatus) -> Result<(), String> {
    if let Some(claim) = svc
        .pending_delivery_payloads
        .user_sends
        .delayed_terminal_observer(status)?
    {
        crate::delayed_send::complete_claim_outcome(
            svc,
            &status.tab_id,
            &claim,
            status.state == ChatSendState::Unknown,
            status.error.clone(),
        )?;
    }
    let observation = svc
        .pending_delivery_payloads
        .user_sends
        .take_runtime_write_observer(status);
    match observation {
        Ok(Some(observer)) => {
            svc.record_runtime_delivery_written(&status.tab_id, &status.send_id, observer)
        }
        Ok(None) => {}
        Err(reason) => {
            if let Some(session) = super::engine::for_tab(&status.tab_id) {
                if super::engine::validate_binding(svc, &session).is_ok() {
                    let epoch = session.state.lock().epoch;
                    session.state.lock().degrade(
                        epoch,
                        &super::model::RuntimeFailure::HookFailed(reason.clone()),
                    );
                    super::engine::publish_degraded(svc, &status.tab_id, &session);
                }
            }
            return Err(reason);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepted_runtime_status_is_written_and_exact_live_evidence_is_delivered() {
        let ledger = crate::service::chat_send_transaction::ChatSendLedger::default();
        let pending = ledger.try_start("tab", "opaque", None).unwrap();
        assert!(ledger.bind_rpc_send(
            &pending.send_id,
            crate::service::chat_send_transaction::SendLiveBinding {
                session_id: Some("thread".into()),
                binding_nonce: Some("nonce".into()),
            }
        ));
        let accepted = ledger.mark_rpc_accepted(&pending.send_id).unwrap();
        assert!(
            matches!(outcome(accepted).unwrap(), Delivery::ChatBackend {message_id} if message_id == pending.send_id)
        );
        let finished = ledger.finish(&pending.send_id, Ok(())).unwrap();
        assert!(
            matches!(outcome(finished).unwrap(), Delivery::ChatBackend {message_id} if message_id == pending.send_id)
        );
        assert!(ledger
            .confirm_rpc_send(
                "tab",
                "foreign",
                "nonce",
                &pending.send_id,
                Some("provider-item")
            )
            .is_none());
        let delivered = ledger
            .confirm_rpc_send(
                "tab",
                "thread",
                "nonce",
                &pending.send_id,
                Some("provider-item"),
            )
            .unwrap();
        assert_eq!(delivered.state, ChatSendState::Sent);
        assert!(
            matches!(outcome(delivered).unwrap(), Delivery::ChatBackend {message_id} if message_id == pending.send_id)
        );
    }
    #[test]
    fn repeated_uncertain_receipt_is_pending_until_exact_evidence() {
        let ledger = crate::service::chat_send_transaction::ChatSendLedger::default();
        let status = ledger.try_start("tab", "opaque", None).unwrap();
        assert!(
            matches!(outcome(status.clone()).unwrap(), Delivery::Pending {delivery_id} if delivery_id == status.send_id)
        );
        let uncertain = ledger
            .finish(&status.send_id, Err("submit_unconfirmed: opaque".into()))
            .unwrap();
        assert_eq!(uncertain.state, ChatSendState::Unknown);
        for receipt in [uncertain.clone(), uncertain] {
            assert!(
                matches!(outcome(receipt).unwrap(), Delivery::Unconfirmed { delivery_id } if delivery_id == status.send_id)
            );
        }
        let delivered = ledger.confirm_send(&status.send_id).unwrap();
        assert!(
            matches!(outcome(delivered).unwrap(), Delivery::ChatBackend {message_id} if message_id == status.send_id)
        );
    }
    #[test]
    fn provider_busy_refusal_of_a_written_prompt_reaches_the_caller_as_unconfirmed() {
        let ledger = crate::service::chat_send_transaction::ChatSendLedger::default();
        let pending = ledger.try_start("tab", "opaque", None).unwrap();
        assert!(ledger.bind_rpc_send(
            &pending.send_id,
            crate::service::chat_send_transaction::SendLiveBinding {
                session_id: Some("thread".into()),
                binding_nonce: Some("nonce".into()),
            }
        ));
        let refused = ledger.mark_rpc_uncertain(&pending.send_id).unwrap();
        assert_eq!(refused.error, None);
        assert!(
            matches!(outcome(refused).unwrap(), Delivery::Unconfirmed { delivery_id } if delivery_id == pending.send_id)
        );
        let late = ledger
            .finish(&pending.send_id, Err("submit_unconfirmed: opaque".into()))
            .unwrap();
        assert!(matches!(
            outcome(late).unwrap(),
            Delivery::Unconfirmed { .. }
        ));
    }

    #[test]
    fn preflight_sign_in_required_classifies_as_zero_write_refusal_not_transport_error() {
        let message = crate::service::agent_runtime::transport::before_write(
            "tab",
            crate::service::agent_runtime::model::RuntimeFailure::SignInRequired,
        )
        .ledger_message();
        let gateway = crate::service::message_gateway::classify("tab", message);
        assert!(
            matches!(
                gateway,
                crate::service::message_gateway::DeliveryError::BusyRefused { .. }
            ),
            "unexpected gateway classification: {gateway:?}"
        );
        let rendered = gateway.to_string();
        assert!(!rendered.starts_with("transport error:"));
        let structured =
            crate::service::delivery_error::DeliveryError::from_opaque("tab", rendered);
        assert!(matches!(
            structured,
            crate::service::delivery_error::DeliveryError::TabBusyRefused { .. }
        ));
        assert!(!structured.bytes_written());
        assert_eq!(structured.status(), axum::http::StatusCode::CONFLICT);
    }
}

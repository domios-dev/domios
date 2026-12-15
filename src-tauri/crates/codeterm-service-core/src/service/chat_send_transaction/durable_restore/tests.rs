use super::*;

fn receipt(id: &str, sequence: u64) -> UserSendReceipt {
    UserSendReceipt {
        send_id: id.into(),
        tab_id: "tab".into(),
        client_token: Some(format!("token-{id}")),
        ledger_sequence: sequence,
        state: ReceiptState::Failed,
        reason: None,
        queue_edit: None,
        provider_id: None,
        session_id: None,
    }
}

#[test]
fn receipt_listing_restores_both_failures_in_order_with_tokens_after_a_new_session_send() {
    let ledger = ChatSendLedger::default();
    let first = receipt("first", 1);
    let second = receipt("second", 2);
    for item in [&second, &first, &second, &first] {
        ledger.restore_user_receipt(item);
    }
    let new_send = ledger
        .try_start("tab", "opaque-new-session-turn", None)
        .unwrap();
    let statuses = ledger.reconcile("tab");
    assert_eq!(
        statuses
            .iter()
            .map(|status| status.send_id.as_str())
            .collect::<Vec<_>>(),
        ["first", "second", new_send.send_id.as_str()]
    );
    for (status, receipt) in statuses.iter().zip([first, second]) {
        assert_eq!(status.state, ChatSendState::Failed);
        assert_eq!(status.correlation_id, receipt.client_token);
        assert_eq!(status.error.as_deref(), Some("launch_ended_before_write"));
    }
}

#[test]
fn durable_failure_can_end_only_an_inactive_held_status() {
    for current in [
        ChatSendState::Pending,
        ChatSendState::Written,
        ChatSendState::Unknown,
        ChatSendState::Sent,
        ChatSendState::Failed,
    ] {
        for active in [false, true] {
            for receipt in [ReceiptState::Failed, ReceiptState::Degraded] {
                assert_eq!(
                    receipt_ends_held_status(&current, active, receipt),
                    current == ChatSendState::Pending && !active
                );
            }
            assert!(!receipt_ends_held_status(
                &current,
                active,
                ReceiptState::Uncertain
            ));
            assert!(!receipt_ends_held_status(
                &current,
                active,
                ReceiptState::Delivered
            ));
        }
    }
}

#[test]
fn receipt_reconciliation_repairs_a_missed_settlement_on_an_existing_held_ledger() {
    let ledger = ChatSendLedger::default();
    let first = ledger.try_start("tab", "opaque-first", None).unwrap();
    let second = ledger.try_start("tab", "opaque-second", None).unwrap();
    for status in [&first, &second] {
        ledger.attach_client_token(&status.send_id, format!("token-{}", status.send_id));
        ledger.restore_user_receipt(&receipt(&status.send_id, status.sequence));
    }
    let statuses = ledger.reconcile("tab");
    assert_eq!(statuses.len(), 2);
    assert!(statuses
        .iter()
        .all(|status| status.state == ChatSendState::Failed));
    assert!(statuses
        .iter()
        .all(|status| status.correlation_id.is_some()));
}

#[test]
fn uncertain_receipt_ends_a_held_status_without_exposing_retry() {
    let ledger = ChatSendLedger::default();
    let held = ledger.try_start("tab", "opaque-payload", None).unwrap();
    let mut settled = receipt(&held.send_id, held.sequence);
    settled.state = ReceiptState::Uncertain;
    ledger.restore_user_receipt(&settled);
    let status = ledger.status(&held.send_id).unwrap();
    assert_eq!(status.state, ChatSendState::Unknown);
    assert_eq!(status.error, None);
    assert_eq!(status.pending_reason, None);
}

#[test]
fn uncertain_receipt_preserves_live_rpc_handoff_and_acknowledgement() {
    for accepted in [false, true] {
        let ledger = ChatSendLedger::default();
        let send = ledger.try_start("tab", "opaque", None).unwrap();
        assert!(ledger.bind_rpc_send(
            &send.send_id,
            super::super::SendLiveBinding {
                session_id: Some("thread".into()),
                binding_nonce: Some("nonce".into()),
            }
        ));
        if accepted {
            ledger.mark_rpc_accepted(&send.send_id).unwrap();
        }
        let mut durable = receipt(&send.send_id, send.sequence);
        durable.state = ReceiptState::Uncertain;
        ledger.restore_user_receipt(&durable);
        assert_eq!(
            ledger.status(&send.send_id).unwrap().state,
            if accepted {
                ChatSendState::Written
            } else {
                ChatSendState::Pending
            }
        );
        assert!(!ledger.bind_rpc_send(&send.send_id, Default::default()));
        assert!(ledger
            .confirm_rpc_send("tab", "foreign", "nonce", &send.send_id, Some("item"))
            .is_none());
        assert_eq!(
            ledger
                .confirm_rpc_send("tab", "thread", "nonce", &send.send_id, Some("item"))
                .unwrap()
                .state,
            ChatSendState::Sent
        );
        ledger.restore_user_receipt(&durable);
        assert_eq!(
            ledger.status(&send.send_id).unwrap().state,
            ChatSendState::Sent
        );
    }
}

#[test]
fn durable_exact_delivery_upgrades_an_existing_uncertain_status() {
    let ledger = ChatSendLedger::default();
    let send = ledger.try_start("tab", "opaque", None).unwrap();
    let mut durable = receipt(&send.send_id, send.sequence);
    durable.state = ReceiptState::Uncertain;
    ledger.restore_user_receipt(&durable);
    durable.state = ReceiptState::Delivered;
    ledger.restore_user_receipt(&durable);
    assert_eq!(
        ledger.status(&send.send_id).unwrap().state,
        ChatSendState::Sent
    );
}

#[test]
fn a_withdrawn_receipt_restores_as_proven_unread() {
    let ledger = ChatSendLedger::default();
    let mut withdrawn = receipt("withdrawn", 1);
    withdrawn.state = ReceiptState::Withdrawn;
    ledger.restore_user_receipt(&withdrawn);
    let status = ledger.status("withdrawn").unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    assert_eq!(
        status.error.as_deref(),
        Some(super::super::RPC_WITHDRAWN_UNREAD)
    );
}

#[test]
fn a_message_kept_by_an_agent_of_an_earlier_launch_no_longer_waits_to_be_read() {
    let ledger = ChatSendLedger::default();
    let mut kept = receipt("kept", 1);
    kept.state = ReceiptState::Uncertain;
    kept.reason = Some(format!("{}: opaque", super::super::RPC_KEPT_BY_AGENT));
    for _ in 0..2 {
        ledger.restore_user_receipt(&kept);
        let status = ledger.status("kept").unwrap();
        assert_eq!(status.state, ChatSendState::Unknown);
        assert!(status
            .error
            .unwrap()
            .starts_with(super::super::RPC_MAY_HAVE_READ));
    }
}

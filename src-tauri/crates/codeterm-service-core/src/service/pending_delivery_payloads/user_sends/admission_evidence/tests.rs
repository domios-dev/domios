use super::*;

#[test]
fn non_durable_backend_reports_own_ledger_presence_without_fabricating_absence() {
    let evidence = UserSendStore::non_durable_admission_evidence(
        &["known".into(), "missing".into()],
        &["known".into()],
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(evidence).unwrap(),
        serde_json::json!([
            {"correlationId": "known", "evidence": "present"},
            {"correlationId": "missing", "evidence": "not_applicable"},
        ])
    );
    assert!(UserSendStore::non_durable_admission_evidence(&vec!["x".into(); 65], &[]).is_err());
}

#[test]
fn absence_requires_complete_healthy_history_and_no_admission() {
    for present in [false, true] {
        for complete in [false, true] {
            for failed in [false, true] {
                assert_eq!(
                    admission_evidence(present, complete, failed),
                    if present {
                        "present"
                    } else if complete && !failed {
                        "absent"
                    } else {
                        "unknown"
                    }
                );
            }
        }
    }
}

#[test]
fn receipts_ledger_and_in_flight_admissions_are_never_reported_absent() {
    let temp = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(temp.path()).unwrap();
    let tab = store.tab("tab");
    {
        let mut data = tab.data.lock();
        store
            .load(&tab, &mut data)
            .unwrap()
            .index
            .receipts
            .push(continuity::UserSendReceipt {
                send_id: "settled".into(),
                tab_id: "tab".into(),
                client_token: Some("durable".into()),
                ledger_sequence: 1,
                state: continuity::ReceiptState::Delivered,
                reason: None,
                queue_edit: None,
                provider_id: None,
                session_id: None,
            });
    }
    tab.admissions
        .lock()
        .tokens
        .insert("pending".into(), "pending-send".into(), 2)
        .unwrap();
    let tokens = vec![
        "durable".into(),
        "ledger".into(),
        "pending".into(),
        "missing".into(),
    ];
    let evidence = store
        .admission_evidence("tab", &tokens, &["ledger".into()])
        .unwrap();
    assert_eq!(
        evidence
            .iter()
            .map(|item| item.evidence)
            .collect::<Vec<_>>(),
        ["present", "present", "present", "absent"]
    );
    tab.data.lock().as_mut().unwrap().index.next_sequence = 258;
    assert_eq!(
        store.admission_evidence("tab", &tokens, &[]).unwrap()[3].evidence,
        "unknown"
    );
}

#[test]
fn token_outcome_proves_delivery_or_waiting_and_skips_failed_or_dismissed() {
    let temp = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(temp.path()).unwrap();
    let tab = store.tab("tab");
    let matched_row = MatchedRow {
        source: crate::service::chat_send_transaction::structured_source_row("sess", "item-1")
            .unwrap(),
        ordinal: 1,
    };
    {
        let mut data = tab.data.lock();
        let index = &mut store.load(&tab, &mut data).unwrap().index;
        index.receipts.push(continuity::UserSendReceipt {
            send_id: "send-delivered-claim".into(),
            tab_id: "tab".into(),
            client_token: Some("tok-delivered-claim".into()),
            ledger_sequence: 1,
            state: continuity::ReceiptState::Delivered,
            reason: None,
            queue_edit: None,
            provider_id: None,
            session_id: None,
        });
        index.source_claims.push(
            crate::service::chat_send_transaction::SendRowClaim {
                send_id: "send-delivered-claim".into(),
                tab_id: "tab".into(),
                client_token: Some("tok-delivered-claim".into()),
                ledger_sequence: 1,
                matched_row: matched_row.clone(),
            },
        );
        index.receipts.push(continuity::UserSendReceipt {
            send_id: "send-delivered-rowless".into(),
            tab_id: "tab".into(),
            client_token: Some("tok-delivered-rowless".into()),
            ledger_sequence: 2,
            state: continuity::ReceiptState::Delivered,
            reason: None,
            queue_edit: None,
            provider_id: None,
            session_id: None,
        });
        index.receipts.push(continuity::UserSendReceipt {
            send_id: "send-failed".into(),
            tab_id: "tab".into(),
            client_token: Some("tok-failed".into()),
            ledger_sequence: 3,
            state: continuity::ReceiptState::Failed,
            reason: Some("launch_ended_before_write".into()),
            queue_edit: None,
            provider_id: None,
            session_id: None,
        });
        index.receipts.push(continuity::UserSendReceipt {
            send_id: "send-dismissed".into(),
            tab_id: "tab".into(),
            client_token: Some("tok-dismissed".into()),
            ledger_sequence: 4,
            state: continuity::ReceiptState::Delivered,
            reason: None,
            queue_edit: None,
            provider_id: None,
            session_id: None,
        });
        index.dismissals.push(dismissal::UserSendDismissal {
            send_id: "send-dismissed".into(),
            send: dismissal::DismissedBubble {
                id: "bubble-dismissed".into(),
                correlation_id: "tok-dismissed".into(),
                content: "dismissed".into(),
                sent_at_ms: 1,
                echo: None,
            },
        });
    }
    tab.admissions
        .lock()
        .tokens
        .insert("tok-waiting".into(), "send-waiting".into(), 5)
        .unwrap();

    let tokens = vec![
        "tok-delivered-claim".into(),
        "tok-delivered-rowless".into(),
        "tok-waiting".into(),
        "tok-failed".into(),
        "tok-dismissed".into(),
        "tok-missing".into(),
    ];
    let result = store.admission_evidence("tab", &tokens, &[]).unwrap();
    assert_eq!(result[0].outcome, Some(DurableTokenOutcome::Delivered));
    assert_eq!(result[0].matched_row, Some(matched_row));
    assert_eq!(result[1].outcome, Some(DurableTokenOutcome::Delivered));
    assert_eq!(result[1].matched_row, None);
    assert_eq!(result[2].outcome, Some(DurableTokenOutcome::Waiting));
    assert_eq!(result[3].outcome, Some(DurableTokenOutcome::NotKnown));
    assert_eq!(result[4].outcome, Some(DurableTokenOutcome::NotKnown));
    assert_eq!(result[5].outcome, Some(DurableTokenOutcome::NotKnown));
}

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

#[test]
fn finished_tokens_and_prior_epoch_claims_report_not_known_while_current_epoch_claim_waits() {
    let temp = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(temp.path()).unwrap();
    let authority = UserSendAuthority {
        tab_id: "tab".into(),
        pty_id: Some("pty".into()),
        binding_nonce: "nonce".into(),
        pty_session_generation: Some(1),
        provider_id: "opaque".into(),
        session_id: Some("sess".into()),
        observed_session_id: Some("sess".into()),
        prelaunch: false,
    };
    let cur_ticket = store
        .reserve(authority.clone(), Some("tok-cur-claimed".into()), || {
            (uuid::Uuid::new_v4().to_string(), 3)
        })
        .unwrap();
    let cur_record = store.admit(&cur_ticket, "cur", "cur", None).unwrap();
    drop(cur_ticket);
    let old_ticket = store
        .reserve(authority, Some("tok-old-claimed".into()), || {
            (uuid::Uuid::new_v4().to_string(), 4)
        })
        .unwrap();
    let old_record = store.admit(&old_ticket, "old", "old", None).unwrap();
    drop(old_ticket);

    let tab = store.tab("tab");
    {
        let mut data = tab.data.lock();
        let index = &mut store.load(&tab, &mut data).unwrap().index;
        for record in &mut index.records {
            if record.send_id == cur_record.send_id {
                record.state = UserSendState::Claimed;
            } else if record.send_id == old_record.send_id {
                record.state = UserSendState::Claimed;
                record.owner_epoch = "prior-epoch".into();
            }
        }
        index.receipts.push(continuity::UserSendReceipt {
            send_id: "send-fin-failed".into(),
            tab_id: "tab".into(),
            client_token: Some("tok-fin-failed".into()),
            ledger_sequence: 1,
            state: continuity::ReceiptState::Failed,
            reason: Some("launch_ended_before_write".into()),
            queue_edit: None,
            provider_id: None,
            session_id: None,
        });
        index.receipts.push(continuity::UserSendReceipt {
            send_id: "send-fin-uncertain".into(),
            tab_id: "tab".into(),
            client_token: Some("tok-fin-uncertain".into()),
            ledger_sequence: 2,
            state: continuity::ReceiptState::Uncertain,
            reason: None,
            queue_edit: None,
            provider_id: None,
            session_id: None,
        });
    }
    {
        let mut admissions = tab.admissions.lock();
        admissions
            .tokens
            .insert("tok-fin-failed".into(), "send-fin-failed".into(), 1)
            .unwrap()
            .finish();
        admissions
            .tokens
            .insert("tok-fin-uncertain".into(), "send-fin-uncertain".into(), 2)
            .unwrap()
            .finish();
        admissions
            .tokens
            .insert("tok-fin-none".into(), "send-fin-none".into(), 5)
            .unwrap()
            .finish();
    }

    let tokens = vec![
        "tok-fin-failed".into(),
        "tok-fin-uncertain".into(),
        "tok-fin-none".into(),
        "tok-cur-claimed".into(),
        "tok-old-claimed".into(),
    ];
    let result = store.admission_evidence("tab", &tokens, &[]).unwrap();
    assert_eq!(result[0].evidence, "present");
    assert_eq!(result[0].outcome, Some(DurableTokenOutcome::NotKnown));
    assert_eq!(result[1].evidence, "present");
    assert_eq!(result[1].outcome, Some(DurableTokenOutcome::NotKnown));
    assert_eq!(result[2].evidence, "present");
    assert_eq!(result[2].outcome, Some(DurableTokenOutcome::NotKnown));
    assert_eq!(result[3].outcome, Some(DurableTokenOutcome::Waiting));
    assert_eq!(result[4].outcome, Some(DurableTokenOutcome::NotKnown));
}

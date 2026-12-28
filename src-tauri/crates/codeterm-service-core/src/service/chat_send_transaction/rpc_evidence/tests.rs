use super::*;

#[test]
fn rpc_ledger_admission_traces_the_existing_id_before_transport_and_exact_turn() {
    let ledger = ChatSendLedger::default();
    let events = crate::flow_trace::test_capture::capture(|| {
        let status = started(&ledger, "nonce-a");
        ledger.mark_rpc_accepted(&status.send_id).unwrap();
        assert!(ledger
            .confirm_rpc_send(
                "tab-a",
                "foreign",
                "nonce-a",
                &status.send_id,
                Some("provider-item")
            )
            .is_none());
        ledger
            .confirm_rpc_send(
                "tab-a",
                "thread-a",
                "nonce-a",
                &status.send_id,
                Some("provider-item"),
            )
            .unwrap();
    });
    assert_eq!(
        events
            .iter()
            .map(|event| event.stage.as_str())
            .collect::<Vec<_>>(),
        [
            "send.started",
            "send.written",
            "send.delivered",
            "transcript.append"
        ]
    );
    assert!(events
        .iter()
        .all(|event| event.trace_id == events[0].trace_id));
    assert!(events.iter().all(|event| event.tab == "tab-a"));
    assert!(ledger.status(&events[0].trace_id).is_some());
}

#[test]
fn rejected_ledger_admission_does_not_trace_a_started_flow() {
    let ledger = ChatSendLedger::default();
    let events = crate::flow_trace::test_capture::capture(|| {
        for _ in 0..super::super::MAX_IN_FLIGHT {
            ledger.try_start("tab-a", "payload", None).unwrap();
        }
        assert!(ledger.try_start("tab-a", "rejected", None).is_err());
    });
    assert_eq!(events.len(), super::super::MAX_IN_FLIGHT);
    assert!(events.iter().all(|event| event.stage == "send.started"));
}

fn started(ledger: &ChatSendLedger, nonce: &str) -> ChatSendStatus {
    let status = ledger.try_start("tab-a", "same payload", None).unwrap();
    assert!(ledger.bind_rpc_send(
        &status.send_id,
        SendLiveBinding {
            session_id: Some("thread-a".into()),
            binding_nonce: Some(nonce.into())
        }
    ));
    status
}

#[test]
fn codex_rpc_send_ledger_held_written_delivered_by_exact_client_id() {
    let ledger = ChatSendLedger::default();
    let status = started(&ledger, "nonce-a");
    assert_eq!(
        ledger.status(&status.send_id).unwrap().state,
        ChatSendState::Pending
    );
    assert_eq!(
        ledger.mark_rpc_accepted(&status.send_id).unwrap().state,
        ChatSendState::Written
    );
    assert_eq!(
        ledger.finish(&status.send_id, Ok(())).unwrap().state,
        ChatSendState::Written
    );
    assert_eq!(
        ledger
            .confirm_rpc_send(
                "tab-a",
                "thread-a",
                "nonce-a",
                &status.send_id,
                Some("provider-item")
            )
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    assert_eq!(
        ledger
            .finish(&status.send_id, Err("submit_unconfirmed: late".into()))
            .unwrap()
            .state,
        ChatSendState::Sent
    );
}

#[test]
fn codex_rpc_send_ledger_rejects_foreign_thread_tab_nonce_and_client_id() {
    let ledger = ChatSendLedger::default();
    let status = started(&ledger, "nonce-a");
    ledger.mark_rpc_accepted(&status.send_id);
    assert!(ledger
        .confirm_rpc_send(
            "tab-b",
            "thread-a",
            "nonce-a",
            &status.send_id,
            Some("provider-item")
        )
        .is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-b",
            "nonce-a",
            &status.send_id,
            Some("provider-item")
        )
        .is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-b",
            &status.send_id,
            Some("provider-item")
        )
        .is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            "foreign-id",
            Some("provider-item")
        )
        .is_none());
    assert_eq!(
        ledger.status(&status.send_id).unwrap().state,
        ChatSendState::Written
    );
}

#[test]
fn codex_rpc_send_ledger_identical_text_and_jsonl_never_confirm_rpc() {
    let ledger = ChatSendLedger::default();
    let status = started(&ledger, "nonce-a");
    ledger.mark_rpc_accepted(&status.send_id);
    assert!(ledger
        .confirm_delivered_user_turns_scoped("tab-a", "thread-a", Some("nonce-a"), "same payload")
        .is_empty());
    assert!(ledger.evidence_candidates("tab-a").is_empty());
    assert!(ledger.deferred_first_turn_candidates("tab-a").is_empty());
    assert_eq!(
        ledger.status(&status.send_id).unwrap().state,
        ChatSendState::Written
    );
}

#[test]
fn codex_rpc_send_ledger_evidence_before_response_wins_and_one_item_confirms_once() {
    let ledger = ChatSendLedger::default();
    let first = started(&ledger, "nonce-a");
    let second = started(&ledger, "nonce-a");
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &first.send_id,
            Some("provider-item")
        )
        .is_some());
    assert!(ledger.mark_rpc_accepted(&first.send_id).is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &first.send_id,
            Some("provider-item")
        )
        .is_none());
    assert_eq!(
        ledger.status(&second.send_id).unwrap().state,
        ChatSendState::Pending
    );
}

#[test]
fn codex_rpc_send_ledger_uncertainty_keeps_late_exact_evidence_and_refuses_reclaim() {
    let ledger = ChatSendLedger::default();
    let status = started(&ledger, "nonce-a");
    assert!(ledger.has_rpc_handoff(&status.send_id));
    assert_eq!(
        ledger.mark_rpc_uncertain(&status.send_id).unwrap().state,
        ChatSendState::Unknown
    );
    assert!(ledger.mark_rpc_accepted(&status.send_id).is_none());
    assert!(!ledger.bind_rpc_send(&status.send_id, SendLiveBinding::default()));
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &status.send_id,
            Some("provider-item")
        )
        .is_some());
}

#[test]
fn codex_rpc_send_owned_user_finish_preserves_accepted_and_uncertain_states() {
    use crate::service::pending_delivery_payloads::user_sends::UserSendAuthority;
    let ledger = ChatSendLedger::default();
    let status = started(&ledger, "nonce-a");
    ledger.state.lock().owned.insert(
        status.send_id.clone(),
        (
            UserSendAuthority {
                tab_id: "tab-a".into(),
                pty_id: Some("pty-a".into()),
                binding_nonce: "nonce-a".into(),
                pty_session_generation: Some(1),
                provider_id: "fixture".into(),
                session_id: Some("thread-a".into()),
                observed_session_id: Some("thread-a".into()),
                prelaunch: false,
            },
            true,
        ),
    );
    ledger.mark_rpc_accepted(&status.send_id);
    assert_eq!(
        ledger.finish(&status.send_id, Ok(())).unwrap().state,
        ChatSendState::Written
    );
    ledger.mark_rpc_uncertain(&status.send_id);
    assert_eq!(
        ledger
            .finish(&status.send_id, Err("submit_unconfirmed: closed".into()))
            .unwrap()
            .state,
        ChatSendState::Unknown
    );
    assert!(ledger.has_rpc_handoff(&status.send_id));
}

#[test]
fn codex_rpc_send_ledger_sidecar_death_only_settles_its_launch() {
    let ledger = ChatSendLedger::default();
    let first = started(&ledger, "nonce-a");
    let second = started(&ledger, "nonce-b");
    ledger.mark_rpc_accepted(&first.send_id);
    ledger.mark_rpc_accepted(&second.send_id);
    let changed = ledger.rpc_uncertain_for_launch("tab-a", Some("nonce-a"));
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0].send_id, first.send_id);
    assert_eq!(
        ledger.status(&second.send_id).unwrap().state,
        ChatSendState::Written
    );
}

#[test]
fn parked_user_delivery_accepted_rpc_does_not_block_later_held_message() {
    use crate::service::pending_delivery_payloads::user_sends::UserSendAuthority;
    let ledger = ChatSendLedger::default();
    let status = started(&ledger, "nonce-a");
    let authority = UserSendAuthority {
        tab_id: "tab-a".into(),
        pty_id: Some("pty-a".into()),
        binding_nonce: "nonce-a".into(),
        pty_session_generation: Some(1),
        provider_id: "fixture".into(),
        session_id: Some("thread-a".into()),
        observed_session_id: Some("thread-a".into()),
        prelaunch: false,
    };
    ledger
        .state
        .lock()
        .owned
        .insert(status.send_id.clone(), (authority.clone(), true));
    ledger.mark_rpc_accepted(&status.send_id);
    let temp = tempfile::tempdir().unwrap();
    let store =
        crate::service::pending_delivery_payloads::user_sends::UserSendStore::open(temp.path())
            .unwrap();
    let reservation = store
        .reserve(authority, None, || ledger.reserve_identity())
        .unwrap();
    let record = store
        .admit(&reservation, "next payload", "next payload", None)
        .unwrap();
    drop(reservation);
    ledger.admit_user(&record);
    assert!(ledger.begin_user_handoff(&record, "next payload", Default::default()));
    assert_eq!(
        ledger.mark_user_written(&record.send_id).unwrap().state,
        ChatSendState::Written
    );
    assert_eq!(
        ledger.status(&status.send_id).unwrap().state,
        ChatSendState::Written
    );
}

#[test]
fn runtime_items_claim_identical_sends_once_and_survive_durable_restore() {
    use crate::service::chat_send_transaction::{MatchedRow, SendRowClaim};
    use crate::service::pending_delivery_payloads::user_sends::UserSendStore;
    let ledger = ChatSendLedger::default();
    let first = started(&ledger, "nonce-a");
    let second = started(&ledger, "nonce-a");
    assert!(ledger
        .confirm_rpc_send("tab-a", "thread-a", "nonce-a", &first.send_id, Some(""))
        .is_none());
    let first = ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &first.send_id,
            Some("user-1"),
        )
        .unwrap();
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &second.send_id,
            Some("user-1")
        )
        .is_none());
    assert_eq!(
        ledger.status(&second.send_id).unwrap().state,
        ChatSendState::Pending
    );
    let second = ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &second.send_id,
            Some("user-2"),
        )
        .unwrap();
    let claims: Vec<_> = [&first, &second]
        .into_iter()
        .map(|status| SendRowClaim::from_status(status).unwrap())
        .collect();
    for (status, item) in [(&first, "user-1"), (&second, "user-2")] {
        assert_eq!(
            status.matched_row,
            Some(MatchedRow {
                source: crate::service::chat_send_transaction::structured_source_row(
                    "thread-a", item
                )
                .unwrap(),
                ordinal: 1
            })
        );
    }
    let dir = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(dir.path()).unwrap();
    store.record_source_claims("tab-a", &claims).unwrap();
    drop(store);
    let reopened = UserSendStore::open(dir.path()).unwrap();
    let restored = ChatSendLedger::default();
    for claim in reopened.source_claims("tab-a").unwrap() {
        restored.restore_source_claim(&claim);
    }
    for status in [&first, &second] {
        let actual = restored.status(&status.send_id).unwrap();
        assert_eq!(actual.state, ChatSendState::Sent);
        assert_eq!(actual.matched_row, status.matched_row);
    }
    let third = started(&restored, "nonce-a");
    assert!(restored
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &third.send_id,
            Some("user-1")
        )
        .is_none());
}

#[test]
fn runtime_send_evidence_without_item_identity_delivers_without_claiming_a_row() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    ledger.mark_rpc_accepted(&send.send_id).unwrap();
    assert!(ledger
        .confirm_rpc_send("tab-a", "foreign", "nonce-a", &send.send_id, None)
        .is_none());
    let delivered = ledger
        .confirm_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id, None)
        .unwrap();
    assert_eq!(delivered.state, ChatSendState::Sent);
    assert_eq!(delivered.matched_row, None);
    assert!(ledger
        .confirm_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id, None)
        .is_none());
    let next = started(&ledger, "nonce-a");
    assert!(ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &next.send_id,
            Some("user-item")
        )
        .unwrap()
        .matched_row
        .is_some());
}

#[test]
fn rpc_refused_after_write_is_uncertain_and_never_retryable() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    let refused = ledger.mark_rpc_uncertain(&send.send_id).unwrap();
    assert_eq!(refused.state, ChatSendState::Unknown);
    assert_eq!(refused.error, None);
    assert_eq!(
        ledger.finish(&send.send_id, Ok(())).unwrap().state,
        ChatSendState::Unknown
    );
    assert!(!ledger.bind_rpc_send(&send.send_id, SendLiveBinding::default()));
}

#[test]
fn rpc_refused_then_exact_evidence_becomes_delivered() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    ledger.mark_rpc_uncertain(&send.send_id).unwrap();
    let delivered = ledger
        .confirm_rpc_send(
            "tab-a",
            "thread-a",
            "nonce-a",
            &send.send_id,
            Some("late-own-row"),
        )
        .unwrap();
    assert_eq!(delivered.state, ChatSendState::Sent);
    assert_eq!(delivered.error, None);
    assert!(ledger.mark_rpc_uncertain(&send.send_id).is_none());
    assert_eq!(
        ledger
            .finish(&send.send_id, Err("submit_unconfirmed".into()))
            .unwrap()
            .state,
        ChatSendState::Sent
    );
}

#[test]
fn input_queued_by_the_agent_has_no_deadline_and_keeps_its_note_until_evidence() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    assert_eq!(
        ledger
            .mark_rpc_queued_by_agent(&send.send_id)
            .unwrap()
            .state,
        ChatSendState::Written
    );
    assert!(ledger.state.lock().written_deadlines.is_empty());
    let settled = ledger.note_rpc_kept_by_agent(&send.send_id).unwrap();
    assert_eq!(settled.state, ChatSendState::Unknown);
    assert!(settled
        .error
        .as_ref()
        .unwrap()
        .starts_with(RPC_KEPT_BY_AGENT));
    assert_eq!(settled.pending_reason, None);
    assert_eq!(ledger.status(&send.send_id).unwrap().error, settled.error);
    let kept = ledger.finish(&send.send_id, Ok(())).unwrap();
    assert_eq!(kept.state, ChatSendState::Unknown);
    assert!(kept.error.unwrap().starts_with(RPC_KEPT_BY_AGENT));
    let delivered = ledger
        .confirm_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id, None)
        .unwrap();
    assert_eq!(delivered.state, ChatSendState::Sent);
    assert_eq!(delivered.error, None);
}

#[test]
fn a_joined_prompt_awaits_its_read_and_stops_saying_unread_when_its_process_ends() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    let written = ledger.mark_rpc_awaiting_read(&send.send_id).unwrap();
    assert_eq!(written.state, ChatSendState::Written);
    assert_eq!(written.pending_reason.as_deref(), Some(RPC_AWAITS_READ));
    let unread = ledger.mark_rpc_uncertain(&send.send_id).unwrap();
    assert_eq!(unread.pending_reason, None);
    ledger.note_rpc_kept_by_agent(&send.send_id).unwrap();
    let ended = ledger.rpc_uncertain_for_launch("tab-a", Some("nonce-a"));
    assert_eq!(ended.len(), 1);
    assert!(ended[0]
        .error
        .as_ref()
        .unwrap()
        .starts_with(RPC_MAY_HAVE_READ));
    assert!(ledger.release_rpc_kept(&send.send_id, "opaque").is_none());
    let delivered = ledger
        .confirm_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id, None)
        .unwrap();
    assert_eq!(delivered.state, ChatSendState::Sent);
    assert_eq!(delivered.error, None);
}

#[test]
fn rpc_uncertain_without_correlated_refusal_stays_non_retryable() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    ledger.mark_rpc_accepted(&send.send_id).unwrap();
    assert_eq!(
        ledger.mark_rpc_uncertain(&send.send_id).unwrap().state,
        ChatSendState::Unknown
    );
    assert_eq!(
        ledger.finish(&send.send_id, Ok(())).unwrap().state,
        ChatSendState::Unknown
    );
    assert_eq!(ledger.status(&send.send_id).unwrap().error, None);
}

#[test]
fn a_withdrawn_send_fails_for_good_and_never_undoes_a_delivery() {
    for stage in ["pending", "written", "uncertain"] {
        let ledger = ChatSendLedger::default();
        let send = started(&ledger, "nonce-a");
        if stage != "pending" {
            ledger.mark_rpc_queued_by_agent(&send.send_id).unwrap();
        }
        if stage == "uncertain" {
            ledger.mark_rpc_uncertain(&send.send_id).unwrap();
        }
        for (thread, nonce) in [("foreign", "nonce-a"), ("thread-a", "foreign")] {
            assert!(ledger
                .withdraw_rpc_send("tab-a", thread, nonce, &send.send_id)
                .is_none());
        }
        let withdrawn = ledger
            .withdraw_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id)
            .unwrap();
        assert_eq!(withdrawn.state, ChatSendState::Failed);
        assert_eq!(withdrawn.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
        assert!(ledger.mark_rpc_queued_by_agent(&send.send_id).is_none());
        assert!(ledger.mark_rpc_uncertain(&send.send_id).is_none());
        assert_eq!(
            ledger
                .finish(&send.send_id, Ok(()))
                .unwrap()
                .error
                .as_deref(),
            Some(RPC_WITHDRAWN_UNREAD)
        );
    }
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-a");
    ledger.mark_rpc_queued_by_agent(&send.send_id).unwrap();
    ledger
        .confirm_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id, None)
        .unwrap();
    assert!(ledger
        .withdraw_rpc_send("tab-a", "thread-a", "nonce-a", &send.send_id)
        .is_none());
}

#[test]
fn restored_unknown_records_do_not_block_updates_or_recovery_and_stay_unconfirmed() {
    use crate::service::pending_delivery_payloads::user_sends::{
        continuity::{ReceiptState, UserSendReceipt},
        UserSendAuthority, UserSendState, UserSendStore,
    };

    let ledger = ChatSendLedger::default();
    let temp = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(temp.path()).unwrap();
    let authority = UserSendAuthority {
        tab_id: "tab-a".into(),
        pty_id: None,
        binding_nonce: "old-nonce".into(),
        pty_session_generation: None,
        provider_id: "fixture".into(),
        session_id: Some("thread-a".into()),
        observed_session_id: Some("thread-a".into()),
        prelaunch: false,
    };
    let reservation = store
        .reserve(authority, Some("tok-restored".into()), || {
            ledger.reserve_identity()
        })
        .unwrap();
    let mut record = store
        .admit(&reservation, "restored payload", "restored payload", None)
        .unwrap();
    drop(reservation);
    record.state = UserSendState::Uncertain;
    ledger.restore_user_record(&record);

    ledger.restore_user_receipt(&UserSendReceipt {
        send_id: "restored-receipt".into(),
        tab_id: "tab-a".into(),
        client_token: Some("tok-receipt".into()),
        ledger_sequence: 10,
        state: ReceiptState::Uncertain,
        reason: None,
        queue_edit: None,
        provider_id: Some("fixture".into()),
        session_id: Some("thread-a".into()),
    });

    ledger.track_retired_agent_delivery(
        "tab-a",
        "retired-delivery",
        11,
        "retired payload",
        super::super::SendEvidenceAnchor {
            provider_id: "fixture".into(),
            cwd: "/work".into(),
            session_id: "thread-a".into(),
            window: super::super::EvidenceWindow::Jsonl {
                transcript_offset: 0,
            },
            turn_normalization: Default::default(),
        },
    );

    assert!(!ledger.has_unsettled_update_input("tab-a"));
    assert!(!ledger.runtime_write_unsettled("tab-a", Some("thread-a")));
    assert!(!ledger.runtime_write_unsettled("tab-a", Some("other-thread")));
    for id in [
        record.send_id.as_str(),
        "restored-receipt",
        "retired-delivery",
    ] {
        assert_eq!(ledger.status(id).unwrap().state, ChatSendState::Unknown);
        assert!(ledger.user_payload_may_have_been_written(id));
    }
    assert!(ledger.may_have_written_to_conversation("tab-a", "fixture", "thread-a"));
}

#[test]
fn live_sdk_timed_out_unknown_blocks_until_its_process_ends_without_replaying() {
    let ledger = ChatSendLedger::default();
    let send = started(&ledger, "nonce-live");
    ledger.mark_rpc_accepted(&send.send_id).unwrap();
    // Reply timed out while the SDK process still lives (no RPC_KEPT_BY_AGENT error text).
    let uncertain = ledger.mark_rpc_uncertain(&send.send_id).unwrap();
    assert_eq!(uncertain.state, ChatSendState::Unknown);
    assert_eq!(uncertain.error, None);

    assert!(ledger.has_unsettled_update_input("tab-a"));
    assert!(ledger.runtime_write_unsettled("tab-a", Some("thread-a")));
    assert!(!ledger.runtime_write_unsettled("tab-a", Some("other-thread")));

    // Ending that launch stops blocking without altering, deleting, or allowing replay of the send.
    ledger.rpc_uncertain_for_launch("tab-a", Some("nonce-live"));
    assert!(!ledger.has_unsettled_update_input("tab-a"));
    assert!(!ledger.runtime_write_unsettled("tab-a", Some("thread-a")));
    assert_eq!(
        ledger.status(&send.send_id).unwrap().state,
        ChatSendState::Unknown
    );
    assert!(ledger.user_payload_may_have_been_written(&send.send_id));
    assert!(ledger
        .start_runtime_claim("tab-a", "same payload", &send.send_id)
        .is_err());
    assert!(!ledger.bind_rpc_send(
        &send.send_id,
        SendLiveBinding {
            session_id: Some("thread-a".into()),
            binding_nonce: Some("nonce-next".into()),
        },
    ));
}

#[test]
fn pty_unknown_with_submit_recovery_or_live_binding_blocks_until_pty_ends_without_second_write() {
    use crate::service::pending_delivery_payloads::user_sends::{UserSendAuthority, UserSendStore};
    use crate::service::pty_io::submit_transaction::{
        claim_submit_cycle, notify_submit_cycle_provider_exit,
    };

    let ledger = ChatSendLedger::default();
    let temp = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(temp.path()).unwrap();
    let authority = UserSendAuthority {
        tab_id: "tab-pty".into(),
        pty_id: Some("pty-live".into()),
        binding_nonce: "nonce-pty".into(),
        pty_session_generation: Some(1),
        provider_id: "fixture".into(),
        session_id: Some("session-pty".into()),
        observed_session_id: Some("session-pty".into()),
        prelaunch: false,
    };
    let reservation = store
        .reserve(authority, Some("tok-pty".into()), || {
            ledger.reserve_identity()
        })
        .unwrap();
    let record = store
        .admit(&reservation, "pty payload", "pty payload", None)
        .unwrap();
    drop(reservation);
    ledger.admit_user(&record);
    assert!(store.claim(&record, Some("session-pty")).unwrap());
    assert!(ledger.begin_user_handoff(&record, "pty payload", Default::default()));
    ledger.mark_user_written(&record.send_id).unwrap();
    ledger.store_user_submit_claim(&record.send_id, claim_submit_cycle("pty-live"));
    store.finish_handoff(&record, false).unwrap();
    assert_eq!(
        ledger
            .finish(&record.send_id, Err("submit_unconfirmed: timeout".into()))
            .unwrap()
            .state,
        ChatSendState::Unknown
    );

    // Live PTY with active submit recovery blocks.
    assert!(ledger.has_unsettled_update_input("tab-pty"));

    // PTY exit unblocks while keeping the record Unknown and refusing any second write.
    notify_submit_cycle_provider_exit("pty-live");
    ledger.mark_pty_process_ended("pty-live", Some("tab-pty"), Some("nonce-pty"));
    assert!(!ledger.has_unsettled_update_input("tab-pty"));
    assert_eq!(
        ledger.status(&record.send_id).unwrap().state,
        ChatSendState::Unknown
    );
    assert!(ledger.user_payload_may_have_been_written(&record.send_id));
    assert!(store.queued("tab-pty").unwrap().is_empty());
    assert!(!store.claim(&record, Some("session-pty")).unwrap());

    // Even without live_binding or owned authority, an active submit recovery claim alone blocks.
    let unbound = ledger
        .try_start("tab-pty-claim", "unbound pty payload", None)
        .unwrap();
    assert_eq!(
        ledger
            .finish(
                &unbound.send_id,
                Err("submit_unconfirmed: key recovery".into())
            )
            .unwrap()
            .state,
        ChatSendState::Unknown
    );
    assert!(!ledger.has_unsettled_update_input("tab-pty-claim"));
    ledger.store_user_submit_claim(&unbound.send_id, claim_submit_cycle("pty-unbound"));
    assert!(ledger.has_unsettled_update_input("tab-pty-claim"));
    ledger.mark_pty_process_ended("pty-unbound", Some("tab-pty-claim"), None);
    assert!(!ledger.has_unsettled_update_input("tab-pty-claim"));
}

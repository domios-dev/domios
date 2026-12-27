use super::*;

fn retire(svc: &ServiceState, tab: &str, id: &str, native: bool, failed: bool) {
    if native {
        let store = &svc.pending_delivery_payloads.agent_deliveries;
        if failed {
            assert!(store.discard_expired(tab, id).unwrap());
        } else {
            assert!(store.claim(tab, id).unwrap());
            assert!(store.complete_written(tab, id).unwrap());
        }
    } else {
        let store = &svc.pending_delivery_payloads.user_sends;
        let record = store
            .records(tab)
            .unwrap()
            .into_iter()
            .find(|r| r.send_id == id)
            .unwrap();
        if failed {
            let dismissal = serde_json::from_value(serde_json::json!({
                "send_id":id,
                "send":{"id":id,"correlationId":record.client_token.unwrap(),"content":"old text","sentAtMs":100_000}
            })).unwrap();
            assert!(store.cancel_or_dismiss_queued(tab, dismissal).unwrap().1);
            return;
        }
        let mut status = svc.chat_send_ledger.admit_user(&record);
        assert!(store.claim(&record, Some("thread")).unwrap());
        store.finish_handoff(&record, false).unwrap();
        assert!(store.complete(&record).unwrap());
        status.state = ChatSendState::Sent;
        store.persist_runtime_status(&status).unwrap();
    }
}

#[test]
fn edited_series_and_failed_save_get_new_durable_owners_and_recover_the_new_text() {
    for native in [false, true] {
        for failed in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (mux, tab) = MultiplexerState::new();
            let (new_claim, new_owner, snapshot) = {
                let fixture = ServiceFixture::new_at(mux, dir.path());
                let svc = Arc::new(fixture.service.clone());
                let queue = svc.ext::<DelayedSendQueue>();
                let message = queue
                    .enqueue_with_recurrence(
                        tab.clone(),
                        None,
                        None,
                        "old text".into(),
                        Some(100_000),
                        ReminderCreator::default(),
                        (!failed).then_some(RecurrenceRule {
                            every_ms: 60_000,
                            until_ms: None,
                            count: None,
                        }),
                        None,
                    )
                    .unwrap();
                let old_claim =
                    DelayedClaim::for_message(&queue.claim_due(100_000).unwrap().remove(0));
                queue
                    .set_claim_phase(&old_claim, ClaimPhase::Admitting)
                    .unwrap();
                let old_owner = admit_text(&svc, &old_claim, &tab, native, "old text");
                retire(&svc, &tab, &old_owner, native, failed);
                queue
                    .finish_claimed_tick(
                        &old_claim,
                        100_000,
                        failed.then(|| "proven refusal".into()),
                        None,
                    )
                    .unwrap();
                let edited = queue
                    .update(&message.id, Some("new text".into()), Some(200_000), None)
                    .unwrap();
                assert_eq!(edited.id, message.id);
                assert_eq!(edited.tick_index, 0);
                assert_ne!(edited.admission_incarnation, message.admission_incarnation);
                assert!(lookup(&svc, &edited).unwrap().is_none());
                let new_claim =
                    DelayedClaim::for_message(&queue.claim_due(200_000).unwrap().remove(0));
                assert_ne!(old_claim.delivery_key, new_claim.delivery_key);
                queue
                    .set_claim_phase(&new_claim, ClaimPhase::Admitting)
                    .unwrap();
                let owner = admit_text(&svc, &new_claim, &tab, native, &edited.text);
                assert_ne!(owner, old_owner);
                if native {
                    let store = &svc.pending_delivery_payloads.agent_deliveries;
                    let record = store.records(&tab).unwrap().remove(0);
                    let payload = store.payload(&tab, &record).unwrap();
                    assert!(payload.contains("new text"));
                } else {
                    let store = &svc.pending_delivery_payloads.user_sends;
                    let record = store.records(&tab).unwrap().remove(0);
                    assert_eq!(store.prepared(&record).unwrap(), "new text");
                }
                let snapshot = svc.mux.read().to_session_snapshot();
                (new_claim, owner, snapshot)
            };
            let fixture = ServiceFixture::new_at(
                MultiplexerState::from_session_snapshot(&snapshot),
                dir.path(),
            );
            let svc = Arc::new(fixture.service.clone());
            svc.pending_delivery_payloads
                .user_sends
                .tab(&tab)
                .running
                .store(true, Ordering::Release);
            assert!(svc
                .pending_delivery_payloads
                .agent_deliveries
                .start_worker(&tab));
            recover(&svc);
            let queue = svc.ext::<DelayedSendQueue>();
            let restored = queue.list(None).remove(0);
            assert_eq!(restored.text, "new text");
            assert_eq!(DelayedClaim::for_message(&restored), new_claim);
            assert_eq!(restored.state, DelayedMessageState::Sending);
            assert!(claim_manual(&svc, &restored.id).unwrap().is_none());
            let owner = lookup(&svc, &restored).unwrap().unwrap();
            assert_eq!(owner.status.unwrap().send_id, new_owner);
            svc.record_runtime_delivery_written(
                &tab,
                &new_owner,
                DeliveryWriteObserver::Delayed {
                    claim: new_claim.clone(),
                },
            );
            let remaining = queue.list(None);
            if failed {
                assert!(remaining.is_empty());
            } else {
                assert_eq!(remaining.len(), 1);
                assert!(remaining[0].tick_index >= 1);
                assert_eq!(remaining[0].state, DelayedMessageState::Queued);
                assert_ne!(
                    DelayedClaim::for_message(&remaining[0]).delivery_key,
                    new_claim.delivery_key
                );
            }
        }
    }
}

#[test]
fn invalid_saved_recurrence_preserves_admitted_tick_seven_and_blocks_resend_in_both_stores() {
    for native in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (mux, tab) = MultiplexerState::new();
        let (claim, owner, snapshot) = {
            let fixture = ServiceFixture::new_at(mux, dir.path());
            let svc = Arc::new(fixture.service.clone());
            let queue = svc.ext::<DelayedSendQueue>();
            queue
                .enqueue_with_recurrence(
                    tab.clone(),
                    None,
                    None,
                    "opaque".into(),
                    Some(100_000),
                    ReminderCreator::default(),
                    Some(RecurrenceRule {
                        every_ms: 60_000,
                        until_ms: None,
                        count: None,
                    }),
                    None,
                )
                .unwrap();
            {
                let mut inner = queue.inner.lock();
                let message = &mut inner.messages[0];
                message.admission_incarnation = None;
                message.tick_index = 7;
                message.scheduled_at_ms = 520_000;
            }
            let claim = DelayedClaim::for_message(&queue.claim_due(520_000).unwrap().remove(0));
            assert!(claim.delivery_key.ends_with(":tick:7"));
            queue
                .set_claim_phase(&claim, ClaimPhase::Admitting)
                .unwrap();
            let owner = admit(&svc, &claim, &tab, native);
            let mut document: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&queue.path).unwrap()).unwrap();
            document["messages"][0]["recurrence"]["everyMs"] = serde_json::json!(0);
            std::fs::write(&queue.path, serde_json::to_vec(&document).unwrap()).unwrap();
            let snapshot = svc.mux.read().to_session_snapshot();
            (claim, owner, snapshot)
        };
        let fixture = ServiceFixture::new_at(
            MultiplexerState::from_session_snapshot(&snapshot),
            dir.path(),
        );
        let svc = Arc::new(fixture.service.clone());
        svc.pending_delivery_payloads
            .user_sends
            .tab(&tab)
            .running
            .store(true, Ordering::Release);
        assert!(svc
            .pending_delivery_payloads
            .agent_deliveries
            .start_worker(&tab));
        let queue = svc.ext::<DelayedSendQueue>();
        let uncertain = queue.list(None).remove(0);
        assert_eq!(uncertain.state, DelayedMessageState::Unconfirmed);
        assert_eq!(DelayedClaim::for_message(&uncertain), claim);
        assert!(claim_manual(&svc, &uncertain.id).unwrap().is_none());
        recover(&svc);
        let restored = queue.list(None).remove(0);
        assert_eq!(restored.state, DelayedMessageState::Sending);
        assert_eq!(
            lookup(&svc, &restored)
                .unwrap()
                .unwrap()
                .status
                .unwrap()
                .send_id,
            owner
        );
        assert!(claim_manual(&svc, &restored.id).unwrap().is_none());
        queue.unconfirm_claim(&claim, "uncertain".into()).unwrap();
        assert_eq!(queue.list(None)[0].state, DelayedMessageState::Unconfirmed);
        svc.record_runtime_delivery_written(&tab, &owner, DeliveryWriteObserver::Delayed { claim });
        assert!(queue.list(None).is_empty());
    }
}

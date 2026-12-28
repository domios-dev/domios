use super::*;

fn restart_owned(
    native: bool,
    queued: bool,
) -> (
    tempfile::TempDir,
    ServiceFixture,
    String,
    DelayedMessage,
    String,
) {
    let dir = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let (message, owner, snapshot) = {
        let fixture = ServiceFixture::new_at(mux, dir.path());
        let svc = Arc::new(fixture.service.clone());
        let queue = svc.ext::<DelayedSendQueue>();
        queue
            .enqueue(
                tab.clone(),
                None,
                None,
                "opaque body".into(),
                Some(100),
                ReminderCreator::default(),
            )
            .unwrap();
        queue.inner.lock().messages[0].admission_incarnation = None;
        let message = queue.claim_due(100).unwrap().remove(0);
        let claim = DelayedClaim::for_message(&message);
        queue
            .set_claim_phase(&claim, ClaimPhase::Admitting)
            .unwrap();
        let owner = admit(&svc, &claim, &tab, native);
        let mut document: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&queue.path).unwrap()).unwrap();
        document["messages"][0]["state"] =
            serde_json::json!(if queued { "queued" } else { "unconfirmed" });
        document.as_object_mut().unwrap().remove("claims");
        std::fs::write(&queue.path, serde_json::to_vec(&document).unwrap()).unwrap();
        let snapshot = svc.mux.read().to_session_snapshot();
        (message, owner, snapshot)
    };
    let fixture = ServiceFixture::new_at(
        MultiplexerState::from_session_snapshot(&snapshot),
        dir.path(),
    );
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .running
        .store(true, Ordering::Release);
    assert!(fixture
        .service
        .pending_delivery_payloads
        .agent_deliveries
        .start_worker(&tab));
    (dir, fixture, tab, message, owner)
}

#[test]
fn legacy_queued_owner_blocks_edit_and_independent_send_before_or_after_startup_recovery() {
    for native in [false, true] {
        for recover_first in [false, true] {
            let (_dir, fixture, tab, message, owner) = restart_owned(native, true);
            let svc = Arc::new(fixture.service.clone());
            if recover_first {
                recover(&svc);
            }
            assert!(crate::delayed_send::update_message(
                &svc,
                message.id.clone(),
                Some("changed body".into()),
                Some(200),
                None,
                None
            )
            .is_err());
            assert!(claim_manual(&svc, &message.id).unwrap().is_none());
            recover(&svc);
            let rows = svc.ext::<DelayedSendQueue>().list(None);
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].text, "opaque body");
            assert_eq!(rows[0].state, DelayedMessageState::Sending);
            assert_eq!(
                lookup(&svc, &rows[0])
                    .unwrap()
                    .unwrap()
                    .status
                    .unwrap()
                    .send_id,
                owner
            );
            if native {
                let store = &svc.pending_delivery_payloads.agent_deliveries;
                assert_eq!(store.records(&tab).unwrap().len(), 1);
                assert!(store.claim(&tab, &owner).unwrap());
                assert!(!store.claim(&tab, &owner).unwrap());
            } else {
                let store = &svc.pending_delivery_payloads.user_sends;
                let records = store.records(&tab).unwrap();
                assert_eq!(records.len(), 1);
                let record = store
                    .carry_held_send(&records[0], authority(&tab))
                    .unwrap()
                    .unwrap();
                assert_eq!(store.prepared(&record).unwrap(), "opaque body");
                assert!(store.claim(&record, Some("thread")).unwrap());
                assert!(!store.claim(&record, Some("thread")).unwrap());
            }
        }
    }
}

#[test]
fn legacy_queued_without_an_owner_stays_queued_and_can_be_edited() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    let queue = svc.ext::<DelayedSendQueue>();
    let message = queue
        .enqueue(
            tab,
            None,
            None,
            "old".into(),
            Some(100),
            ReminderCreator::default(),
        )
        .unwrap();
    queue.inner.lock().messages[0].admission_incarnation = None;
    recover(&svc);
    assert_eq!(queue.list(None)[0].state, DelayedMessageState::Queued);
    let changed = crate::delayed_send::update_message(
        &svc,
        message.id,
        Some("new".into()),
        Some(200),
        None,
        None,
    )
    .unwrap();
    assert_eq!(changed.message.text, "new");
    assert!(changed.message.admission_incarnation.is_some());
    assert_eq!(queue.claim_due(200).unwrap().len(), 1);
}

#[test]
fn delete_and_restarted_pending_owner_claim_have_one_winner_in_both_stores() {
    for native in [false, true] {
        for claim_first in [false, true] {
            let (dir, fixture, tab, message, owner) = restart_owned(native, false);
            let snapshot;
            {
                let svc = Arc::new(fixture.service.clone());
                let queue = svc.ext::<DelayedSendQueue>();
                let runtime_record = (!native).then(|| {
                    let store = &svc.pending_delivery_payloads.user_sends;
                    let records = store.records(&tab).unwrap();
                    store
                        .carry_held_send(&records[0], authority(&tab))
                        .unwrap()
                        .unwrap()
                });
                if claim_first {
                    if let Some(record) = &runtime_record {
                        assert!(svc
                            .pending_delivery_payloads
                            .user_sends
                            .claim(record, Some("thread"))
                            .unwrap());
                    } else {
                        assert!(svc
                            .pending_delivery_payloads
                            .agent_deliveries
                            .claim(&tab, &owner)
                            .unwrap());
                    }
                }
                let deleted = crate::delayed_send::delete_message(&svc, message.id.clone());
                if claim_first {
                    assert!(deleted
                        .unwrap_err()
                        .contains("may already have been delivered"));
                    assert_eq!(queue.list(None)[0].text, "opaque body");
                } else {
                    assert!(deleted.is_ok());
                    assert!(queue.list(None).is_empty());
                    if let Some(record) = &runtime_record {
                        assert!(!svc
                            .pending_delivery_payloads
                            .user_sends
                            .claim(record, Some("thread"))
                            .unwrap());
                    } else {
                        assert!(!svc
                            .pending_delivery_payloads
                            .agent_deliveries
                            .claim(&tab, &owner)
                            .unwrap());
                    }
                }
                snapshot = svc.mux.read().to_session_snapshot();
            }
            drop(fixture);
            let reopened = ServiceFixture::new_at(
                MultiplexerState::from_session_snapshot(&snapshot),
                dir.path(),
            );
            let svc = Arc::new(reopened.service.clone());
            recover(&svc);
            let queue = svc.ext::<DelayedSendQueue>();
            if claim_first {
                assert!(crate::delayed_send::delete_message(&svc, message.id).is_err());
                assert_eq!(queue.list(None)[0].state, DelayedMessageState::Unconfirmed);
                assert!(queue.claim_due(u64::MAX).unwrap().is_empty());
            } else {
                assert!(queue.list(None).is_empty());
                assert!(svc
                    .pending_delivery_payloads
                    .user_sends
                    .records(&tab)
                    .unwrap()
                    .is_empty());
                assert!(svc
                    .pending_delivery_payloads
                    .agent_deliveries
                    .records(&tab)
                    .unwrap()
                    .is_empty());
            }
        }
    }
}

#[test]
fn delete_after_restart_finishes_a_durable_cancellation_without_releasing_the_owner() {
    for native in [false, true] {
        let (dir, fixture, tab, message, owner) = restart_owned(native, false);
        let snapshot = fixture.service.mux.read().to_session_snapshot();
        if native {
            assert!(fixture
                .service
                .pending_delivery_payloads
                .agent_deliveries
                .refuse_held(&tab, &owner, "cancelled_before_write")
                .unwrap());
        } else {
            assert!(fixture
                .service
                .pending_delivery_payloads
                .user_sends
                .cancel_runtime_envelope(
                    &tab,
                    &format!(
                        "runtime-envelope:{}",
                        DelayedClaim::for_message(&message).delivery_key
                    ),
                    &owner,
                )
                .unwrap());
        }
        drop(fixture);
        let reopened = ServiceFixture::new_at(
            MultiplexerState::from_session_snapshot(&snapshot),
            dir.path(),
        );
        let svc = Arc::new(reopened.service.clone());
        assert!(crate::delayed_send::delete_message(&svc, message.id).is_ok());
        let queue = svc.ext::<DelayedSendQueue>();
        assert!(queue.list(None).is_empty());
        assert!(queue.claim_due(u64::MAX).unwrap().is_empty());
        if native {
            assert!(!svc
                .pending_delivery_payloads
                .agent_deliveries
                .claim(&tab, &owner)
                .unwrap());
        } else {
            assert!(svc
                .pending_delivery_payloads
                .user_sends
                .records(&tab)
                .unwrap()
                .is_empty());
        }
    }
}

#[test]
fn cancelled_durable_envelope_stays_terminal_when_admission_publication_resumes() {
    let (_dir, fixture, tab, message, owner) = restart_owned(false, false);
    let svc = Arc::new(fixture.service.clone());
    let store = &svc.pending_delivery_payloads.user_sends;
    let record = store.records(&tab).unwrap().remove(0);
    let (admitted, admission) = std::sync::mpsc::channel();
    let (publish, publication) = std::sync::mpsc::channel();
    let service = svc.clone();
    let stale_record = record.clone();
    let publisher = std::thread::spawn(move || {
        admitted.send(()).unwrap();
        publication
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let status = service.chat_send_ledger.admit_user(&stale_record);
        service
            .chat_send_ledger
            .attach_system_send(&stale_record.send_id, "opaque body", 100)
            .unwrap_or(status)
    });
    admission
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    crate::delayed_send::delete_message(&svc, message.id).unwrap();
    let cancelled = svc.chat_send_ledger.status(&owner).unwrap();
    assert_eq!(cancelled.state, ChatSendState::Failed);
    publish.send(()).unwrap();
    let published = publisher.join().unwrap();
    assert_eq!(published.state, ChatSendState::Failed);
    assert_eq!(published.error, cancelled.error);
    assert!(published.system_send.is_some());
    assert_eq!(
        svc.chat_send_ledger.status(&owner).unwrap().state,
        ChatSendState::Failed
    );
    assert!(store.records(&tab).unwrap().is_empty());
    assert!(!store.claim(&record, Some("thread")).unwrap());
    assert!(svc.ext::<DelayedSendQueue>().list(None).is_empty());
}

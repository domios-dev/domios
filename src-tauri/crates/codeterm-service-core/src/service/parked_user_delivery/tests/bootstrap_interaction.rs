use super::*;

#[test]
fn zero_write_owner_refusal_retains_head_and_disarms_turn_confirmation() {
    let (fixture, tab) = queue_fixture(false, None);
    let first = start_current_chat_send(&fixture, &tab, FIRST_PAYLOAD, "client-a");
    let second = start_current_chat_send(&fixture, &tab, SECOND_PAYLOAD, "client-b");
    let (written_tx, written_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, _| {
            written_tx.send(record.send_id.clone()).unwrap();
            Err(DeliveryError::TabBusyRefused {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-zero-write".into(),
            })
        }),
    );
    let (listener, settled) = settled_listener(&fixture, &tab, &first.send_id);
    mark_ready(&fixture, &tab);
    fixture.service.wake_parked_user_send(&tab);
    assert_eq!(
        written_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        first.send_id
    );
    assert_eq!(
        settled.recv_timeout(TEST_DEADLINE).unwrap()["state"],
        "held"
    );
    fixture.ui.unlisten(listener);
    await_owner_idle(&fixture, &tab);
    let records = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap();
    assert_eq!(records[0].state, UserSendState::Queued);
    assert_eq!(records[1].state, UserSendState::Queued);
    assert!(live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "unwritten-turn",
        FIRST_PAYLOAD
    )
    .is_empty());
    assert!(!fixture
        .service
        .chat_send_ledger
        .user_confirmed(&first.send_id));
    assert_reopened_originals(&fixture, &[first, second]);
}

#[test]
fn user_admissions_leave_existing_interactive_bootstrap_record_and_bytes_unchanged() {
    let (fixture, tab) = queue_fixture(true, None);
    let _digest = fixture
        .service
        .create_pending_delivery(
            &tab,
            PendingDeliveryChannel::InteractiveInput,
            "opaque-bootstrap",
        )
        .unwrap();
    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    assert_eq!(before.send_id(), None);
    let first = start_current_chat_send(&fixture, &tab, FIRST_PAYLOAD, "client-a");
    let second = start_current_chat_send(&fixture, &tab, SECOND_PAYLOAD, "client-b");
    fixture.service.drain_user_owner(&tab).unwrap();
    let after = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&before).unwrap(),
        serde_json::to_value(&after).unwrap()
    );
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .resolve(&pending)
            .unwrap(),
        "opaque-bootstrap"
    );
    assert_reopened_originals(&fixture, &[first, second]);
}

#[test]
fn ready_user_send_does_not_wait_for_bootstrap_submit_completion() {
    let (fixture, tab) = queue_fixture(true, None);
    let _digest = fixture
        .service
        .create_pending_delivery(
            &tab,
            PendingDeliveryChannel::InteractiveInput,
            "opaque-bootstrap",
        )
        .unwrap();
    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    let first = start_current_chat_send(&fixture, &tab, FIRST_PAYLOAD, "client-a");
    let (bootstrap_tx, bootstrap_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let (writes_tx, writes_rx) = mpsc::channel();
    let _bootstrap = queued_boundary::QueuedSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text, enqueued| {
            if let Some(record) = record {
                enqueued();
                writes_tx.send(record.send_id.clone()).unwrap();
                return Err(DeliveryError::SubmitUnconfirmed {
                    tab: record.authority.tab_id.clone(),
                    detail: "opaque-uncertainty".into(),
                });
            }
            enqueued();
            assert_eq!(text, "opaque-bootstrap");
            bootstrap_tx.send(()).unwrap();
            release_rx.lock().recv_timeout(TEST_DEADLINE).unwrap();
            Ok(())
        }),
    );
    fixture.service.wake_parked_user_send(&tab);
    assert!(matches!(
        bootstrap_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .is_some());
    mark_ready(&fixture, &tab);
    fixture.service.wake_parked_user_send(&tab);
    bootstrap_rx.recv_timeout(TEST_DEADLINE).unwrap();
    fixture.service.wake_parked_user_send(&tab);
    assert_eq!(
        writes_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        first.send_id
    );
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .is_none());
    release_tx.send(()).unwrap();
    await_owner_idle(&fixture, &tab);
    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(matches!(
        bootstrap_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .resolve(&pending)
        .is_err());
}

#[test]
fn held_user_store_does_not_suppress_existing_ready_bootstrap_consumer() {
    let (fixture, tab) = queue_fixture(true, None);
    let _digest = fixture
        .service
        .create_pending_delivery(
            &tab,
            PendingDeliveryChannel::InteractiveInput,
            "opaque-bootstrap",
        )
        .unwrap();
    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    mark_ready(&fixture, &tab);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let reservation = store
        .reserve(
            fixture.service.user_send_authority(&tab).unwrap(),
            None,
            || (uuid::Uuid::new_v4().to_string(), 1),
        )
        .unwrap();
    store.set_persistence_boundary(Some(Arc::new(|stage| {
        if stage == "index" {
            Err("opaque-index-failure".into())
        } else {
            Ok(())
        }
    })));
    assert!(store
        .admit(&reservation, FIRST_PAYLOAD, FIRST_PAYLOAD, None)
        .unwrap_err()
        .contains("opaque-index-failure"));
    let writes = Arc::new(AtomicUsize::new(0));
    let count = writes.clone();
    let _bootstrap = BootstrapSubmitBoundary::install(
        &tab,
        Arc::new(move |text| {
            assert_eq!(text, "opaque-bootstrap");
            count.fetch_add(1, Ordering::AcqRel);
            Ok(())
        }),
    );
    let _user = UserSubmitBoundary::install(
        &tab,
        Arc::new(|_, _| panic!("held user owner must not submit")),
    );
    assert!(fixture
        .service
        .drain_user_owner(&tab)
        .err()
        .unwrap()
        .contains("opaque-index-failure"));
    // The handoff thread frees the bootstrap payload after Enqueued; await its completion, not a delay.
    fixture
        .service
        .ready_user_send_tasks
        .wait(&tab, TEST_DEADLINE);
    assert!(store.tab(&tab).failed.load(Ordering::Acquire));
    assert_eq!(writes.load(Ordering::Acquire), 1);
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .is_none());
    assert!(fixture
        .service
        .pending_delivery_payloads
        .resolve(&pending)
        .is_err());
    store.set_persistence_boundary(None);
    assert!(store.records(&tab).unwrap().is_empty());
    assert!(!store.tab(&tab).failed.load(Ordering::Acquire));
}

#[test]
fn legacy_user_slot_is_held_without_replay_adoption_or_payload_cleanup() {
    let (fixture, tab) = queue_fixture(true, None);
    let _digest = fixture
        .service
        .create_pending_delivery(
            &tab,
            PendingDeliveryChannel::InteractiveInput,
            "opaque-legacy-original",
        )
        .unwrap();
    let pending = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let pending = mux
            .get_tab_mut(&tab)
            .unwrap()
            .pending_delivery
            .take()
            .unwrap()
            .with_send_id("opaque-legacy-id".into());
        mux.get_tab_mut(&tab).unwrap().pending_delivery = Some(pending);
    }
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    let _bootstrap = BootstrapSubmitBoundary::install(
        &tab,
        Arc::new(|_| panic!("legacy user slot must remain held")),
    );
    mark_ready(&fixture, &tab);
    fixture.service.drain_user_owner(&tab).unwrap();
    let after = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&before).unwrap(),
        serde_json::to_value(&after).unwrap()
    );
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .resolve(&pending)
            .unwrap(),
        "opaque-legacy-original"
    );
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn confirmed_identical_bootstrap_sibling_restores_and_hands_off_once() {
    let (fixture, tab) = queue_fixture(true, None);
    let payload = "\topaque-identical-bootstrap-\u{03bb}\r\n";
    fixture
        .service
        .create_pending_delivery(&tab, PendingDeliveryChannel::InteractiveInput, payload)
        .unwrap();
    let second = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .clone()
        .unwrap();
    let sibling = fixture.service.mux.write().create_tab_record();
    fixture
        .service
        .create_pending_delivery(&sibling, PendingDeliveryChannel::InteractiveInput, payload)
        .unwrap();
    fixture
        .service
        .reconcile_pending_delivery(&sibling, Ok(true))
        .unwrap();
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&sibling)
        .unwrap()
        .pending_delivery
        .is_none());
    let serialized = serde_json::to_string(&second).unwrap();
    let restored: PendingDeliveryRecord = serde_json::from_str(&serialized).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .pending_delivery = Some(restored.clone());
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .resolve(&restored)
            .unwrap(),
        payload
    );
    let writes = Arc::new(AtomicUsize::new(0));
    let count = writes.clone();
    let _bootstrap = BootstrapSubmitBoundary::install(
        &tab,
        Arc::new(move |text| {
            assert_eq!(text, "\topaque-identical-bootstrap-\u{03bb}\r\n");
            count.fetch_add(1, Ordering::AcqRel);
            Ok(())
        }),
    );
    mark_ready(&fixture, &tab);
    fixture.service.drain_user_owner(&tab).unwrap();
    fixture.service.drain_user_owner(&tab).unwrap();
    await_owner_idle(&fixture, &tab);
    assert_eq!(writes.load(Ordering::Acquire), 1);
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .is_none());
    assert!(fixture
        .service
        .pending_delivery_payloads
        .resolve(&restored)
        .is_err());
}

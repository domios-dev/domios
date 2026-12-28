use super::*;

fn admit(store: &UserSendStore, sequence: u64, text: &str) -> UserSendRecord {
    let authority = UserSendAuthority {
        tab_id: "tab".into(),
        pty_id: Some("pty".into()),
        binding_nonce: "launch".into(),
        pty_session_generation: Some(1),
        provider_id: "provider".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    };
    let mut reservation = store
        .reserve(authority, Some(format!("token-{sequence}")), || {
            (uuid::Uuid::new_v4().to_string(), sequence)
        })
        .unwrap();
    reservation.composer_pipeline = Some(false);
    store.admit(&reservation, text, text, None).unwrap()
}

fn addition(key: &QueuedSendKey, addition: &str) -> UserSendEdit {
    let appended = format!("\n\n{addition}");
    UserSendEdit {
        view: QueuedSendEdit {
            key: QueuedSendKey {
                version: key.version + 1,
                ..key.clone()
            },
            appended: appended.clone(),
        },
        prepared: appended,
    }
}

#[test]
fn append_persists_same_id_attachments_and_order_and_invalidates_stale_claim() {
    let dir = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(dir.path()).unwrap();
    let original = "look <domios type=\"attachment\" kind=\"image\" path=\"/owned/a.jpg\" />";
    let first = admit(&store, 1, original);
    let second = admit(&store, 2, "next");
    let key = first.queue_key().unwrap();
    assert!(store
        .append_queued(&first, addition(&key, "look at the edge"), None)
        .unwrap());
    assert!(!store.claim(&first, "thread").unwrap());
    assert!(!store.cancel_queued("tab", &key, WorkOrigin::Owner).unwrap());
    assert!(!store
        .append_queued(&first, addition(&key, "duplicate"), None)
        .unwrap());

    let reopened = UserSendStore::open(dir.path()).unwrap();
    let queue = reopened.composer_queue("tab").unwrap();
    assert_eq!(
        queue
            .items
            .iter()
            .map(|item| item.key.send_id.as_str())
            .collect::<Vec<_>>(),
        vec![first.send_id.as_str(), second.send_id.as_str()]
    );
    assert_eq!(queue.items[0].key.version, 1);
    assert_eq!(queue.items[0].preview, "look [image]");
    let revised = reopened.head("tab").unwrap().unwrap();
    assert_eq!(
        reopened.prepared(&revised).unwrap(),
        format!("{original}\n\nlook at the edge")
    );
    assert_eq!(
        reopened.original("tab", &first.send_id).unwrap(),
        format!("{original}\n\nlook at the edge")
    );
    assert!(reopened
        .cancel_queued("tab", &queue.items[0].key, WorkOrigin::Owner)
        .unwrap());
    assert!(reopened
        .cancel_queued("tab", &queue.items[0].key, WorkOrigin::Owner)
        .unwrap());
    assert_eq!(
        reopened.head("tab").unwrap().unwrap().send_id,
        second.send_id
    );
    let receipt = reopened.receipts("tab").unwrap().pop().unwrap();
    assert_eq!(receipt.send_id, first.send_id);
    assert_eq!(receipt.state, continuity::ReceiptState::Cancelled);
    assert!(reopened.dismissals("tab").unwrap().is_empty());
}

#[test]
fn durable_claim_wins_cancel_and_append_even_if_a_zero_write_requeues_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(UserSendStore::open(dir.path()).unwrap());
    let queued = admit(&store, 1, "one payload");
    let key = queued.queue_key().unwrap();
    let prepared = store.queue_edit_target("tab", &key).unwrap().unwrap();
    let (claimed, observed) = std::sync::mpsc::sync_channel(0);
    let (release, wait) = std::sync::mpsc::sync_channel(0);
    let writer = {
        let store = store.clone();
        let queued = queued.clone();
        std::thread::spawn(move || {
            assert!(store.claim(&queued, "thread").unwrap());
            claimed.send(()).unwrap();
            wait.recv().unwrap();
            store.finish_handoff(&queued, true).unwrap();
        })
    };
    observed
        .recv_timeout(std::time::Duration::from_secs(3))
        .unwrap();
    let projection = store.composer_queue("tab").unwrap();
    assert!(projection.items.is_empty());
    assert_eq!(projection.claimed, [queued.send_id.clone()]);
    assert!(!store.cancel_queued("tab", &key, WorkOrigin::Owner).unwrap());
    assert!(!store
        .append_queued(&prepared, addition(&key, "loser"), None)
        .unwrap());
    release.send(()).unwrap();
    writer.join().unwrap();
    assert!(!store.cancel_queued("tab", &key, WorkOrigin::Owner).unwrap());
    assert!(!store
        .append_queued(&prepared, addition(&key, "loser"), None)
        .unwrap());
    assert!(store.claim(&queued, "thread").unwrap());
    store.finish_handoff(&queued, false).unwrap();
    assert!(store.complete(&queued).unwrap());
    let reopened = UserSendStore::open(dir.path()).unwrap();
    assert!(reopened.head("tab").unwrap().is_none());
    assert_eq!(reopened.receipts("tab").unwrap().len(), 1);
    assert!(!reopened
        .cancel_queued("tab", &key, WorkOrigin::Owner)
        .unwrap());
    assert!(!reopened.claim(&queued, "thread").unwrap());
}

#[test]
fn added_text_cannot_mint_attachments_or_exceed_the_cumulative_bound() {
    assert!(plain_suffix(
        "<domios type=\"attachment\" kind=\"image\" path=\"/tmp/foreign.png\" />"
    )
    .is_err());
    assert!(append_suffix(&"x".repeat(MAX_APPEND_BYTES), "tail").is_err());
    assert_eq!(
        append_suffix("", "ordinary text").unwrap(),
        "\n\nordinary text"
    );
}

fn admit_origin(
    store: &UserSendStore,
    tab_id: &str,
    sequence: u64,
    text: &str,
    origin: WorkOrigin,
) -> UserSendRecord {
    let authority = UserSendAuthority {
        tab_id: tab_id.into(),
        pty_id: Some("pty".into()),
        binding_nonce: "launch".into(),
        pty_session_generation: None,
        provider_id: "provider".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    };
    let mut reservation = store
        .reserve(authority, Some(format!("token-{sequence}")), || {
            (uuid::Uuid::new_v4().to_string(), sequence)
        })
        .unwrap();
    reservation.composer_pipeline = Some(false);
    store
        .admit_with_follow_up_deferred_with_origin(
            &reservation,
            text,
            text,
            None,
            None,
            true,
            false,
            origin,
        )
        .unwrap()
}

#[test]
fn limited_peer_cannot_cancel_owners_queued_message_but_may_cancel_its_own() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;

    let (mut mux, tab) = MultiplexerState::new();
    {
        let target = mux.get_tab_mut(&tab).unwrap();
        target.pty_id = Some("pty".into());
        target.agent_type = Some("provider".into());
        target.session_binding_nonce = Some("launch".into());
        target.agent_session_id = Some("thread".into());
        target.boot_stage = Some(codeterm_types::pty::BootStage::AgentLaunching);
    }
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let store = &svc.pending_delivery_payloads.user_sends;

    let owner_msg = admit_origin(store, &tab, 1, "owner queued", WorkOrigin::Owner);
    let direct_msg = admit_origin(
        store,
        &tab,
        2,
        "direct owner queued",
        WorkOrigin::DirectOwner,
    );
    let peer_msg = admit_origin(store, &tab, 3, "peer queued", WorkOrigin::LimitedPeer);

    let owner_key = owner_msg.queue_key().unwrap();
    let direct_key = direct_msg.queue_key().unwrap();
    let peer_key = peer_msg.queue_key().unwrap();

    assert!(svc
        .change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::Cancel {
                key: owner_key.clone(),
            },
            WorkOrigin::LimitedPeer,
        )
        .is_err());
    assert!(svc
        .change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::Cancel {
                key: direct_key.clone(),
            },
            WorkOrigin::LimitedPeer,
        )
        .is_err());
    assert!(svc
        .change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::Append {
                key: direct_key.clone(),
                text: "extra".into(),
            },
            WorkOrigin::Owner,
        )
        .is_err());

    assert!(matches!(
        svc.change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::Cancel { key: peer_key },
            WorkOrigin::LimitedPeer,
        )
        .unwrap(),
        QueuedSendOutcome::Cancelled
    ));
    assert!(matches!(
        svc.change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::Cancel { key: direct_key },
            WorkOrigin::Owner,
        )
        .unwrap(),
        QueuedSendOutcome::Cancelled
    ));
    assert!(matches!(
        svc.change_composer_send_queue_with_origin(
            &tab,
            QueuedSendAction::Cancel { key: owner_key },
            WorkOrigin::Owner,
        )
        .unwrap(),
        QueuedSendOutcome::Cancelled
    ));
    assert!(store.queued(&tab).unwrap().is_empty());
}

#[test]
fn deferred_image_prep_is_listed_and_cancellable_while_append_stays_closed() {
    let dir = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(dir.path()).unwrap();
    let authority = UserSendAuthority {
        tab_id: "tab".into(),
        pty_id: Some("pty".into()),
        binding_nonce: "launch".into(),
        pty_session_generation: Some(1),
        provider_id: "provider".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    };
    let mut reservation = store
        .reserve(authority, Some("tok-pic".into()), || {
            (uuid::Uuid::new_v4().to_string(), 1)
        })
        .unwrap();
    reservation.composer_pipeline = Some(false);
    let original = "see <domios type=\"attachment\" kind=\"image\" path=\"/owned/pic.png\" />";
    let deferred = store
        .admit_with_follow_up_deferred(&reservation, original, original, None, None, true, true)
        .unwrap();
    drop(reservation);

    let queue = store.composer_queue("tab").unwrap();
    assert_eq!(queue.items.len(), 1);
    assert_eq!(queue.items[0].key.send_id, deferred.send_id);
    assert_eq!(queue.items[0].preview, "see [image]");

    let key = deferred.queue_key().unwrap();
    assert!(store.queue_edit_target("tab", &key).unwrap().is_none());
    assert!(store.cancel_queued("tab", &key, WorkOrigin::Owner).unwrap());
    assert!(store.composer_queue("tab").unwrap().items.is_empty());
    assert!(!store.claim(&deferred, "thread").unwrap());
    let receipt = store.receipts("tab").unwrap().pop().unwrap();
    assert_eq!(receipt.send_id, deferred.send_id);
    assert_eq!(receipt.state, continuity::ReceiptState::Cancelled);
}

#[test]
fn continuation_note_requires_the_submitted_current_turn_and_publishes_changes_after_unlock() {
    use crate::service::agent_runtime::{engine, model::RuntimePhase};
    use crate::service::pending_delivery_payloads::user_sends::continuity::StopContinuation;
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let svc = &fixture.service;
    let store = &svc.pending_delivery_payloads.user_sends;
    let owner = store.tab(&tab);
    owner.running.store(true, Ordering::Release);
    let session = engine::for_tab(&tab).unwrap();
    session.context.lock().active_turn_id = Some("continued-turn".into());
    let thread = session.context.lock().thread_id.clone();
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    let observations = Arc::new(Mutex::new(Vec::new()));
    let observed = observations.clone();
    let watched = tab.clone();
    let listener = fixture.ui.listen("chat-send-queue-changed", move |event| {
        if event["tab_id"] == watched {
            let data = owner
                .data
                .try_lock()
                .expect("queue notification follows store unlock");
            observed
                .lock()
                .push(data.as_ref().unwrap().index.stop_continuation.clone());
        }
    });
    let valid = StopContinuation {
        thread_id: thread.clone(),
        turn_id: Some("continued-turn".into()),
        send_id: Some("owner".into()),
        submitted: true,
    };
    for (saved, waiting) in [
        (
            StopContinuation {
                submitted: false,
                ..valid.clone()
            },
            false,
        ),
        (
            StopContinuation {
                turn_id: None,
                ..valid.clone()
            },
            false,
        ),
        (
            StopContinuation {
                thread_id: Some("another-thread".into()),
                ..valid.clone()
            },
            false,
        ),
        (
            StopContinuation {
                turn_id: Some("another-turn".into()),
                ..valid.clone()
            },
            false,
        ),
        (valid.clone(), true),
    ] {
        store.set_stop_continuation(&tab, Some(saved)).unwrap();
        let queue = svc.composer_send_queue(&tab).unwrap();
        assert_eq!(queue.stop_continuation_running, waiting);
        assert_eq!(
            serde_json::to_value(queue)
                .unwrap()
                .get("stopContinuationRunning")
                .is_some(),
            waiting
        );
    }
    let count = observations.lock().len();
    store
        .set_stop_continuation(&tab, Some(valid.clone()))
        .unwrap();
    assert_eq!(observations.lock().len(), count);
    let nonce = svc
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .session_binding_nonce
        .clone();
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("new-launch".into());
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = nonce;
    session.state.lock().phase = RuntimePhase::Loading;
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    session.state.lock().phase = RuntimePhase::Ready;
    assert!(
        svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    assert_eq!(store.stop_continuation(&tab).unwrap(), Some(valid));
    assert!(store.records(&tab).unwrap().is_empty());
    store.set_stop_continuation(&tab, None).unwrap();
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    fixture.ui.unlisten(listener);
    assert!(observations.lock().iter().any(Option::is_some));
    assert_eq!(observations.lock().last(), Some(&None));
}

#[test]
fn restored_continuation_ready_emits_once_without_changing_the_saved_continuation() {
    use crate::service::agent_runtime::{engine, model::RuntimePhase};
    use crate::service::pending_delivery_payloads::user_sends::continuity::StopContinuation;
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let svc = &fixture.service;
    let store = &svc.pending_delivery_payloads.user_sends;
    store.tab(&tab).running.store(true, Ordering::Release);
    let session = engine::for_tab(&tab).unwrap();
    let thread = session.context.lock().thread_id.clone();
    let continuation = StopContinuation {
        thread_id: thread.clone(),
        turn_id: Some("restored-open-turn".into()),
        send_id: Some("owner".into()),
        submitted: true,
    };
    store
        .set_stop_continuation(&tab, Some(continuation.clone()))
        .unwrap();
    session.state.lock().phase = RuntimePhase::Loading;
    session.context.lock().active_turn_id = None;
    engine::publish(svc, &tab, &session);
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    let changes = Arc::new(Mutex::new(Vec::new()));
    let observed = changes.clone();
    let watched = tab.clone();
    let service = svc.clone();
    let listener = fixture.ui.listen("chat-send-queue-changed", move |event| {
        if event["tab_id"] == watched {
            observed.lock().push(
                service
                    .composer_send_queue(&watched)
                    .unwrap()
                    .stop_continuation_running,
            );
        }
    });
    // Backfill adopts this same open turn before publishing Ready.
    session.context.lock().active_turn_id = continuation.turn_id.clone();
    let epoch = session.context.lock().epoch;
    assert!(session.state.lock().load(epoch, thread.as_deref().unwrap()));
    engine::publish(svc, &tab, &session);
    engine::publish(svc, &tab, &session);
    assert_eq!(*changes.lock(), vec![true]);
    assert_eq!(store.stop_continuation(&tab).unwrap(), Some(continuation));
    store.set_stop_continuation(&tab, None).unwrap();
    changes.lock().clear();
    session.state.lock().phase = RuntimePhase::Loading;
    engine::publish(svc, &tab, &session);
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    assert!(session.state.lock().load(epoch, thread.as_deref().unwrap()));
    engine::publish(svc, &tab, &session);
    engine::publish(svc, &tab, &session);
    assert!(changes.lock().is_empty());
    assert!(
        !svc.composer_send_queue(&tab)
            .unwrap()
            .stop_continuation_running
    );
    fixture.ui.unlisten(listener);
}

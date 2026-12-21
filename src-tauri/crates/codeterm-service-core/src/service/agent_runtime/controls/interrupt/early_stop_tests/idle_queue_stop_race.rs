use super::*;
use crate::service::{
    chat_send_transaction::{ChatSendState, RPC_WITHDRAWN_UNREAD},
    parked_user_delivery::test_support::{await_owner_idle, owner_wake_counts},
};

#[test]
fn idle_stop_withdraws_its_lone_head_even_when_a_follower_arrives_before_the_gate() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    let svc = &fixture.service;
    set_idle(svc, &tab);
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(&tab).unwrap();
    let admit = |text, sequence| {
        let reservation = store
            .reserve(authority.clone(), None, || {
                (uuid::Uuid::new_v4().to_string(), sequence)
            })
            .unwrap();
        let record = store.admit(&reservation, text, text, None).unwrap();
        svc.chat_send_ledger.admit_user(&record);
        record
    };
    let head = admit("opaque head", 1);
    let (_gate_hook, entered, release) = BeforeGateAcquireGuard::install(&tab);
    let stop = crate::async_runtime::spawn(crate::service::stop_execution::stop_agent_turn(
        svc.clone(),
        tab.clone(),
    ));
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .unwrap()
            .unwrap();
    });

    let queued = store.queued(&tab).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].send_id, head.send_id);
    let follower = admit("opaque follower", 2);
    assert_eq!(owner_wake_counts(svc, &tab), (0, 0));
    release.send(()).unwrap();

    let mut peer = BufReader::new(peer);
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut line = String::new();
            assert!(peer.read_line(&mut line).await.unwrap() > 0);
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "fixture/submit");
            assert_eq!(request["params"]["sendId"], follower.send_id);
            assert_eq!(request["params"]["input"]["text"], "opaque follower");
            let reply = json!({"id": request["id"], "result": {"turnId": "follower-turn"}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            assert_eq!(stop.await.unwrap().unwrap()["stopped"], true);
        })
        .await
        .unwrap();
    });
    await_owner_idle(&fixture, &tab);
    assert!(store.queued(&tab).unwrap().is_empty());
    let status = svc.chat_send_ledger.status(&head.send_id).unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    assert_eq!(status.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));
}

#[test]
fn stop_on_idle_queue_preserves_batch_and_never_wakes_user_owner_before_gate() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    set_idle(&fixture.service, &tab);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    let m1 = {
        let r1 = store
            .reserve(authority.clone(), Some("race-head".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store.admit(&r1, "first", "first", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m1);
    let m2 = {
        let r2 = store
            .reserve(authority.clone(), Some("race-follow".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store.admit(&r2, "second", "second", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m2);
    assert_eq!(owner_wake_counts(&fixture.service, &tab), (0, 0));

    let (_gate_guard, entered_rx, release_tx) = BeforeGateAcquireGuard::install(&tab);
    let stop_task = crate::async_runtime::spawn(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ));

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("Stop reaches pre-gate boundary")
            .unwrap();
    });

    // While Stop is paused right before session.gate.acquire(), no drain may have woken or written m1.
    assert_eq!(
        owner_wake_counts(&fixture.service, &tab),
        (0, 0),
        "Stop must not wake user owner before acquiring session.gate"
    );
    let queued = store.queued(&tab).unwrap();
    assert_eq!(queued.len(), 2);
    assert_eq!(queued[0].send_id, m1.send_id);
    assert_eq!(queued[1].send_id, m2.send_id);
    let m3 = {
        let reservation = store
            .reserve(authority, Some("after-stop-press".into()), || {
                (uuid::Uuid::new_v4().to_string(), 3)
            })
            .unwrap();
        store
            .admit(&reservation, "late third", "late third", None)
            .unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m3);
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "no queued send may be written before Stop acquires session.gate"
    );

    let expected_m1_id = m1.send_id.clone();
    let expected_m2_id = m2.send_id.clone();
    let expected_m3_id = m3.send_id.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for the batch submit frame")
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["method"], "fixture/submit");
        assert_eq!(submit["params"]["sendId"], expected_m1_id);
        assert!(submit["params"]["activeTurnId"].is_null());
        let wire = submit["params"]["input"]["text"].as_str().unwrap();
        assert!(wire.contains(&expected_m2_id));
        assert!(wire.find("first").unwrap() < wire.find("second").unwrap());
        assert!(!wire.contains("late third"));
        assert!(!wire.contains(&expected_m3_id));
        let reply = json!({"id": submit["id"], "result": {"turnId": "m2-turn"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for the post-press submit frame")
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["params"]["sendId"], expected_m3_id);
        assert_eq!(submit["params"]["input"]["text"], "late third");
        let reply = json!({"id": submit["id"], "result": {"turnId": "m2-turn"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    release_tx.send(()).unwrap();
    let result = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), stop_task)
            .await
            .expect("timed out waiting for stop_agent_turn")
            .unwrap()
            .unwrap()
    });
    assert_eq!(result["stopped"], json!(true));
    assert_eq!(result["reason"], json!("stopped"));

    let mut peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for the batch server task")
            .unwrap()
    });
    await_owner_idle(&fixture, &tab);
    assert!(store.queued(&tab).unwrap().is_empty());
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));

    assert!(owner_wake_counts(&fixture.service, &tab).0 > 0);
    let m1_status = fixture
        .service
        .chat_send_ledger
        .status(&m1.send_id)
        .unwrap();
    assert_ne!(m1_status.state, ChatSendState::Failed);

    let m2_status = fixture
        .service
        .chat_send_ledger
        .status(&m2.send_id)
        .unwrap();
    assert_ne!(m2_status.state, ChatSendState::Failed);
}

#[test]
fn ensure_for_stop_never_wakes_queued_user_sends() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    set_idle(&fixture.service, &tab);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    let m1 = {
        let r1 = store
            .reserve(authority.clone(), Some("ensure-stop-1".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store.admit(&r1, "first", "first", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m1);
    let m2 = {
        let r2 = store
            .reserve(authority, Some("ensure-stop-2".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store.admit(&r2, "second", "second", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m2);
    assert_eq!(owner_wake_counts(&fixture.service, &tab), (0, 0));

    crate::async_runtime::block_on(engine::ensure_for_stop(&fixture.service, &tab)).unwrap();

    assert_eq!(
        owner_wake_counts(&fixture.service, &tab),
        (0, 0),
        "ensure_for_stop must not wake user owner"
    );
    let queued = store.queued(&tab).unwrap();
    assert_eq!(queued.len(), 2);
    assert_eq!(queued[0].send_id, m1.send_id);
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "ensure_for_stop must not cause queued sends to write"
    );
}

struct DeskWorker(ServiceContext);

impl Drop for DeskWorker {
    fn drop(&mut self) {
        let _ = crate::service::session_persist::stop_worker(&self.0);
    }
}

#[test]
fn stop_recovering_session_at_new_epoch_wakes_queued_send_after_drop() {
    use std::sync::atomic::Ordering;

    let (fixture, tab, _old_peer, cleanup) =
        engine::sync_fixture::runtime_fixture_without_remote_history(EARLY_STOP_SYNC_SOURCE);
    let _storage = fixture.install_seeded_storage_desk();
    let _desk = DeskWorker(fixture.service.clone());
    let _cleanup = cleanup;
    let session = engine::for_tab(&tab).unwrap();
    let initial_epoch = session.context.lock().epoch;
    set_idle(&fixture.service, &tab);

    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    let m1 = {
        let r1 = store
            .reserve(authority, Some("recover-drop-1".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store
            .admit(&r1, "after-recovery", "after-recovery", None)
            .unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m1);

    let press = StopPress::at_press(&fixture.service, &tab).unwrap();
    assert_eq!(press.sends, HashSet::from([m1.send_id.clone()]));

    // Force ready_session -> None so interrupt_pressed recovers via ensure_for_stop at a new epoch.
    let old = session.process.lock().take();
    let unloaded_epoch = {
        let mut state = session.state.lock();
        let epoch = state.begin();
        state.phase = RuntimePhase::Unloaded { reason: None };
        epoch
    };
    session.context.lock().epoch = unloaded_epoch;
    session.thread_loaded.store(false, Ordering::Release);
    if let Some(old) = old {
        old.stop();
    }
    assert!(
        crate::service::agent_runtime::user_delivery::ready_session(&fixture.service, &tab)
            .is_none()
    );

    let (submitted_tx, submitted_rx) = tokio::sync::oneshot::channel::<(String, String)>();
    let factory_slot = Arc::new(Mutex::new(Some(submitted_tx)));
    assert!(fixture
        .service
        .set_ext(engine::TestProcessFactory(Box::new(move || {
            let (host, peer) = tokio::io::duplex(4096);
            let (reader, writer) = tokio::io::split(host);
            let process = crate::service::agent_runtime::process::Process::for_test(
                crate::service::agent_runtime::rpc::Client::attach(reader, writer),
            );
            let tx = factory_slot.clone();
            crate::async_runtime::spawn(async move {
                let (reader, mut writer) = tokio::io::split(peer);
                let mut lines = BufReader::new(reader).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let request: Value = serde_json::from_str(&line).unwrap();
                    let id = &request["id"];
                    let mut submitted = None;
                    let reply = match request["method"].as_str() {
                        Some("fixture/initialize") | Some("fixture/resume") => {
                            json!({"jsonrpc": "2.0", "id": id, "result": {}})
                        }
                        Some("fixture/submit") => {
                            let send_id = request["params"]["sendId"]
                                .as_str()
                                .unwrap()
                                .to_owned();
                            let text = request["params"]["input"]["text"]
                                .as_str()
                                .unwrap()
                                .to_owned();
                            submitted = Some((send_id, text));
                            json!({"jsonrpc": "2.0", "id": id, "result": {"turnId": "recovered-turn"}})
                        }
                        other => panic!("unexpected runtime request: {other:?}"),
                    };
                    if writer
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .is_err()
                    {
                        break;
                    }
                    if let Some(item) = submitted {
                        if let Some(sender) = tx.lock().take() {
                            let _ = sender.send(item);
                        }
                    }
                }
            });
            Ok(Arc::new(process))
        })))
        .is_ok());

    assert_eq!(owner_wake_counts(&fixture.service, &tab), (0, 0));
    let (_gate_guard, entered_rx, release_tx) = BeforeGateAcquireGuard::install(&tab);
    let stopping = {
        let svc = fixture.service.clone();
        let tab = tab.clone();
        crate::async_runtime::spawn_blocking(move || interrupt_pressed(&svc, &tab, Some(press)))
    };

    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("Stop reaches pre-gate boundary after ensure_for_stop recovery")
            .unwrap();
    });

    assert!(session.context.lock().epoch > initial_epoch);
    assert!(matches!(session.state.lock().phase, RuntimePhase::Ready));
    assert_eq!(
        owner_wake_counts(&fixture.service, &tab),
        (0, 0),
        "ensure_for_stop must not wake user owner before Stop acquires gate"
    );
    let queued = store.queued(&tab).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].send_id, m1.send_id);

    release_tx.send(()).unwrap();
    let outcome = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), stopping)
            .await
            .expect("timed out waiting for interrupt_pressed")
            .unwrap()
            .unwrap()
    });
    assert_eq!(
        outcome,
        InterruptOutcome::Dropped(InterruptDropped::TurnChanged)
    );
    assert!(owner_wake_counts(&fixture.service, &tab).0 > 0);

    let submitted = crate::async_runtime::block_on(async {
        let item = tokio::time::timeout(Duration::from_secs(5), submitted_rx)
            .await
            .expect("queued send must be woken and submitted after dropped Stop")
            .unwrap();
        drop(store.tab(&tab).runtime_drain.acquire().await.unwrap());
        item
    });
    assert_eq!(submitted, (m1.send_id.clone(), "after-recovery".to_owned()));
    assert!(store.queued(&tab).unwrap().is_empty());
    assert_ne!(
        fixture
            .service
            .chat_send_ledger
            .status(&m1.send_id)
            .unwrap()
            .state,
        ChatSendState::Failed
    );
}

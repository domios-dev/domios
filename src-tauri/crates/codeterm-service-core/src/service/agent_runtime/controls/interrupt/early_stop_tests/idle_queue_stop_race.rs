use super::*;
use crate::service::{
    chat_send_transaction::{ChatSendState, RPC_WITHDRAWN_UNREAD},
    parked_user_delivery::test_support::owner_wake_counts,
    pending_delivery_payloads::user_sends::continuity::ReceiptState,
};

#[test]
fn stop_on_idle_queue_never_wakes_user_owner_before_gate_and_head_withdrawal() {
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
            .reserve(authority, Some("race-follow".into()), || {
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
        "Stop must not wake user owner before acquiring session.gate and withdrawing head"
    );
    let queued = store.queued(&tab).unwrap();
    assert_eq!(queued.len(), 2);
    assert_eq!(queued[0].send_id, m1.send_id);
    assert_eq!(queued[1].send_id, m2.send_id);
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "no queued send may be written before Stop acquires session.gate"
    );

    let expected_m2_id = m2.send_id.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for m2 submit frame")
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["method"], "fixture/submit");
        assert_eq!(submit["params"]["sendId"], expected_m2_id);
        assert_eq!(submit["params"]["input"]["text"], "second");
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

    let _peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for m2 server task")
            .unwrap()
    });

    assert!(owner_wake_counts(&fixture.service, &tab).0 > 0);
    let m1_status = fixture
        .service
        .chat_send_ledger
        .status(&m1.send_id)
        .unwrap();
    assert_eq!(m1_status.state, ChatSendState::Failed);
    assert_eq!(m1_status.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    let receipts = store.receipts(&tab).unwrap();
    assert!(receipts
        .iter()
        .any(|receipt| receipt.send_id == m1.send_id && receipt.state == ReceiptState::Withdrawn));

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

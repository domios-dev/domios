use super::*;

#[test]
fn late_withdrawal_after_idle_does_not_requeue_and_unstopped_turn_withdrawal_fails() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_turn_scoped(QUEUED_MID_TURN_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    enable_queued_mid_turn(&session);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    let m0 = admit_send(&fixture.service, &tab, 1, "lw-0", "base");
    let (base_tx, base_rx) = tokio::sync::oneshot::channel::<()>();
    let (m1_id_tx, m1_id_rx) = tokio::sync::oneshot::channel::<String>();
    let (m1_joined_tx, m1_joined_rx) = tokio::sync::oneshot::channel::<()>();
    let (post_idle_tx, post_idle_rx) = tokio::sync::oneshot::channel::<()>();
    let (late_done_tx, late_done_rx) = tokio::sync::oneshot::channel::<()>();
    let (m2_id_tx, m2_id_rx) = tokio::sync::oneshot::channel::<String>();
    let (m2_running_tx, m2_running_rx) = tokio::sync::oneshot::channel::<()>();
    let (m3_id_tx, m3_id_rx) = tokio::sync::oneshot::channel::<String>();
    let (m3_joined_tx, m3_joined_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_m3_tx, release_m3_rx) = tokio::sync::oneshot::channel::<()>();
    let (server_svc, server_session, server_thread, m0_id) = (
        fixture.service.clone(),
        session.clone(),
        thread.clone(),
        m0.send_id.clone(),
    );

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let req0 = read_json_5s(&mut peer, "m0 submit").await;
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m0_id).await;
        base_tx.send(()).unwrap();
        let m1_id = wait_5s("m1 id", m1_id_rx).await.unwrap();
        let req_m1 = read_json_5s(&mut peer, "m1 mid-turn submit").await;
        assert_eq!(req_m1["params"]["sendId"], m1_id);
        let ack1 = json!({"id": req_m1["id"], "result": {"queued": true}});
        peer.get_mut()
            .write_all(format!("{ack1}\n").as_bytes())
            .await
            .unwrap();
        m1_joined_tx.send(()).unwrap();

        // Stop settles via cancelled reply (TurnState::Idle) BEFORE any SendWithdrawn for m1.
        let cancel = read_json_5s(&mut peer, "fixture/cancel for m0").await;
        assert_eq!(cancel["method"], "fixture/cancel");
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();
        wait_5s("m1 settled after idle", post_idle_rx)
            .await
            .unwrap();

        // A late SendWithdrawn after the turn has settled must not re-queue m1 or break its batch.
        crate::service::agent_runtime::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: m1_id.clone(),
                    turn_id: m0_id.clone(),
                },
                AgentRuntimeEvent::Notice {
                    thread_id: server_thread.clone(),
                    message: "after-late-withdrawn".into(),
                },
            ],
            2,
        )
        .await
        .unwrap();
        late_done_tx.send(()).unwrap();

        // Next turn m2 runs without a Stop; m3 joins m2 and is withdrawn without Stop -> Failed.
        let m2_id = wait_5s("m2 id", m2_id_rx).await.unwrap();
        let req2 = read_json_5s(&mut peer, "m2 fresh turn submit").await;
        assert_eq!(
            req2["params"]["sendId"], m2_id,
            "m1 must not be re-sent ahead of m2"
        );
        assert_eq!(req2["params"]["joined"], false);
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m2_id).await;
        m2_running_tx.send(()).unwrap();
        let m3_id = wait_5s("m3 id", m3_id_rx).await.unwrap();
        let req_m3 = read_json_5s(&mut peer, "m3 mid-turn submit").await;
        assert_eq!(req_m3["params"]["sendId"], m3_id);
        let ack3 = json!({"id": req_m3["id"], "result": {"queued": true}});
        peer.get_mut()
            .write_all(format!("{ack3}\n").as_bytes())
            .await
            .unwrap();
        m3_joined_tx.send(()).unwrap();
        wait_5s("m3 handoff finished", release_m3_rx).await.unwrap();
        crate::service::agent_runtime::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: m3_id.clone(),
                turn_id: m2_id.clone(),
            }],
            3,
        )
        .await
        .unwrap();
        let reply2 = json!({"id": req2["id"], "result": {"stopReason": "end_turn"}});
        peer.get_mut()
            .write_all(format!("{reply2}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m0 Working", base_rx)).unwrap();
    let m1 = admit_send(&fixture.service, &tab, 2, "lw-1", "late after idle");
    m1_id_tx.send(m1.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m1 joined", m1_joined_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("gate after m1 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));
    let mut changes = session.control_changes.subscribe();
    let stop = crate::async_runtime::block_on(wait_5s(
        "stop_agent_turn on m0",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop["stopped"], json!(true));
    crate::async_runtime::block_on(wait_5s("m1 settled out of turn_requests", async {
        loop {
            changes.borrow_and_update();
            if !session.turn_requests.lock().contains_key(&m1.send_id) {
                break;
            }
            changes.changed().await.unwrap();
        }
    }));
    post_idle_tx.send(()).unwrap();
    crate::async_runtime::block_on(wait_5s("late withdrawal batch applied", late_done_rx)).unwrap();
    assert_eq!(
        session.state.lock().notice.as_deref(),
        Some("after-late-withdrawn"),
        "sibling event in the late SendWithdrawn batch must survive"
    );
    let s1 = fixture
        .service
        .chat_send_ledger
        .status(&m1.send_id)
        .unwrap();
    assert_eq!(s1.state, ChatSendState::Failed);
    assert_eq!(s1.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());

    let m2 = admit_send(&fixture.service, &tab, 3, "lw-2", "fresh unstopped turn");
    m2_id_tx.send(m2.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m2 Working", m2_running_rx)).unwrap();
    let m3 = admit_send(&fixture.service, &tab, 4, "lw-3", "unstopped withdrawal");
    m3_id_tx.send(m3.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m3 joined", m3_joined_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("gate after m3 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));
    release_m3_tx.send(()).unwrap();
    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();
    let s3 = fixture
        .service
        .chat_send_ledger
        .status(&m3.send_id)
        .unwrap();
    assert_eq!(s3.state, ChatSendState::Failed);
    assert_eq!(s3.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert_no_more_writes(&mut peer);
}

fn assert_no_more_writes(peer: &mut BufReader<tokio::io::DuplexStream>) {
    assert!(
        matches!(
            Pin::new(peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "withdrawn messages must not be written again"
    );
}

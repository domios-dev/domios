use super::*;
use codeterm_plugin::agent_runtime::RuntimeTurnDetail;

#[test]
fn late_withdrawal_after_stop_settles_requeues_while_unstopped_turn_withdrawal_fails() {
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
    let (stop_settled_tx, stop_settled_rx) = tokio::sync::oneshot::channel::<()>();
    let (m1_running_tx, m1_running_rx) = tokio::sync::oneshot::channel::<()>();
    let (m2_id_tx, m2_id_rx) = tokio::sync::oneshot::channel::<String>();
    let (m2_joined_tx, m2_joined_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_m2_tx, release_m2_rx) = tokio::sync::oneshot::channel::<()>();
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

        let cancel = read_json_5s(&mut peer, "fixture/cancel for m0").await;
        assert_eq!(cancel["method"], "fixture/cancel");
        // Settle Stop via Idle BEFORE emitting SendWithdrawn for m1.
        crate::service::agent_runtime::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::TurnState {
                thread_id: server_thread.clone(),
                turn_id: Some(m0_id.clone()),
                parent_thread_id: None,
                state: RuntimeTurnState::Idle,
                detail: Some(RuntimeTurnDetail::Interrupted),
                status_line: None,
                started_at: None,
                completed_at: None,
            }],
            2,
        )
        .await
        .unwrap();
        wait_5s("stop_agent_turn settled", stop_settled_rx)
            .await
            .unwrap();
        crate::service::agent_runtime::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: m1_id.clone(),
                turn_id: m0_id.clone(),
            }],
            3,
        )
        .await
        .unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();

        // m1 runs as the next turn; m2 joins m1 and is withdrawn WITHOUT a Stop on m1.
        let req1 = read_json_5s(&mut peer, "re-queued m1 next turn").await;
        assert_eq!(req1["params"]["sendId"], m1_id);
        assert_eq!(req1["params"]["joined"], false);
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m1_id).await;
        m1_running_tx.send(()).unwrap();
        let m2_id = wait_5s("m2 id", m2_id_rx).await.unwrap();
        let req_m2 = read_json_5s(&mut peer, "m2 mid-turn submit").await;
        assert_eq!(req_m2["params"]["sendId"], m2_id);
        let ack2 = json!({"id": req_m2["id"], "result": {"queued": true}});
        peer.get_mut()
            .write_all(format!("{ack2}\n").as_bytes())
            .await
            .unwrap();
        m2_joined_tx.send(()).unwrap();
        wait_5s("m2 handoff finished", release_m2_rx).await.unwrap();
        crate::service::agent_runtime::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: m2_id.clone(),
                turn_id: m1_id.clone(),
            }],
            4,
        )
        .await
        .unwrap();
        let reply1 = json!({"id": req1["id"], "result": {"stopReason": "end_turn"}});
        peer.get_mut()
            .write_all(format!("{reply1}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m0 Working", base_rx)).unwrap();
    let m1 = admit_send(&fixture.service, &tab, 2, "lw-1", "after stop");
    m1_id_tx.send(m1.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m1 joined", m1_joined_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("gate after m1 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));
    let stop = crate::async_runtime::block_on(wait_5s(
        "stop_agent_turn on m0",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop["stopped"], json!(true));
    stop_settled_tx.send(()).unwrap();

    crate::async_runtime::block_on(wait_5s("m1 Working as next turn", m1_running_rx)).unwrap();
    let m2 = admit_send(&fixture.service, &tab, 3, "lw-2", "unstopped withdrawal");
    m2_id_tx.send(m2.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m2 joined", m2_joined_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("gate after m2 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));
    release_m2_tx.send(()).unwrap();
    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();
    let s2 = fixture
        .service
        .chat_send_ledger
        .status(&m2.send_id)
        .unwrap();
    assert_eq!(s2.state, ChatSendState::Failed);
    assert_eq!(s2.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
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
        "unstopped withdrawn message must not be written again"
    );
}

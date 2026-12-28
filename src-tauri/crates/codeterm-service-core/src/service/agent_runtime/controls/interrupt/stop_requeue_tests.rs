use super::*;
use crate::service::{
    chat_send_transaction::{
        ChatSendLedger, ChatSendState, RPC_MAY_HAVE_READ, RPC_QUEUED_IN_TURN,
        RPC_SENDING_AFTER_STOP, RPC_WITHDRAWN_UNREAD,
    },
    pending_delivery_payloads::user_sends::{
        dismissal::{DismissedBubble, UserSendDismissal},
        UserSendRecord, UserSendState, UserSendStore,
    },
};
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeMidTurnReply, RuntimeTurnState};
use serde_json::{json, Value};
use std::{
    pin::Pin,
    task::{Context, Poll, Waker},
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};

const QUEUED_MID_TURN_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    if (op.kind === 'interrupt') {
      return {
        action: {
          kind: 'notification',
          notification: {
            method: 'fixture/cancel',
            params: {threadId: op.threadId, turnId: op.activeTurnId},
            target: op.activeTurnId
              ? {threadId: op.threadId, turnId: op.activeTurnId}
              : {threadId: op.threadId}
          }
        },
        state: null
      };
    }
    if (op.activeTurnId) {
      return {
        action: {
          kind: 'request',
          call: {
            method: 'fixture/submit',
            params: {threadId: op.threadId, turnId: op.activeTurnId, sendId: op.sendId, text: op.input.text, joined: true},
            target: {threadId: op.threadId, turnId: op.activeTurnId}
          }
        },
        state: {stage: 'steer'}
      };
    }
    return {
      action: {
        kind: 'request',
        call: {
          method: 'fixture/submit',
          params: {threadId: op.threadId, sendId: op.sendId, text: op.input.text, joined: false},
          target: {threadId: op.threadId, turnId: op.sendId}
        }
      },
      state: {stage: 'start', turnId: op.sendId}
    };
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'interrupt') return {kind: 'complete', result: {kind: 'done'}};
    if (state && state.stage === 'steer') {
      return {kind: 'complete', result: {kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId}};
    }
    const turnId = (state && state.turnId) || op.sendId;
    return {
      kind: 'complete',
      result: {kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId, turnId},
      events: [{
        kind: 'turnState',
        threadId: op.threadId,
        turnId,
        state: 'idle',
        ...(reply.value && reply.value.stopReason === 'cancelled' ? {detail: 'interrupted'} : {})
      }]
    };
  },
  runtimeReduce(ctx, state, frames) { return {state, events: []}; }
};
"#;

fn admit_send(
    svc: &ServiceContext,
    tab: &str,
    sequence: u64,
    token: &str,
    text: &str,
) -> UserSendRecord {
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(tab).unwrap();
    let reservation = store
        .reserve(authority, Some(token.into()), || {
            (uuid::Uuid::new_v4().to_string(), sequence)
        })
        .unwrap();
    let record = store.admit(&reservation, text, text, None).unwrap();
    svc.chat_send_ledger.admit_user(&record);
    record
}

fn enable_queued_mid_turn(session: &Arc<engine::Session>) {
    let mut state = session.state.lock();
    state.mid_turn_input = true;
    state.mid_turn_reply = RuntimeMidTurnReply::Queued;
}

async fn publish_working(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    epoch: u64,
    thread_id: &str,
    turn_id: &str,
) {
    super::super::super::subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: thread_id.into(),
            turn_id: Some(turn_id.into()),
            parent_thread_id: None,
            state: RuntimeTurnState::Working,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        1,
    )
    .await
    .unwrap();
}

const WAIT_BOUND: Duration = Duration::from_secs(5);

async fn wait_5s<F: std::future::Future>(label: &str, fut: F) -> F::Output {
    tokio::time::timeout(WAIT_BOUND, fut)
        .await
        .unwrap_or_else(|_| panic!("timed out after 5s waiting for: {label}"))
}

async fn read_json_5s(peer: &mut BufReader<tokio::io::DuplexStream>, label: &str) -> Value {
    let mut line = String::new();
    let bytes = wait_5s(label, peer.read_line(&mut line))
        .await
        .unwrap_or_else(|error| panic!("read failed while waiting for {label}: {error}"));
    assert!(bytes > 0, "peer EOF while waiting for {label}");
    serde_json::from_str(&line)
        .unwrap_or_else(|error| panic!("invalid JSON for {label}: {error} (line={line:?})"))
}

/// Rule 1 + Rule 6: 1 or several waiting person messages proven unread on Stop are delivered right
/// away in FIFO order, each once, keeping the same send_id/correlationId, below Marker::Interrupted.
#[test]
fn stop_requeues_waiting_person_messages_in_order_and_delivers_once_below_interrupted() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_turn_scoped(QUEUED_MID_TURN_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    enable_queued_mid_turn(&session);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };

    let m0 = admit_send(&fixture.service, &tab, 1, "corr-0", "base turn");

    let (base_running_tx, base_running_rx) = tokio::sync::oneshot::channel::<()>();
    let (followups_tx, followups_rx) = tokio::sync::oneshot::channel::<(String, String)>();
    let (waiting_queued_tx, waiting_queued_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let m0_id = m0.send_id.clone();

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);

        // 1. Base turn opens with m0.
        let req0 = read_json_5s(&mut peer, "m0 base submit").await;
        assert_eq!(req0["method"], "fixture/submit");
        assert_eq!(req0["params"]["sendId"], m0_id);
        assert_eq!(req0["params"]["joined"], false);
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m0_id).await;
        base_running_tx.send(()).unwrap();
        let (m1_id, m2_id) = wait_5s("admitted m1/m2 ids", followups_rx).await.unwrap();

        // 2. m1 and m2 join the running turn via mid-turn queued submits.
        let mut seen_joined = Vec::new();
        for idx in 1..=2 {
            let req = read_json_5s(&mut peer, &format!("mid-turn submit #{idx}")).await;
            assert_eq!(req["method"], "fixture/submit");
            assert_eq!(req["params"]["joined"], true);
            seen_joined.push(req["params"]["sendId"].as_str().unwrap().to_owned());
            let reply = json!({"id": req["id"], "result": {"queued": true}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        assert_eq!(seen_joined, vec![m1_id.clone(), m2_id.clone()]);
        waiting_queued_tx.send(()).unwrap();

        // 3. Stop sends fixture/cancel; runtime proves m1 and m2 unread, then ends base turn.
        let cancel = read_json_5s(&mut peer, "fixture/cancel for m0").await;
        assert_eq!(cancel["method"], "fixture/cancel");
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: m1_id.clone(),
                    turn_id: m0_id.clone(),
                },
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: m2_id.clone(),
                    turn_id: m0_id.clone(),
                },
            ],
            2,
        )
        .await
        .unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();

        let next = read_json_5s(&mut peer, "re-queued owner batch").await;
        assert_eq!(next["method"], "fixture/submit");
        assert_eq!(next["params"]["sendId"], m1_id);
        assert_eq!(next["params"]["joined"], false);
        let wire = next["params"]["text"].as_str().unwrap();
        assert!(wire.contains(&m2_id));
        assert!(wire.find("first follow-up").unwrap() < wire.find("second follow-up").unwrap());
        assert!(
            server_session
                .cache
                .lock()
                .snapshot()
                .iter()
                .any(|row| row.system_subtype.as_deref() == Some("turn_interrupted")),
            "Interrupted marker must be appended before the re-queued turn starts"
        );
        // Wait for the writer receipt before injecting direct evidence.
        super::super::super::turn_requests::tests::wait_written(&server_session, &m1_id).await;
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendEvidence {
                thread_id: server_thread.clone(),
                send_id: m1_id.clone(),
                turn_id: m1_id.clone(),
                item_id: None,
            }],
            3,
        )
        .await
        .unwrap();
        let reply1 = json!({"id": next["id"], "result": {"stopReason": "end_turn"}});
        peer.get_mut()
            .write_all(format!("{reply1}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    // Wake drain for m0; once base turn is Working, admit m1 & m2 so they join mid-turn.
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("base turn Working", base_running_rx)).unwrap();
    let m1 = admit_send(&fixture.service, &tab, 2, "corr-1", "first follow-up");
    let m2 = admit_send(&fixture.service, &tab, 3, "corr-2", "second follow-up");
    followups_tx
        .send((m1.send_id.clone(), m2.send_id.clone()))
        .unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m1 and m2 joined mid-turn", waiting_queued_rx))
        .unwrap();

    // Acquiring session.gate guarantees user_delivery finished mark_rpc_queued_by_agent and finish_handoff for m2.
    crate::async_runtime::block_on(wait_5s("session.gate after m2 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&m2.send_id)
            .and_then(|status| status.pending_reason),
        Some(RPC_QUEUED_IN_TURN.into())
    );

    let stop = crate::async_runtime::block_on(wait_5s(
        "stop_agent_turn on m0",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop["stopped"], json!(true));

    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
    let s1 = fixture
        .service
        .chat_send_ledger
        .status(&m1.send_id)
        .unwrap();
    let s2 = fixture
        .service
        .chat_send_ledger
        .status(&m2.send_id)
        .unwrap();
    assert_eq!(s1.state, ChatSendState::Sent);
    assert_eq!(s1.correlation_id.as_deref(), Some("corr-1"));
    assert_eq!(s2.state, ChatSendState::Sent);
    assert_eq!(s2.correlation_id.as_deref(), Some("corr-2"));
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "each waiting message must be delivered exactly once"
    );
}

/// Rule 2: Uncertain mid-turn sends (no SendWithdrawn proof) and already-delivered sends are never
/// written again after Stop.
#[test]
fn uncertain_and_delivered_mid_turn_sends_are_never_requeued_on_stop() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_turn_scoped(QUEUED_MID_TURN_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    enable_queued_mid_turn(&session);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };

    let m0 = admit_send(&fixture.service, &tab, 1, "r2-0", "base");

    let (base_running_tx, base_running_rx) = tokio::sync::oneshot::channel::<()>();
    let (followups_tx, followups_rx) = tokio::sync::oneshot::channel::<(String, String)>();
    let (joined_done_tx, joined_done_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let m0_id = m0.send_id.clone();

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let req0 = read_json_5s(&mut peer, "m0 base submit").await;
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m0_id).await;
        base_running_tx.send(()).unwrap();
        let (m_read_id, m_unc_id) = wait_5s("admitted m_read/m_unc ids", followups_rx)
            .await
            .unwrap();

        for (label, expected) in [
            ("m_read mid-turn", &m_read_id),
            ("m_unc mid-turn", &m_unc_id),
        ] {
            let req = read_json_5s(&mut peer, label).await;
            assert_eq!(req["params"]["sendId"], expected.as_str());
            let reply = json!({"id": req["id"], "result": {"queued": true}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        // m_read is confirmed read before Stop; m_unc gets neither SendEvidence nor SendWithdrawn.
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendEvidence {
                thread_id: server_thread.clone(),
                send_id: m_read_id.clone(),
                turn_id: m0_id.clone(),
                item_id: None,
            }],
            2,
        )
        .await
        .unwrap();
        joined_done_tx.send(()).unwrap();

        let cancel = read_json_5s(&mut peer, "fixture/cancel for m0").await;
        assert_eq!(cancel["method"], "fixture/cancel");
        // A late SendWithdrawn for an already-Sent message is ignored quietly and never breaks the batch.
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: m_read_id.clone(),
                    turn_id: m0_id.clone(),
                },
                AgentRuntimeEvent::Notice {
                    thread_id: server_thread.clone(),
                    message: "sibling-event-survived".into(),
                },
            ],
            3,
        )
        .await
        .unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("base turn Working", base_running_rx)).unwrap();
    let m_read = admit_send(&fixture.service, &tab, 2, "r2-read", "already read");
    let m_uncertain = admit_send(&fixture.service, &tab, 3, "r2-unc", "unproven");
    followups_tx
        .send((m_read.send_id.clone(), m_uncertain.send_id.clone()))
        .unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m_read and m_unc joined", joined_done_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("session.gate after m_unc join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));

    let stop = crate::async_runtime::block_on(wait_5s(
        "stop_agent_turn on m0",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop["stopped"], json!(true));
    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();

    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&m_read.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    assert_eq!(
        session.state.lock().notice.as_deref(),
        Some("sibling-event-survived"),
        "a late SendWithdrawn must not break sibling events in the same batch"
    );
    let mut changes = session.control_changes.subscribe();
    crate::async_runtime::block_on(wait_5s("m_uncertain turn_requests settlement", async {
        while session
            .turn_requests
            .lock()
            .contains_key(&m_uncertain.send_id)
        {
            changes.changed().await.unwrap();
        }
    }));
    let unc_status = fixture
        .service
        .chat_send_ledger
        .status(&m_uncertain.send_id)
        .unwrap();
    assert_eq!(unc_status.state, ChatSendState::Unknown);
    assert!(unc_status
        .error
        .as_deref()
        .is_some_and(|error| error.starts_with(RPC_MAY_HAVE_READ)));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "neither uncertain nor already-read messages may be written again"
    );
}

/// Rule 3: The message that STARTED the stopped turn is never resent automatically; it stays
/// failed with withdrawn_unread so the person can press Resend.
#[test]
fn turn_starter_withdrawn_on_stop_stays_failed_withdrawn_unread() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_turn_scoped(QUEUED_MID_TURN_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    enable_queued_mid_turn(&session);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };

    let m0 = admit_send(&fixture.service, &tab, 1, "r3-0", "stopped starter");
    let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let m0_id = m0.send_id.clone();

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let req0 = read_json_5s(&mut peer, "m0 base submit").await;
        assert_eq!(req0["params"]["sendId"], m0_id);
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m0_id).await;
        started_tx.send(()).unwrap();

        let cancel = read_json_5s(&mut peer, "fixture/cancel for m0").await;
        assert_eq!(cancel["method"], "fixture/cancel");
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: m0_id.clone(),
                turn_id: m0_id.clone(),
            }],
            2,
        )
        .await
        .unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("m0 Working", started_rx)).unwrap();

    let stop = crate::async_runtime::block_on(wait_5s(
        "stop_agent_turn on m0",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop["stopped"], json!(true));
    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();

    let status = fixture
        .service
        .chat_send_ledger
        .status(&m0.send_id)
        .unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    assert_eq!(status.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "turn starter must never be re-sent automatically"
    );
}

/// Rule 4: A second Stop while the re-queued waiting message is starting stops it for good (no
/// loop), and a waiting message dismissed before Stop is never re-sent.
#[test]
fn second_stop_and_pre_stop_dismissal_prevent_requeue_loop() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_turn_scoped(QUEUED_MID_TURN_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    enable_queued_mid_turn(&session);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };

    let m0 = admit_send(&fixture.service, &tab, 1, "r4-0", "base");

    let (base_running_tx, base_running_rx) = tokio::sync::oneshot::channel::<()>();
    let (followups_tx, followups_rx) = tokio::sync::oneshot::channel::<(String, String, String)>();
    let (all_joined_tx, all_joined_rx) = tokio::sync::oneshot::channel::<()>();
    let (m1_started_tx, m1_started_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let m0_id = m0.send_id.clone();

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let req0 = read_json_5s(&mut peer, "m0 base submit").await;
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m0_id).await;
        base_running_tx.send(()).unwrap();
        let (md_id, m1_id, m2_id) = wait_5s("admitted follow-up ids", followups_rx)
            .await
            .unwrap();

        for idx in 1..=3 {
            let req = read_json_5s(&mut peer, &format!("mid-turn submit #{idx}")).await;
            assert_eq!(req["params"]["joined"], true);
            let reply = json!({"id": req["id"], "result": {"queued": true}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        all_joined_tx.send(()).unwrap();

        // Stop #1: withdraw m_dismissed, m1, m2. Only m1 and m2 are eligible; m_dismissed is skipped.
        let cancel1 = read_json_5s(&mut peer, "fixture/cancel #1").await;
        assert_eq!(cancel1["method"], "fixture/cancel");
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: md_id.clone(),
                    turn_id: m0_id.clone(),
                },
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: m1_id.clone(),
                    turn_id: m0_id.clone(),
                },
                AgentRuntimeEvent::SendWithdrawn {
                    thread_id: server_thread.clone(),
                    send_id: m2_id.clone(),
                    turn_id: m0_id.clone(),
                },
            ],
            2,
        )
        .await
        .unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();

        let req1 = read_json_5s(&mut peer, "re-queued owner batch").await;
        assert_eq!(req1["method"], "fixture/submit");
        assert_eq!(req1["params"]["sendId"], m1_id);
        assert_eq!(req1["params"]["joined"], false);
        let wire = req1["params"]["text"].as_str().unwrap();
        assert!(wire.contains(&m2_id));
        assert!(!wire.contains(&md_id));
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m1_id).await;
        m1_started_tx.send(()).unwrap();

        let cancel2 = read_json_5s(&mut peer, "fixture/cancel #2").await;
        assert_eq!(cancel2["method"], "fixture/cancel");
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: m1_id.clone(),
                turn_id: m1_id.clone(),
            }],
            3,
        )
        .await
        .unwrap();
        let reply1 = json!({"id": req1["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply1}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("base turn Working", base_running_rx)).unwrap();
    let m_dismissed = admit_send(&fixture.service, &tab, 2, "r4-del", "delete me");
    let m1 = admit_send(&fixture.service, &tab, 3, "r4-1", "requeued first");
    let m2 = admit_send(&fixture.service, &tab, 4, "r4-2", "requeued second");
    followups_tx
        .send((
            m_dismissed.send_id.clone(),
            m1.send_id.clone(),
            m2.send_id.clone(),
        ))
        .unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("all three follow-ups joined", all_joined_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("session.gate after m2 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));

    // Dismiss m_dismissed BEFORE Stop #1.
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .cancel_or_dismiss(
            &tab,
            UserSendDismissal {
                send_id: m_dismissed.send_id.clone(),
                send: DismissedBubble {
                    id: m_dismissed.send_id.clone(),
                    correlation_id: "r4-del".into(),
                    content: "delete me".into(),
                    sent_at_ms: 1,
                    echo: None,
                },
            },
        )
        .unwrap();

    let stop1 = crate::async_runtime::block_on(wait_5s(
        "stop #1",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop1["stopped"], json!(true));

    crate::async_runtime::block_on(wait_5s("m1 started after stop #1", m1_started_rx)).unwrap();

    let stop2 = crate::async_runtime::block_on(wait_5s(
        "stop #2",
        crate::service::stop_execution::stop_agent_turn(fixture.service.clone(), tab.clone()),
    ))
    .unwrap();
    assert_eq!(stop2["stopped"], json!(true));
    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();

    for id in [&m_dismissed.send_id, &m1.send_id, &m2.send_id] {
        let status = fixture.service.chat_send_ledger.status(id).unwrap();
        assert_eq!(status.state, ChatSendState::Failed);
        assert_eq!(status.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    }
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "second Stop must end the batch for good with no loop"
    );
}

#[test]
fn held_report_precedes_fresh_owner_input_and_a_second_stop_holds_only_proven_unread_input() {
    stopped_digest(crate::service::stop_execution::StopOrigin::Person);
}

#[test]
fn agent_stop_releases_reports_before_an_agent_correction_and_keeps_late_evidence_write_once() {
    stopped_digest(crate::service::stop_execution::StopOrigin::Agent);
}

fn stopped_digest(origin: crate::service::stop_execution::StopOrigin) {
    let agent = origin == crate::service::stop_execution::StopOrigin::Agent;
    let reason = if agent {
        "stopped_by_agent"
    } else {
        "stopped_by_person"
    };
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_turn_scoped(QUEUED_MID_TURN_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    enable_queued_mid_turn(&session);
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };

    let m0 = admit_send(&fixture.service, &tab, 1, "r5-0", "base turn");

    let (base_running_tx, base_running_rx) = tokio::sync::oneshot::channel::<()>();
    let (env_id_tx, env_id_rx) = tokio::sync::oneshot::channel::<String>();
    let (env_joined_tx, env_joined_rx) = tokio::sync::oneshot::channel::<()>();
    let (p2_working_tx, p2_working_rx) = tokio::sync::oneshot::channel::<()>();
    let (env2_id_tx, env2_id_rx) = tokio::sync::oneshot::channel::<String>();
    let (p2_and_env_tx, p2_and_env_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let m0_id = m0.send_id.clone();

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let req0 = read_json_5s(&mut peer, "m0 base submit").await;
        publish_working(&server_svc, &server_session, epoch, &server_thread, &m0_id).await;
        base_running_tx.send(()).unwrap();
        let env_id = wait_5s("admitted env1 id", env_id_rx).await.unwrap();

        // Worker report joins mid-turn.
        let req_env = read_json_5s(&mut peer, "env1 mid-turn submit").await;
        assert_eq!(req_env["params"]["sendId"], env_id);
        assert_eq!(req_env["params"]["joined"], true);
        let reply_env = json!({"id": req_env["id"], "result": {"queued": true}});
        peer.get_mut()
            .write_all(format!("{reply_env}\n").as_bytes())
            .await
            .unwrap();
        env_joined_tx.send(()).unwrap();

        // Stop #1 withdraws env1 -> held_after_stop, NO turn started for env1.
        let cancel1 = read_json_5s(&mut peer, "fixture/cancel #1").await;
        assert_eq!(cancel1["method"], "fixture/cancel");
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: env_id.clone(),
                turn_id: m0_id.clone(),
            }],
            2,
        )
        .await
        .unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();

        // The resumed prompt carries the report before the person's message.
        let req_p2 = read_json_5s(&mut peer, "p2 person next submit").await;
        let text = req_p2["params"]["text"].as_str().unwrap();
        assert!(text.find("worker report").unwrap() < text.find("person next").unwrap());
        assert_eq!(req_p2["params"]["joined"], false);
        let p2_id = req_p2["params"]["sendId"].as_str().unwrap().to_owned();
        publish_working(&server_svc, &server_session, epoch, &server_thread, &p2_id).await;
        p2_working_tx.send(()).unwrap();

        let env2_id = wait_5s("admitted env2 id", env2_id_rx).await.unwrap();
        let req_env2 = read_json_5s(&mut peer, "env2 mid-turn submit").await;
        assert_eq!(req_env2["params"]["sendId"], env2_id);
        assert_eq!(req_env2["params"]["joined"], true);
        let reply_env2 = json!({"id":req_env2["id"],"result":{"queued":true}});
        peer.get_mut()
            .write_all(format!("{reply_env2}\n").as_bytes())
            .await
            .unwrap();
        p2_and_env_tx.send(()).unwrap();

        // Only the new, individually queued report has proof of unread withdrawal.
        let cancel2 = read_json_5s(&mut peer, "fixture/cancel #2").await;
        assert_eq!(cancel2["method"], "fixture/cancel");
        super::super::super::subscriber::publish_events(
            &server_svc,
            &server_session,
            epoch,
            vec![AgentRuntimeEvent::SendWithdrawn {
                thread_id: server_thread.clone(),
                send_id: env2_id.clone(),
                turn_id: p2_id.clone(),
            }],
            3,
        )
        .await
        .unwrap();
        let reply_p2 = json!({"id": req_p2["id"], "result": {"stopReason": "cancelled"}});
        peer.get_mut()
            .write_all(format!("{reply_p2}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("base turn Working", base_running_rx)).unwrap();
    let env_text = "<domios from=\"tab\" label=\"Worker\">worker report</domios>";
    let env1 = admit_send(
        &fixture.service,
        &tab,
        2,
        "runtime-envelope:worker-report-1",
        env_text,
    );
    assert!(!env1.is_person_message());
    env_id_tx.send(env1.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("env1 joined mid-turn", env_joined_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("session.gate after env1 join", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));

    let stop1 = crate::async_runtime::block_on(wait_5s(
        "stop #1",
        crate::service::stop_execution::stop_agent_turn_with_origin(
            fixture.service.clone(),
            tab.clone(),
            origin,
        ),
    ))
    .unwrap();
    assert_eq!(stop1["stopped"], json!(true));

    // Verify env1 is Queued + held_after_stop (NOT failed, NOT running a turn).
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let queued = store.queued(&tab).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].send_id, env1.send_id);
    assert!(queued[0].held_after_stop);
    let env_status = fixture
        .service
        .chat_send_ledger
        .status(&env1.send_id)
        .unwrap();
    assert_eq!(env_status.state, ChatSendState::Pending);
    assert_eq!(env_status.pending_reason.as_deref(), Some(reason));

    // The person's new message resumes with the held report in the same input.
    let p2 = admit_send(
        &fixture.service,
        &tab,
        3,
        if agent {
            "runtime-envelope:correction"
        } else {
            "r5-p2"
        },
        if agent {
            "<domios from=\"tab\">person next</domios>"
        } else {
            "person next"
        },
    );
    let head = if agent { &env1.send_id } else { &p2.send_id };
    let member = if agent { &p2.send_id } else { &env1.send_id };
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("p2 Working", p2_working_rx)).unwrap();
    let env2 = admit_send(
        &fixture.service,
        &tab,
        4,
        "runtime-envelope:worker-report-2",
        "<domios from=\"tab\" label=\"Worker\">opaque new report</domios>",
    );
    env2_id_tx.send(env2.send_id.clone()).unwrap();
    fixture.service.wake_user_owner_on_state_change(&tab);
    crate::async_runtime::block_on(wait_5s("env1 joined p2 turn", p2_and_env_rx)).unwrap();
    crate::async_runtime::block_on(wait_5s("session.gate after env1 rejoin", async {
        let _gate = session.gate.acquire().await.unwrap();
    }));

    let stop2 = crate::async_runtime::block_on(wait_5s(
        "stop #2",
        crate::service::stop_execution::stop_agent_turn_with_origin(
            fixture.service.clone(),
            tab.clone(),
            origin,
        ),
    ))
    .unwrap();
    assert_eq!(stop2["stopped"], json!(true));
    let mut peer = crate::async_runtime::block_on(wait_5s("server completion", server)).unwrap();

    // The digest was written; only the separately withdrawn report returns to the queue.
    let queued_after = store.queued(&tab).unwrap();
    assert_eq!(queued_after.len(), 1);
    assert_eq!(queued_after[0].send_id, env2.send_id);
    assert!(queued_after[0].held_after_stop);
    let env_status2 = fixture
        .service
        .chat_send_ledger
        .status(&env2.send_id)
        .unwrap();
    assert_eq!(env_status2.state, ChatSendState::Pending);
    assert_eq!(env_status2.pending_reason.as_deref(), Some(reason));
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&env1.send_id)
            .unwrap()
            .state,
        ChatSendState::Unknown
    );
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&p2.send_id)
            .unwrap()
            .state,
        ChatSendState::Unknown
    );
    crate::async_runtime::block_on(wait_5s(
        "stopped owner request retires before late evidence",
        async {
            let mut changes = session.control_changes.subscribe();
            loop {
                changes.borrow_and_update();
                if !session.turn_requests.lock().contains_key(head) {
                    break;
                }
                changes.changed().await.unwrap();
            }
        },
    ));
    assert_eq!(
        session.maps.lock().digest_members(head),
        vec![member.clone()]
    );
    crate::async_runtime::block_on(super::super::super::subscriber::publish_events(
        &fixture.service,
        &session,
        epoch,
        vec![AgentRuntimeEvent::SendEvidence {
            thread_id: thread,
            send_id: head.clone(),
            turn_id: head.clone(),
            item_id: None,
        }],
        4,
    ))
    .unwrap();
    for send in [&p2.send_id, &env1.send_id] {
        assert_eq!(
            fixture.service.chat_send_ledger.status(send).unwrap().state,
            ChatSendState::Sent
        );
    }
    assert!(session.maps.lock().digest_members(head).is_empty());
    let still_held = store.queued(&tab).unwrap();
    assert_eq!(still_held.len(), 1);
    assert_eq!(still_held[0].send_id, env2.send_id);
    assert!(still_held[0].held_after_stop);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "late proof never writes another input"
    );
}

/// Rule 8: A restart between Stop's requeue and delivery restores the re-queued person message
/// with its intact payload and sending_after_stop reason (never lost, never doubled), while a
/// crash while still Uncertain restores as Unknown and never replays.
#[test]
fn restart_between_stop_and_delivery_preserves_requeued_send_without_doubling() {
    use crate::service::pending_delivery_payloads::user_sends::{
        continuity::WithdrawnRequeue, UserSendAuthority,
    };

    let dir = tempfile::tempdir().unwrap();
    let store1 = UserSendStore::open(dir.path()).unwrap();
    let authority = || UserSendAuthority {
        tab_id: "tab".into(),
        pty_id: None,
        binding_nonce: "launch".into(),
        pty_session_generation: None,
        provider_id: "provider".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    };
    let m_requeued = {
        let r_requeued = store1
            .reserve(authority(), Some("corr-requeued".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store1
            .admit(
                &r_requeued,
                "deliver after crash",
                "deliver after crash",
                None,
            )
            .unwrap()
    };
    assert!(store1.claim(&m_requeued, Some("thread")).unwrap());
    store1.finish_handoff(&m_requeued, false).unwrap();

    let m_uncertain = {
        let r_uncertain = store1
            .reserve(authority(), Some("corr-uncertain".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store1
            .admit(
                &r_uncertain,
                "never replay uncertain",
                "never replay uncertain",
                None,
            )
            .unwrap()
    };
    assert!(store1.claim(&m_uncertain, Some("thread")).unwrap());
    store1.finish_handoff(&m_uncertain, false).unwrap();

    // Stop proved m_requeued unread -> moved to Queued + requeued_after_stop before crash.
    assert!(matches!(
        store1
            .commit_withdrawn_requeue("tab", &m_requeued.send_id, "launch")
            .unwrap(),
        WithdrawnRequeue::PersonNextTurn(_)
    ));

    // Simulated daemon restart: reopen store from disk into a fresh ledger.
    let store2 = UserSendStore::open(dir.path()).unwrap();
    let ledger = ChatSendLedger::default();
    for receipt in store2.receipts("tab").unwrap() {
        ledger.restore_user_receipt(&receipt);
    }
    let records = store2.records("tab").unwrap();
    assert_eq!(records.len(), 1);
    for record in &records {
        ledger.restore_user_record(record);
    }

    let restored_requeued = records
        .iter()
        .find(|record| record.send_id == m_requeued.send_id)
        .unwrap();
    assert_eq!(restored_requeued.state, UserSendState::Queued);
    assert!(restored_requeued.requeued_after_stop);
    assert_eq!(
        store2.prepared(restored_requeued).unwrap(),
        "deliver after crash"
    );
    let s_requeued = ledger.status(&m_requeued.send_id).unwrap();
    assert_eq!(s_requeued.state, ChatSendState::Pending);
    assert_eq!(
        s_requeued.pending_reason.as_deref(),
        Some(RPC_SENDING_AFTER_STOP)
    );

    // Prior-epoch Uncertain record was retired into a receipt at load and never replays.
    let s_uncertain = ledger.status(&m_uncertain.send_id).unwrap();
    assert_eq!(s_uncertain.state, ChatSendState::Unknown);
}

mod late_withdrawal;

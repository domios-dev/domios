use super::*;
use serde_json::{json, Value};
use std::{
    pin::Pin,
    task::{Context, Poll, Waker},
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};

const EARLY_STOP_SYNC_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    const method = {
      initialize: 'fixture/initialize',
      resumeThread: 'fixture/resume',
      readHistory: 'fixture/history',
      submitTurn: 'fixture/submit',
      interrupt: 'fixture/interrupt'
    }[op.kind];
    const call = op.kind === 'interrupt'
      ? {method, params: op, target: {threadId: op.threadId, turnId: op.activeTurnId}}
      : {method, params: op};
    return {action: {kind: 'request', call}, state: null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'initialize') return {kind: 'complete', result: {kind: 'initialized'}};
    if (op.kind === 'resumeThread') return {kind: 'complete', result: {kind: 'threadLoaded', threadId: op.threadId, settings: op.settings}};
    if (op.kind === 'readHistory') return {kind: 'complete', result: {kind: 'historyPage', threadId: op.threadId, items: [], openItems: [], order: op.order}};
    if (op.kind === 'interrupt') return {kind: 'complete', result: {kind: 'done'}};
    return {kind: 'complete', result: {kind: 'turnAccepted', threadId: op.threadId, sendId: op.sendId, turnId: reply.value.turnId}};
  },
  runtimeReduce(ctx, state, frames) { return {state: null, events: []}; }
};
"#;

fn set_idle(svc: &ServiceContext, tab: &str) {
    svc.mux.write().get_tab_mut(tab).unwrap().agent_state =
        Some(crate::agent::state_verdict::live_state_for_runtime(
            &codeterm_plugin::agent_runtime::RuntimeTurnState::Idle,
            None,
            None,
        ));
}

async fn publish_interrupted_idle(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    epoch: u64,
    thread_id: String,
    turn_id: &str,
) {
    super::super::super::subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![
            codeterm_plugin::agent_runtime::AgentRuntimeEvent::TurnState {
                thread_id,
                turn_id: Some(turn_id.into()),
                parent_thread_id: None,
                state: codeterm_plugin::agent_runtime::RuntimeTurnState::Idle,
                detail: Some(codeterm_plugin::agent_runtime::RuntimeTurnDetail::Interrupted),
                status_line: None,
                started_at: None,
                completed_at: None,
            },
        ],
        2,
    )
    .await
    .unwrap();
}

#[test]
fn stop_after_submit_reply_before_working_interrupts_the_opened_turn() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    set_idle(&fixture.service, &tab);
    let status = fixture
        .service
        .chat_send_ledger
        .try_start_scoped_with_normalization(&tab, "opaque", None, None, Default::default())
        .unwrap();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["method"], "fixture/submit");
        let reply = json!({"id": submit["id"], "result": {"turnId": "early-turn-1"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        peer.read_line(&mut line).await.unwrap();
        let interrupt_req: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(interrupt_req["method"], "fixture/interrupt");
        assert_eq!(interrupt_req["params"]["activeTurnId"], "early-turn-1");
        let reply = json!({"id": interrupt_req["id"], "result": {}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        publish_interrupted_idle(
            &server_svc,
            &server_session,
            epoch,
            server_thread,
            "early-turn-1",
        )
        .await;
        peer
    });

    crate::async_runtime::block_on(async {
        let _gate = session.gate.acquire().await.unwrap();
        super::super::super::transport::submit_loaded(
            &fixture.service,
            &session,
            &process,
            &status.send_id,
            crate::service::messenger::AgentInput::Human(
                crate::service::messenger::HumanInput::composer("opaque"),
            ),
        )
        .await
        .unwrap();
    });
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("early-turn-1")
    );
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_state
            .as_ref()
            .unwrap()
            .state,
        codeterm_types::pty::TimelineState::Idle
    );
    assert!(runtime_stop_pending(&fixture.service, &tab));

    let result = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ))
    .unwrap();
    assert_eq!(result["stopped"], json!(true));
    assert_eq!(result["reason"], json!("stopped"));
    assert!(session.context.lock().active_turn_id.is_none());
    let _peer = crate::async_runtime::block_on(server).unwrap();
}

#[test]
fn stop_between_submit_dispatch_and_reply_waits_and_interrupts_opened_turn() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    set_idle(&fixture.service, &tab);
    let status = fixture
        .service
        .chat_send_ledger
        .try_start_scoped_with_normalization(&tab, "opaque", None, None, Default::default())
        .unwrap();
    let (dispatched_tx, dispatched_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_reply_tx, release_reply_rx) = tokio::sync::oneshot::channel::<()>();
    let server_svc = fixture.service.clone();
    let server_session = session.clone();
    let server_thread = thread.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["method"], "fixture/submit");
        dispatched_tx.send(()).unwrap();
        release_reply_rx.await.unwrap();
        let reply = json!({"id": submit["id"], "result": {"turnId": "early-turn-2"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        peer.read_line(&mut line).await.unwrap();
        let interrupt_req: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(interrupt_req["method"], "fixture/interrupt");
        assert_eq!(interrupt_req["params"]["activeTurnId"], "early-turn-2");
        let reply = json!({"id": interrupt_req["id"], "result": {}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        publish_interrupted_idle(
            &server_svc,
            &server_session,
            epoch,
            server_thread,
            "early-turn-2",
        )
        .await;
        peer
    });

    let submit_task = {
        let svc = fixture.service.clone();
        let session = session.clone();
        let process = process.clone();
        let send_id = status.send_id.clone();
        crate::async_runtime::spawn(async move {
            let _gate = session.gate.acquire().await.unwrap();
            super::super::super::transport::submit_loaded(
                &svc,
                &session,
                &process,
                &send_id,
                crate::service::messenger::AgentInput::Human(
                    crate::service::messenger::HumanInput::composer("opaque"),
                ),
            )
            .await
            .unwrap();
        })
    };

    crate::async_runtime::block_on(dispatched_rx).unwrap();
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(runtime_stop_pending(&fixture.service, &tab));
    let press = StopPress::at_press(&fixture.service, &tab).unwrap();
    assert!(press.turns.is_empty());
    assert!(press.sends.contains(&status.send_id));

    let stopping = {
        let svc = fixture.service.clone();
        let tab = tab.clone();
        crate::async_runtime::spawn_blocking(move || interrupt_pressed(&svc, &tab, Some(press)))
    };
    release_reply_tx.send(()).unwrap();
    crate::async_runtime::block_on(submit_task).unwrap();
    let outcome = crate::async_runtime::block_on(stopping).unwrap().unwrap();
    assert!(matches!(outcome, InterruptOutcome::Stopped { .. }));
    assert!(session.context.lock().active_turn_id.is_none());
    let _peer = crate::async_runtime::block_on(server).unwrap();
}

#[test]
fn stop_before_drain_claims_queued_send_withdraws_it_without_writing() {
    use crate::service::pending_delivery_payloads::user_sends::{
        continuity::ReceiptState, UserSendAuthority,
    };

    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    set_idle(&fixture.service, &tab);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = UserSendAuthority {
        tab_id: tab.clone(),
        pty_id: None,
        binding_nonce: context.binding_nonce.clone(),
        pty_session_generation: None,
        provider_id: session.provider.clone(),
        session_id: context.thread_id.clone(),
        observed_session_id: context.thread_id.clone(),
        prelaunch: false,
    };
    let reservation = store
        .reserve(authority, Some("early-stop-queued".into()), || {
            (uuid::Uuid::new_v4().to_string(), 1)
        })
        .unwrap();
    let record = store.admit(&reservation, "opaque", "opaque", None).unwrap();
    fixture.service.chat_send_ledger.admit_user(&record);
    assert!(runtime_stop_pending(&fixture.service, &tab));

    let result = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ))
    .unwrap();
    assert_eq!(result["stopped"], json!(true));
    assert_eq!(result["reason"], json!("stopped"));
    assert!(store.queued(&tab).unwrap().is_empty());
    let receipts = store.receipts(&tab).unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].send_id, record.send_id);
    assert_eq!(receipts[0].state, ReceiptState::Withdrawn);
    let status = fixture
        .service
        .chat_send_ledger
        .status(&record.send_id)
        .unwrap();
    assert_eq!(
        status.state,
        crate::service::chat_send_transaction::ChatSendState::Failed
    );
    assert_eq!(
        status.error.as_deref(),
        Some(crate::service::chat_send_transaction::RPC_WITHDRAWN_UNREAD)
    );
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "withdrawn queued send must never be written to the runtime"
    );
}

#[test]
fn stop_when_nothing_was_sent_still_returns_not_working() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    set_idle(&fixture.service, &tab);
    assert!(!runtime_stop_pending(&fixture.service, &tab));
    let result = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ))
    .unwrap();
    assert_eq!(result["stopped"], json!(false));
    assert_eq!(result["reason"], json!("not_working"));
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "idle stop with no sends must not write an interrupt"
    );
}

#[test]
fn stop_on_idle_queue_withdraws_only_head_and_wakes_following_send() {
    use crate::service::pending_delivery_payloads::user_sends::continuity::ReceiptState;

    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    set_idle(&fixture.service, &tab);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    let r1 = store
        .reserve(authority.clone(), Some("queued-head".into()), || {
            (uuid::Uuid::new_v4().to_string(), 1)
        })
        .unwrap();
    let m1 = store.admit(&r1, "first", "first", None).unwrap();
    fixture.service.chat_send_ledger.admit_user(&m1);
    let r2 = store
        .reserve(authority, Some("queued-follow".into()), || {
            (uuid::Uuid::new_v4().to_string(), 2)
        })
        .unwrap();
    let m2 = store.admit(&r2, "second", "second", None).unwrap();
    fixture.service.chat_send_ledger.admit_user(&m2);

    let expected_m2_id = m2.send_id.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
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

    let result = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
        fixture.service.clone(),
        tab.clone(),
    ))
    .unwrap();
    assert_eq!(result["stopped"], json!(true));
    assert_eq!(result["reason"], json!("stopped"));

    let _peer = crate::async_runtime::block_on(server).unwrap();

    let m1_status = fixture
        .service
        .chat_send_ledger
        .status(&m1.send_id)
        .unwrap();
    assert_eq!(
        m1_status.state,
        crate::service::chat_send_transaction::ChatSendState::Failed
    );
    assert_eq!(
        m1_status.error.as_deref(),
        Some(crate::service::chat_send_transaction::RPC_WITHDRAWN_UNREAD)
    );
    let receipts = store.receipts(&tab).unwrap();
    assert!(receipts
        .iter()
        .any(|receipt| receipt.send_id == m1.send_id && receipt.state == ReceiptState::Withdrawn));

    let m2_status = fixture
        .service
        .chat_send_ledger
        .status(&m2.send_id)
        .unwrap();
    assert_ne!(
        m2_status.state,
        crate::service::chat_send_transaction::ChatSendState::Failed
    );
}

#[test]
fn stop_pressed_with_two_queued_sends_drops_as_turn_changed_once_second_opens_turn() {
    use crate::service::pending_delivery_payloads::user_sends::UserSendAuthority;

    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    set_idle(&fixture.service, &tab);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = || UserSendAuthority {
        tab_id: tab.clone(),
        pty_id: None,
        binding_nonce: context.binding_nonce.clone(),
        pty_session_generation: None,
        provider_id: session.provider.clone(),
        session_id: context.thread_id.clone(),
        observed_session_id: context.thread_id.clone(),
        prelaunch: false,
    };
    let r1 = store
        .reserve(authority(), Some("two-queued-1".into()), || {
            (uuid::Uuid::new_v4().to_string(), 1)
        })
        .unwrap();
    let m1 = store.admit(&r1, "first", "first", None).unwrap();
    fixture.service.chat_send_ledger.admit_user(&m1);
    let r2 = store
        .reserve(authority(), Some("two-queued-2".into()), || {
            (uuid::Uuid::new_v4().to_string(), 2)
        })
        .unwrap();
    let m2 = store.admit(&r2, "second", "second", None).unwrap();
    fixture.service.chat_send_ledger.admit_user(&m2);

    let press = StopPress::at_press(&fixture.service, &tab).unwrap();
    assert!(press.turns.is_empty());
    assert_eq!(press.sends, HashSet::from([m1.send_id.clone()]));
    assert!(!press.sends.contains(&m2.send_id));

    // m1 finished and m2 opened turn-2 before Stop acquired session.gate.
    assert!(store.discard_queued_from_ended_launch(&m1).unwrap());
    assert!(store.discard_queued_from_ended_launch(&m2).unwrap());
    session.context.lock().active_turn_id = Some("turn-2".into());
    session
        .maps
        .lock()
        .remember_turn_opener(context.epoch, &thread, "turn-2", &m2.send_id);

    let outcome = interrupt_pressed(&fixture.service, &tab, Some(press)).unwrap();
    assert_eq!(
        outcome,
        InterruptOutcome::Dropped(InterruptDropped::TurnChanged)
    );
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("turn-2")
    );
    let mut peer = BufReader::new(peer);
    assert!(
        matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ),
        "dropped Stop must not interrupt turn-2"
    );
}

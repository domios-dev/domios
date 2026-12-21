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
    if (reply.kind === 'error') {
      return {kind: 'refused', reason: {code: 'provider_refused', message: reply.error.message}, beforeAcceptance: false};
    }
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
    fixture.service.bind_user_send_owner();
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
    fixture.service.bind_user_send_owner();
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
    fixture.service.bind_user_send_owner();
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
    let record = {
        let reservation = store
            .reserve(authority, Some("early-stop-queued".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store.admit(&reservation, "opaque", "opaque", None).unwrap()
    };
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
    let m1 = {
        let r1 = store
            .reserve(authority.clone(), Some("queued-head".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store.admit(&r1, "first", "first", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m1);
    let m2 = {
        let r2 = store
            .reserve(authority, Some("queued-follow".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store.admit(&r2, "second", "second", None).unwrap()
    };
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
    fixture.service.bind_user_send_owner();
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
    let m1 = {
        let r1 = store
            .reserve(authority(), Some("two-queued-1".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store.admit(&r1, "first", "first", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m1);
    let m2 = {
        let r2 = store
            .reserve(authority(), Some("two-queued-2".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store.admit(&r2, "second", "second", None).unwrap()
    };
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

/// Defect B (non-turn-scoped runtime): a steered mid-turn send that received no
/// SendEvidence before TurnUpdated::Idle (Interrupted) settles immediately to Unknown with
/// agent_may_have_read, persists to UserSendStore receipt, and clears claimed_sends.
#[test]
fn non_turn_scoped_unproven_written_send_settles_agent_may_have_read_on_stop_idle() {
    use crate::service::{
        chat_send_transaction::{ChatSendState, RPC_MAY_HAVE_READ},
        pending_delivery_payloads::user_sends::continuity::ReceiptState,
    };
    use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnDetail, RuntimeTurnState};

    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    fixture.service.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let (thread, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    let m0 = {
        let r0 = store
            .reserve(authority.clone(), Some("sync-0".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store.admit(&r0, "base", "base", None).unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m0);
    let m3 = {
        let r3 = store
            .reserve(authority, Some("sync-3".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store
            .admit(&r3, "steered before stop", "steered before stop", None)
            .unwrap()
    };
    fixture.service.chat_send_ledger.admit_user(&m3);

    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for base submit frame")
            .unwrap();
        let req0: Value = serde_json::from_str(&line).unwrap();
        let reply0 = json!({"id": req0["id"], "result": {"turnId": "sync-turn"}});
        peer.get_mut()
            .write_all(format!("{reply0}\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("timed out waiting for second submit frame")
            .unwrap();
        let req3: Value = serde_json::from_str(&line).unwrap();
        let reply3 = json!({"id": req3["id"], "result": {"turnId": "sync-turn"}});
        peer.get_mut()
            .write_all(format!("{reply3}\n").as_bytes())
            .await
            .unwrap();
        peer
    });

    crate::async_runtime::block_on(async {
        for (record, text) in [(&m0, "base"), (&m3, "steered before stop")] {
            assert!(store.claim(record, Some(thread.as_str())).unwrap());
            assert!(fixture.service.chat_send_ledger.begin_user_handoff(
                record,
                text,
                fixture.service.chat_send_anchor(&tab)
            ));
            let _gate = session.gate.acquire().await.unwrap();
            super::super::super::transport::submit_loaded(
                &fixture.service,
                &session,
                &process,
                &record.send_id,
                crate::service::messenger::AgentInput::Human(
                    crate::service::messenger::HumanInput::composer(text),
                ),
            )
            .await
            .unwrap();
            store.finish_handoff(record, false).unwrap();
            store.complete(record).unwrap();
        }
        super::super::super::subscriber::publish_events(
            &fixture.service,
            &session,
            epoch,
            vec![
                AgentRuntimeEvent::TurnState {
                    thread_id: thread.clone(),
                    turn_id: Some("sync-turn".into()),
                    parent_thread_id: None,
                    state: RuntimeTurnState::Idle,
                    detail: Some(RuntimeTurnDetail::Interrupted),
                    status_line: None,
                    started_at: None,
                    completed_at: None,
                },
                AgentRuntimeEvent::SendEvidence {
                    thread_id: thread.clone(),
                    send_id: m0.send_id.clone(),
                    turn_id: "sync-turn".into(),
                    item_id: None,
                },
            ],
            2,
        )
        .await
        .unwrap();
    });
    let _peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("timed out waiting for sync server task")
            .unwrap()
    });

    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&m0.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    let m3_status = fixture
        .service
        .chat_send_ledger
        .status(&m3.send_id)
        .unwrap();
    assert_eq!(m3_status.state, ChatSendState::Unknown);
    assert!(m3_status
        .error
        .as_deref()
        .is_some_and(|error| error.starts_with(RPC_MAY_HAVE_READ)));
    assert!(
        !session
            .context
            .lock()
            .claimed_sends
            .iter()
            .any(|claim| claim.send_id == m3.send_id),
        "settled unproven send must be cleared from claimed_sends"
    );
    super::super::super::inbound::persist_outcome(&fixture.service, &m3.send_id);
    let receipt = store
        .receipts(&tab)
        .unwrap()
        .into_iter()
        .find(|receipt| receipt.send_id == m3.send_id)
        .unwrap();
    assert_eq!(receipt.state, ReceiptState::Uncertain);
    assert!(receipt
        .reason
        .as_deref()
        .is_some_and(|reason| reason.starts_with(RPC_MAY_HAVE_READ)));
}

/// M1: ledger transitions BEFORE UserSendStore commits Queued; concurrent dismissal or nonce
/// rotation between prepare/ledger and commit rolls back the ledger and leaves zero Queued records.
#[test]
fn withdrawn_requeue_rolls_back_cleanly_on_concurrent_dismissal_and_nonce_rotation() {
    use crate::service::{
        chat_send_transaction::{
            ChatSendLedger, ChatSendState, SendLiveBinding, RPC_SENDING_AFTER_STOP,
            RPC_WITHDRAWN_UNREAD,
        },
        pending_delivery_payloads::user_sends::{
            continuity::WithdrawnRequeue,
            dismissal::{DismissedBubble, UserSendDismissal},
            UserSendAuthority, UserSendStore,
        },
    };

    let dir = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(dir.path()).unwrap();
    let ledger = ChatSendLedger::default();
    let authority = || UserSendAuthority {
        tab_id: "tab".into(),
        pty_id: None,
        binding_nonce: "nonce-1".into(),
        pty_session_generation: None,
        provider_id: "provider".into(),
        session_id: Some("thread".into()),
        observed_session_id: Some("thread".into()),
        prelaunch: false,
    };

    // Case 1: concurrent dismissal between ledger requeue and store commit.
    let m_dismiss = {
        let r = store
            .reserve(authority(), Some("m1-dismiss".into()), || {
                (uuid::Uuid::new_v4().to_string(), 1)
            })
            .unwrap();
        store
            .admit(&r, "dismissed mid-requeue", "dismissed mid-requeue", None)
            .unwrap()
    };
    ledger.admit_user(&m_dismiss);
    assert!(store.claim(&m_dismiss, Some("thread")).unwrap());
    store.finish_handoff(&m_dismiss, false).unwrap();
    assert!(ledger.bind_rpc_send(
        &m_dismiss.send_id,
        SendLiveBinding {
            session_id: Some("thread".into()),
            binding_nonce: Some("nonce-1".into()),
        },
    ));
    ledger.mark_rpc_queued_by_agent(&m_dismiss.send_id).unwrap();

    // Step 1: read-only prepare leaves record Uncertain (never visible to drain).
    assert!(matches!(
        store
            .prepare_withdrawn_requeue("tab", &m_dismiss.send_id, "nonce-1")
            .unwrap(),
        WithdrawnRequeue::PersonNextTurn(_)
    ));
    assert!(store.queued("tab").unwrap().is_empty());

    // Step 2: ledger transitions first (removing rpc_by_id).
    let (requeued_status, rollback) = ledger
        .requeue_withdrawn_rpc_send(
            "tab",
            "thread",
            "nonce-1",
            &m_dismiss.send_id,
            m_dismiss.authority.clone(),
            RPC_SENDING_AFTER_STOP,
        )
        .unwrap();
    assert_eq!(requeued_status.state, ChatSendState::Pending);
    assert!(!ledger.has_rpc_handoff(&m_dismiss.send_id));

    // Concurrent dismissal arrives before Step 3 commits Queued to disk.
    store
        .cancel_or_dismiss(
            "tab",
            UserSendDismissal {
                send_id: m_dismiss.send_id.clone(),
                send: DismissedBubble {
                    id: m_dismiss.send_id.clone(),
                    correlation_id: "m1-dismiss".into(),
                    content: "dismissed mid-requeue".into(),
                    sent_at_ms: 1,
                    echo: None,
                },
            },
        )
        .unwrap();

    // Step 3 refuses to commit Queued; explicit rollback restores rpc_by_id so withdraw_rpc_send settles it.
    assert!(matches!(
        store
            .commit_withdrawn_requeue("tab", &m_dismiss.send_id, "nonce-1")
            .unwrap(),
        WithdrawnRequeue::NotRequeued
    ));
    assert!(store.queued("tab").unwrap().is_empty());
    ledger.rollback_requeued_rpc_send(rollback);
    assert!(ledger.has_rpc_handoff(&m_dismiss.send_id));
    let failed = ledger
        .withdraw_rpc_send("tab", "thread", "nonce-1", &m_dismiss.send_id)
        .unwrap();
    assert_eq!(failed.state, ChatSendState::Failed);
    assert_eq!(failed.error.as_deref(), Some(RPC_WITHDRAWN_UNREAD));
    store.persist_runtime_status(&failed).unwrap();
    assert!(store.records("tab").unwrap().is_empty());

    // Case 2: binding_nonce rotates between prepare and ledger/commit -> never queued on disk.
    let m_rotate = {
        let r = store
            .reserve(authority(), Some("m1-rotate".into()), || {
                (uuid::Uuid::new_v4().to_string(), 2)
            })
            .unwrap();
        store
            .admit(&r, "rotated mid-requeue", "rotated mid-requeue", None)
            .unwrap()
    };
    ledger.admit_user(&m_rotate);
    assert!(store.claim(&m_rotate, Some("thread")).unwrap());
    store.finish_handoff(&m_rotate, false).unwrap();
    assert!(ledger.bind_rpc_send(
        &m_rotate.send_id,
        SendLiveBinding {
            session_id: Some("thread".into()),
            binding_nonce: Some("nonce-1".into()),
        },
    ));
    ledger.mark_rpc_queued_by_agent(&m_rotate.send_id).unwrap();

    assert!(matches!(
        store
            .prepare_withdrawn_requeue("tab", &m_rotate.send_id, "nonce-1")
            .unwrap(),
        WithdrawnRequeue::PersonNextTurn(_)
    ));
    assert!(ledger
        .requeue_withdrawn_rpc_send(
            "tab",
            "thread",
            "nonce-2",
            &m_rotate.send_id,
            m_rotate.authority.clone(),
            RPC_SENDING_AFTER_STOP,
        )
        .is_none());
    assert!(matches!(
        store
            .commit_withdrawn_requeue("tab", &m_rotate.send_id, "nonce-2")
            .unwrap(),
        WithdrawnRequeue::NotRequeued
    ));
    assert!(store.queued("tab").unwrap().is_empty());
}

async fn publish_working(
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
                state: codeterm_plugin::agent_runtime::RuntimeTurnState::Working,
                detail: None,
                status_line: None,
                started_at: Some(1),
                completed_at: None,
            },
        ],
        1,
    )
    .await
    .unwrap();
}

#[test]
fn stop_refused_before_turn_started_waits_for_working_and_interrupts_once() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    fixture.service.bind_user_send_owner();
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
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["method"], "fixture/submit");
        let reply = json!({"id": submit["id"], "result": {"turnId": "pre-start-1"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();

        // First interrupt arrives before turn/started: provider refuses it.
        line.clear();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let first_interrupt: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(first_interrupt["method"], "fixture/interrupt");
        assert_eq!(first_interrupt["params"]["activeTurnId"], "pre-start-1");
        let refused = json!({
            "id": first_interrupt["id"],
            "error": {"code": -32600, "message": "expected active turn id pre-start-1"}
        });
        peer.get_mut()
            .write_all(format!("{refused}\n").as_bytes())
            .await
            .unwrap();

        // Provider now reports turn/started; Stop must carry out the interrupt automatically.
        publish_working(
            &server_svc,
            &server_session,
            epoch,
            server_thread.clone(),
            "pre-start-1",
        )
        .await;

        line.clear();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let second_interrupt: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(second_interrupt["method"], "fixture/interrupt");
        assert_eq!(second_interrupt["params"]["activeTurnId"], "pre-start-1");
        let accepted = json!({"id": second_interrupt["id"], "result": {}});
        peer.get_mut()
            .write_all(format!("{accepted}\n").as_bytes())
            .await
            .unwrap();
        publish_interrupted_idle(
            &server_svc,
            &server_session,
            epoch,
            server_thread,
            "pre-start-1",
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

    let result = crate::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(5),
            crate::service::stop_execution::stop_agent_turn_typed(
                fixture.service.clone(),
                tab.clone(),
            ),
        )
        .await
    })
    .unwrap()
    .unwrap();
    assert_eq!(result["stopped"], json!(true));
    assert_eq!(result["reason"], json!("stopped"));
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(session
        .cache
        .lock()
        .rows()
        .any(|row| row.system_subtype.as_deref() == Some("turn_interrupted")));
    let _peer = crate::async_runtime::block_on(server).unwrap();
}

#[test]
fn stop_refused_after_turn_started_returns_stop_refused_without_retry() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    fixture.service.bind_user_send_owner();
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
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({"id": submit["id"], "result": {"turnId": "started-turn-1"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();

        line.clear();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let interrupt_req: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(interrupt_req["method"], "fixture/interrupt");
        let refused = json!({
            "id": interrupt_req["id"],
            "error": {"code": -32600, "message": "genuine post-start refusal"}
        });
        peer.get_mut()
            .write_all(format!("{refused}\n").as_bytes())
            .await
            .unwrap();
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
        publish_working(&fixture.service, &session, epoch, thread, "started-turn-1").await;
    });

    let err = crate::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(5),
            crate::service::stop_execution::stop_agent_turn_typed(
                fixture.service.clone(),
                tab.clone(),
            ),
        )
        .await
    })
    .unwrap()
    .unwrap_err();
    assert!(matches!(
        err,
        crate::service::stop_execution::StopTabError::Refused {
            code: "stop_refused",
            ..
        }
    ));
    let _peer = crate::async_runtime::block_on(server).unwrap();
}

#[test]
fn stop_refused_before_turn_started_settles_if_turn_completes_idle() {
    let (fixture, tab, peer, _cleanup) =
        engine::test_support::runtime_fixture_with(EARLY_STOP_SYNC_SOURCE);
    fixture.service.bind_user_send_owner();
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
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({"id": submit["id"], "result": {"turnId": "fast-turn-1"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();

        line.clear();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let interrupt_req: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(interrupt_req["method"], "fixture/interrupt");
        let refused = json!({
            "id": interrupt_req["id"],
            "error": {"code": -32600, "message": "turn already closing"}
        });
        peer.get_mut()
            .write_all(format!("{refused}\n").as_bytes())
            .await
            .unwrap();
        publish_interrupted_idle(
            &server_svc,
            &server_session,
            epoch,
            server_thread,
            "fast-turn-1",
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

    let result = crate::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(5),
            crate::service::stop_execution::stop_agent_turn_typed(
                fixture.service.clone(),
                tab.clone(),
            ),
        )
        .await
    })
    .unwrap()
    .unwrap();
    assert_eq!(result["stopped"], json!(true));
    assert_eq!(result["reason"], json!("stopped"));
    assert!(session.context.lock().active_turn_id.is_none());
    let _peer = crate::async_runtime::block_on(server).unwrap();
}

mod idle_queue_stop_race;

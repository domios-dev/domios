use super::active_turn_hold::{admit_a_send, hold_a_send, source_with_send_ids};
use super::*;
use crate::service::agent_runtime::user_delivery;
use crate::service::chat_send_transaction::{ChatSendLedger, ChatSendState, RPC_TURN_UNANSWERED};
use crate::service::pending_delivery_payloads::user_sends::continuity::ReceiptState;
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use std::{
    pin::Pin,
    task::{Context, Poll, Waker},
};
use tokio::io::{AsyncBufRead, DuplexStream};

fn starts_its_own_turns(session: &Session, source: &str) {
    let manifest = json!({
        "id":"sync-send-fixture","version":"1.0.0","displayName":"Fixture",
        "capabilities":{"agentProvider":true,"chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},
            "agentRuntime":{"runtime":"stdio-jsonrpc","command":{"binary":"fixture-cli","args":[]},
                "turnScopedRequests":["submitTurn"],"unwrittenRefusalCodes":[-32096],
                "interrupt":{"beforeFirstTurn":true,"agentStartedTurns":true},
                "requestMethods":{"submitTurn":["fixture/submit"],"interrupt":["fixture/cancel"]},
                "notificationMethods":[]}},
        "permissions":{"subprocess":{"allow":["fixture-cli"]}}
    });
    let manifest = PluginManifest::from_json_str(&manifest.to_string()).unwrap();
    *session.adapter.lock() = Some(Arc::new(JsProvider::new(
        manifest,
        Arc::new(PluginVm::from_source("sync-send-fixture", source.into()).unwrap()),
    )));
}

fn publish_turn(
    svc: &ServiceContext,
    session: &Arc<Session>,
    turn: &str,
    state: RuntimeTurnState,
    detail: Option<RuntimeTurnDetail>,
) {
    let (thread_id, epoch) = {
        let context = session.context.lock();
        (context.thread_id.clone().unwrap(), context.epoch)
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id,
            turn_id: Some(turn.into()),
            parent_thread_id: None,
            state,
            detail,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        now(),
    ))
    .unwrap();
}

fn next_frame(peer: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line)).await
    })
    .expect("the host writes the next frame")
    .unwrap();
    serde_json::from_str(&line).unwrap()
}

fn assert_nothing_more_written(peer: &mut BufReader<DuplexStream>) {
    assert!(matches!(
        Pin::new(peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));
}

#[test]
fn stop_interrupts_a_turn_the_agent_started_and_a_message_waits_for_its_reported_end() {
    let source = source_with_send_ids();
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    starts_its_own_turns(&session, &source);
    let mut peer = BufReader::new(peer);
    publish_turn(svc, &session, "own", RuntimeTurnState::Working, None);
    assert!(session.turn_requests.lock().is_empty());

    let stop = crate::async_runtime::spawn(crate::service::stop_execution::stop_agent_turn(
        svc.clone(),
        tab.clone(),
    ));
    assert_eq!(next_frame(&mut peer)["method"], "fixture/cancel");

    // The agent has not reported the end yet, so the turn stays and the message waits for it.
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("own")
    );
    let record = hold_a_send(svc, &tab);
    assert_nothing_more_written(&mut peer);

    publish_turn(
        svc,
        &session,
        "own",
        RuntimeTurnState::Idle,
        Some(RuntimeTurnDetail::Interrupted),
    );
    let stopped = crate::async_runtime::block_on(stop).unwrap().unwrap();
    assert_eq!(stopped["stopped"], true);
    assert!(matches!(
        session.state.lock().phase,
        crate::service::agent_runtime::model::RuntimePhase::Ready
    ));
    let written = next_frame(&mut peer);
    assert_eq!(written["method"], "fixture/submit");
    assert_eq!(written["params"]["sendId"], record.send_id.as_str());
    assert_nothing_more_written(&mut peer);
}

#[test]
fn a_turn_the_agent_starts_after_a_stop_may_ask_its_own_questions() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let cancelled = || session.prompts_cancelled.load(Ordering::Acquire);
    for declared in [false, true] {
        if declared {
            starts_its_own_turns(&session, SOURCE);
        }
        // A finished turn id never opens again, so each pass names its own turns.
        let stopped = format!("stopped-{declared}");
        let next = format!("next-{declared}");
        publish_turn(svc, &session, &stopped, RuntimeTurnState::Working, None);
        session.prompts_cancelled.store(true, Ordering::Release);
        publish_turn(svc, &session, &stopped, RuntimeTurnState::Working, None);
        assert!(cancelled(), "the stopped turn gets no new questions");
        publish_turn(svc, &session, &stopped, RuntimeTurnState::Idle, None);
        publish_turn(svc, &session, &next, RuntimeTurnState::Working, None);
        assert_eq!(cancelled(), !declared);
        publish_turn(svc, &session, &next, RuntimeTurnState::Idle, None);
    }
}

#[test]
fn a_refused_message_says_why_at_once_and_after_a_restart_and_is_never_written_again() {
    for (code, outcome, receipt_state, marker) in [
        (
            -32096,
            ChatSendState::Failed,
            ReceiptState::Failed,
            "runtime_rejected_before_write",
        ),
        (
            -32050,
            ChatSendState::Unknown,
            ReceiptState::Uncertain,
            RPC_TURN_UNANSWERED,
        ),
    ] {
        let source =
            source_with_send_ids().replace("beforeAcceptance:false", "beforeAcceptance:true");
        let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        starts_its_own_turns(&session, &source);
        let server = crate::async_runtime::spawn(async move {
            let mut peer = BufReader::new(peer);
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let reply =
                json!({"id":request["id"],"error":{"code":code,"message":"opaque refusal"}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            peer
        });
        let mut changes = session.control_changes.subscribe();
        let record = admit_a_send(svc, &tab);
        user_delivery::drain(svc, &tab).unwrap();
        let mut peer = crate::async_runtime::block_on(server).unwrap();
        crate::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    changes.borrow_and_update();
                    if session.turn_requests.lock().is_empty() {
                        break;
                    }
                    changes.changed().await.unwrap();
                }
            })
            .await
        })
        .expect("the refusal settles the request");

        let says_why = |status: &crate::service::chat_send_transaction::ChatSendStatus| {
            assert_eq!(status.state, outcome, "code {code}");
            let error = status.error.as_deref().unwrap();
            assert!(error.starts_with(marker), "{error}");
            assert!(error.contains("opaque refusal"), "{error}");
        };
        says_why(&svc.chat_send_ledger.status(&record.send_id).unwrap());
        assert!(session.context.lock().active_turn_id.is_none());
        assert_eq!(
            session.cache.lock().get(&record.send_id).is_some(),
            outcome == ChatSendState::Unknown,
            "only a message that may have arrived keeps its row"
        );

        let receipts = svc
            .pending_delivery_payloads
            .user_sends
            .receipts(&tab)
            .unwrap();
        let receipt = receipts
            .iter()
            .find(|receipt| receipt.send_id == record.send_id)
            .unwrap();
        assert!(receipt.state == receipt_state);
        let stored = serde_json::to_string(receipt).unwrap();
        let reopened = ChatSendLedger::default();
        reopened.restore_user_receipt(&serde_json::from_str(&stored).unwrap());
        says_why(&reopened.status(&record.send_id).unwrap());

        user_delivery::drain(svc, &tab).unwrap();
        assert_nothing_more_written(&mut peer);
    }
}

#[test]
fn host_digest_rows_do_not_mask_an_unwritten_refusal_for_any_member() {
    let source = source_with_send_ids().replace("beforeAcceptance:false", "beforeAcceptance:true");
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    starts_its_own_turns(&session, &source);
    svc.extensions
        .get_or_init(super::super::TestTurnTasks::default);
    let head = admit_a_send(svc, &tab);
    let member = admit_a_send(svc, &tab);
    user_delivery::drain(svc, &tab).unwrap();

    let mut peer = BufReader::new(peer);
    let request = next_frame(&mut peer);
    assert_eq!(request["params"]["sendId"], head.send_id);
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some(head.send_id.as_str())
    );
    assert!(session.cache.lock().get(&member.send_id).is_some());

    crate::async_runtime::block_on(async {
        let reply = json!({
            "id": request["id"],
            "error": {"code": -32096, "message": "opaque digest refusal"},
        });
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
    });
    svc.ext::<super::super::TestTurnTasks>()
        .0
        .wait(&tab, Duration::from_secs(5));

    for record in [head, member] {
        let status = svc.chat_send_ledger.status(&record.send_id).unwrap();
        assert_eq!(status.state, ChatSendState::Failed);
        assert_eq!(
            status.error.as_deref(),
            Some("runtime_rejected_before_write: opaque digest refusal")
        );
        assert!(session.cache.lock().get(&record.send_id).is_none());
    }
    assert!(svc
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    assert_nothing_more_written(&mut peer);
}

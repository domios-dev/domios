use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::{
    chat_send_transaction::ChatSendState,
    messenger::{HumanInput, Messenger},
    parked_user_delivery::test_support::await_owner_idle,
    pending_delivery_payloads::user_sends::queue::{
        QueuedSendAction, QueuedSendKey, QueuedSendOutcome,
    },
    test_fixture::ServiceFixture,
};
use std::{
    pin::Pin,
    task::{Context, Poll, Waker},
};
use tokio::io::AsyncBufRead;

async fn await_busy_turn_settled(session: &Arc<Session>) {
    let mut changes = session.control_changes.subscribe();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            changes.borrow_and_update();
            let pending = session.turn_requests.lock().contains_key("busy");
            let active = session.context.lock().active_turn_id.as_deref() == Some("busy");
            if !pending && !active {
                return;
            }
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("busy turn settles after reply");
}

fn mark_turn_working(svc: &ServiceContext, session: &Arc<Session>) -> (String, String) {
    let (thread, epoch, nonce) = {
        let context = session.context.lock();
        (
            context.thread_id.clone().unwrap(),
            context.epoch,
            context.binding_nonce.clone(),
        )
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        session,
        epoch,
        vec![AgentRuntimeEvent::TurnState {
            thread_id: thread.clone(),
            turn_id: Some("busy".into()),
            parent_thread_id: None,
            state: RuntimeTurnState::Working,
            detail: None,
            status_line: None,
            started_at: None,
            completed_at: None,
        }],
        now(),
    ))
    .unwrap();
    (thread, nonce)
}

fn start_active_turn(
    svc: &ServiceContext,
    session: &Arc<Session>,
    peer: tokio::io::DuplexStream,
    expect_follow_up: bool,
) -> (
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<(BufReader<tokio::io::DuplexStream>, Option<Value>)>,
) {
    let process = session.process.lock().clone().unwrap();
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let first: Value = serde_json::from_str(&line).unwrap();
        released.await.unwrap();
        let reply = json!({"id": first["id"], "result": {"stopReason": "end_turn"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        let next = if expect_follow_up {
            line.clear();
            tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
                .await
                .expect("remaining queued message arrives after turn ends")
                .unwrap();
            Some(serde_json::from_str::<Value>(&line).unwrap())
        } else {
            None
        };
        (peer, next)
    });
    let mut busy = operation(&session.context.lock());
    if let RuntimeOperation::SubmitTurn { send_id, .. } = &mut busy {
        *send_id = "busy".into();
    }
    let (_, written) =
        crate::async_runtime::block_on(engine::run_submit(svc, session, &process, busy));
    assert!(written);
    (release, server)
}

#[test]
fn composer_held_behind_active_turn_is_listed_emits_queue_change_and_cancel_prevents_write_on_turn_end(
) {
    let source = SOURCE.replace("turnId:'turn'", "turnId:op.sendId");
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let (release, server) = start_active_turn(svc, &session, peer, false);

    fixture.ui.0.lock().clear();
    let status = svc
        .start_composer_chat_send(
            &tab,
            "held composer prompt",
            HumanInput::composer("held composer prompt"),
            None,
            Some("tok-held-1".into()),
            false,
        )
        .unwrap();
    assert_eq!(status.state, ChatSendState::Pending);
    assert_eq!(status.pending_reason.as_deref(), Some(ACTIVE_TURN_HOLD));
    assert!(
        fixture
            .ui
            .0
            .lock()
            .iter()
            .any(|(name, payload)| name == "chat-send-queue-changed" && payload["tab_id"] == tab),
        "admitting a composer send emits chat-send-queue-changed"
    );

    let queue = serde_json::to_value(svc.composer_send_queue(&tab).unwrap()).unwrap();
    let items = queue["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["sendId"], status.send_id);
    assert_eq!(items[0]["correlationId"], "tok-held-1");
    assert_eq!(items[0]["version"], 0);
    assert_eq!(items[0]["preview"], "held composer prompt");

    let outcome = svc
        .change_composer_send_queue(
            &tab,
            QueuedSendAction::Cancel {
                key: QueuedSendKey {
                    send_id: status.send_id.clone(),
                    correlation_id: "tok-held-1".into(),
                    version: 0,
                },
            },
        )
        .unwrap();
    assert!(matches!(outcome, QueuedSendOutcome::Cancelled));
    let cancelled = svc.chat_send_ledger.status(&status.send_id).unwrap();
    assert_eq!(cancelled.state, ChatSendState::Failed);
    assert_eq!(
        cancelled.error.as_deref(),
        Some("user_cancelled_queued_send")
    );
    assert!(
        serde_json::to_value(svc.composer_send_queue(&tab).unwrap()).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    release.send(()).unwrap();
    let (mut peer, _) = crate::async_runtime::block_on(server).unwrap();
    crate::async_runtime::block_on(await_busy_turn_settled(&session));
    await_owner_idle(&fixture, &tab);
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));
}

#[test]
fn composer_held_with_picture_can_be_cancelled_and_appended_text_arrives_on_turn_end() {
    let source = SOURCE
        .replace("turnId:'turn'", "turnId:op.sendId")
        .replace(
            "params:{threadId:op.threadId}",
            "params:{threadId:op.threadId,input:op.input}",
        );
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let (release, server) = start_active_turn(svc, &session, peer, true);

    let pic_path = fixture.temp.path().join("shot.png");
    std::fs::write(&pic_path, b"png-bytes").unwrap();
    let pic_str = pic_path.to_string_lossy().replace('\\', "/");
    let first_raw =
        format!("first with pic <domios type=\"attachment\" kind=\"image\" path=\"{pic_str}\" />");
    let second_raw =
        format!("second with pic <domios type=\"attachment\" kind=\"image\" path=\"{pic_str}\" />");

    let first = svc
        .start_composer_chat_send(
            &tab,
            &first_raw,
            HumanInput::composer(&first_raw),
            None,
            Some("tok-pic-1".into()),
            false,
        )
        .unwrap();
    let second = svc
        .start_composer_chat_send(
            &tab,
            &second_raw,
            HumanInput::composer(&second_raw),
            None,
            Some("tok-pic-2".into()),
            false,
        )
        .unwrap();

    let queue = serde_json::to_value(svc.composer_send_queue(&tab).unwrap()).unwrap();
    assert_eq!(queue["items"].as_array().unwrap().len(), 2);

    assert!(matches!(
        svc.change_composer_send_queue(
            &tab,
            QueuedSendAction::Cancel {
                key: QueuedSendKey {
                    send_id: second.send_id,
                    correlation_id: "tok-pic-2".into(),
                    version: 0,
                },
            },
        )
        .unwrap(),
        QueuedSendOutcome::Cancelled
    ));

    let appended = svc
        .change_composer_send_queue(
            &tab,
            QueuedSendAction::Append {
                key: QueuedSendKey {
                    send_id: first.send_id,
                    correlation_id: "tok-pic-1".into(),
                    version: 0,
                },
                text: "added from tray".into(),
            },
        )
        .unwrap();
    assert!(matches!(appended, QueuedSendOutcome::Appended { .. }));

    release.send(()).unwrap();
    let (_peer, next) = crate::async_runtime::block_on(server).unwrap();
    let frame = next.expect("remaining queued message arrives after turn ends");
    assert_eq!(frame["method"], "fixture/submit");
    let delivered_text = frame["params"]["input"]["text"].as_str().unwrap_or("");
    assert!(delivered_text.contains("first with pic"));
    assert!(delivered_text.contains("added from tray"));
    assert!(!delivered_text.contains("second with pic"));
}

#[test]
fn composer_claim_first_and_agent_kept_unread_are_unavailable() {
    let source = SOURCE.replace("turnId:'turn'", "turnId:op.sendId");
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let (thread, _) = mark_turn_working(svc, &session);

    let status = svc
        .start_composer_chat_send(
            &tab,
            "racing prompt",
            HumanInput::composer("racing prompt"),
            None,
            Some("tok-race".into()),
            false,
        )
        .unwrap();
    await_owner_idle(&fixture, &tab);
    let store = &svc.pending_delivery_payloads.user_sends;
    let record = store.head(&tab).unwrap().unwrap();
    let key = QueuedSendKey {
        send_id: status.send_id.clone(),
        correlation_id: "tok-race".into(),
        version: 0,
    };

    // Drain claims under tab.data lock before writing -> cancel must report Unavailable.
    assert!(store.claim(&record, Some(thread.as_str())).unwrap());
    let queue = serde_json::to_value(svc.composer_send_queue(&tab).unwrap()).unwrap();
    assert!(queue["items"].as_array().unwrap().is_empty());
    assert_eq!(queue["claimed"], json!([status.send_id]));
    assert!(matches!(
        svc.change_composer_send_queue(&tab, QueuedSendAction::Cancel { key: key.clone() })
            .unwrap(),
        QueuedSendOutcome::Unavailable
    ));

    // Once handed to the agent's own queue (finish_handoff(false) leaves it Uncertain/kept unread),
    // it stays unlisted and unavailable for take-back.
    store.finish_handoff(&record, false).unwrap();
    let queue_kept = serde_json::to_value(svc.composer_send_queue(&tab).unwrap()).unwrap();
    assert!(queue_kept["items"].as_array().unwrap().is_empty());
    assert!(matches!(
        svc.change_composer_send_queue(&tab, QueuedSendAction::Cancel { key })
            .unwrap(),
        QueuedSendOutcome::Unavailable
    ));
    await_owner_idle(&fixture, &tab);
}

#[test]
fn composer_held_survives_daemon_restart_while_agent_message_is_not_listed() {
    let source = SOURCE.replace("turnId:'turn'", "turnId:op.sendId");
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let (thread, nonce) = mark_turn_working(svc, &session);

    // Admit a human composer message and a non-composer (agent/system) message behind the active turn.
    let composer = svc
        .start_composer_chat_send(
            &tab,
            "survives restart",
            HumanInput::composer("survives restart"),
            None,
            Some("tok-restart".into()),
            false,
        )
        .unwrap();
    let _agent = Messenger::deliver_turn_resume(
        svc,
        &tab,
        None,
        &thread,
        &nonce,
        None,
        "agent restart message",
    )
    .unwrap();
    await_owner_idle(&fixture, &tab);

    let before = serde_json::to_value(svc.composer_send_queue(&tab).unwrap()).unwrap();
    let before_items = before["items"].as_array().unwrap();
    assert_eq!(before_items.len(), 1);
    assert_eq!(before_items[0]["sendId"], composer.send_id);

    // Simulate a daemon restart with a fresh ServiceFixture reading the same persisted data dir.
    let snapshot_mux =
        MultiplexerState::from_session_snapshot(&svc.mux.read().to_session_snapshot());
    let restarted = ServiceFixture::new_at(snapshot_mux, fixture.temp.path());
    let restarted_hold = restarted
        .service
        .hold_sends_for_provider_switch(&tab)
        .unwrap();
    let after =
        serde_json::to_value(restarted.service.composer_send_queue(&tab).unwrap()).unwrap();
    let after_items = after["items"].as_array().unwrap();
    assert_eq!(after_items.len(), 1);
    assert_eq!(after_items[0]["sendId"], composer.send_id);
    assert_eq!(after_items[0]["preview"], "survives restart");

    let cancelled = restarted
        .service
        .change_composer_send_queue(
            &tab,
            QueuedSendAction::Cancel {
                key: QueuedSendKey {
                    send_id: composer.send_id.clone(),
                    correlation_id: "tok-restart".into(),
                    version: 0,
                },
            },
        )
        .unwrap();
    assert!(matches!(cancelled, QueuedSendOutcome::Cancelled));
    await_owner_idle(&restarted, &tab);
    let remaining = restarted
        .service
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_ne!(remaining[0].send_id, composer.send_id);

    drop(restarted_hold);
    await_owner_idle(&restarted, &tab);
}

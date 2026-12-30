use super::super::super::engine::test_support::runtime_fixture_turn_scoped;
use super::super::tests::SOURCE;
use super::*;

fn request(session: &Session, send: &str, order: u64, link: Link) -> Arc<PendingTurn> {
    let pending = Arc::new(PendingTurn {
        context: session.context.lock().clone(),
        send_id: send.into(),
        settled: AtomicBool::new(false),
        refused: AtomicBool::new(false),
        observed: AtomicBool::new(false),
        had_predecessor: false,
        input_only: link.prompt,
        joined: true,
        link,
        started_at: now(),
        order,
        activity: tokio::sync::OnceCell::new(),
        written_input: tokio::sync::OnceCell::new(),
        turn: "turn".into(),
        witness: Arc::new(rpc::WriteWitness::default()),
        outcome: watch::channel(None).0,
        cancelled: watch::channel(false).0,
    });
    session
        .turn_requests
        .lock()
        .insert(send.into(), pending.clone());
    pending
}

#[tokio::test]
async fn input_cannot_join_once_the_turn_took_its_last_reply() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().mid_turn_reply = RuntimeMidTurnReply::Turn;
    let owner = request(&session, "owner", 1, Link::default());
    let late = request(&session, "late", 2, Link::new(true));
    let write = guard(&session, &late, None);
    assert!(write().is_ok());

    session.turn_requests.lock().remove("late");
    let reply = rpc::TurnReply {
        result: Ok(serde_json::Value::Null),
        through: 7,
        received: 1,
    };
    let (reply, last) = final_reply(&fixture.service, &session, &owner, reply)
        .await
        .unwrap();
    assert_eq!(reply.through, 7);
    assert!(last.is_none());
    assert!(matches!(write(), Err(RuntimeFailure::PrewriteRefused(_))));
}

#[tokio::test]
async fn retiring_a_joined_prompt_keeps_written_until_its_reason_and_accepts_late_evidence() {
    use crate::service::chat_send_transaction::{
        ChatSendStatus, SendLiveBinding, RPC_AWAITS_READ, RPC_KEPT_BY_AGENT,
    };

    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let send = svc
        .chat_send_ledger
        .try_start_scoped_with_normalization(
            &tab,
            "opaque retained input",
            None,
            None,
            Default::default(),
        )
        .unwrap();
    assert!(svc.chat_send_ledger.bind_rpc_send(
        &send.send_id,
        SendLiveBinding {
            session_id: Some(thread.clone()),
            binding_nonce: Some(context.binding_nonce.clone()),
        }
    ));
    svc.chat_send_ledger
        .mark_rpc_awaiting_read(&send.send_id)
        .unwrap();
    session.context.lock().claimed_sends.push(ClaimedSend {
        send_id: send.send_id.clone(),
        thread_id: thread.clone(),
        input: TurnInput {
            text: "opaque retained input".into(),
            attachments: Vec::new(),
        },
    });
    let link = Link::new(true);
    link.accepted.store(2, Ordering::Release);
    let pending = request(&session, &send.send_id, 2, link);
    pending.witness.prove_written();

    late::retire(svc, &session, &pending);
    let retired = svc.chat_send_ledger.status(&send.send_id).unwrap();
    assert_eq!(retired.state, ChatSendState::Written);
    assert_eq!(retired.pending_reason.as_deref(), Some(RPC_AWAITS_READ));
    assert!(late::window(&session, &context)
        .iter()
        .any(|entry| entry.send_id == send.send_id && entry.written));
    assert!(!fixture
        .ui
        .0
        .lock()
        .iter()
        .any(|(event, value)| { event == "chat-send-status" && value["send_id"] == send.send_id }));

    engine::record_completed_turn(&session, &thread, Some(&pending.turn));
    settle_at_turn_end(svc, &session, &process, &pending, false).await;
    release(svc, &session, &pending);
    assert!(!session.turn_requests.lock().contains_key(&send.send_id));
    let kept = svc.chat_send_ledger.status(&send.send_id).unwrap();
    assert_eq!(kept.state, ChatSendState::Unknown);
    assert!(kept
        .error
        .as_deref()
        .unwrap()
        .starts_with(RPC_KEPT_BY_AGENT));

    subscriber::publish_events(
        svc,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::SendEvidence {
            thread_id: thread,
            send_id: send.send_id.clone(),
            turn_id: pending.turn.clone(),
            item_id: None,
        }],
        now(),
    )
    .await
    .unwrap();
    let confirmed = svc.chat_send_ledger.status(&send.send_id).unwrap();
    assert_eq!(confirmed.state, ChatSendState::Sent);
    assert!(confirmed.error.is_none());
    assert!(late::window(&session, &context).is_empty());

    let statuses: Vec<ChatSendStatus> = fixture
        .ui
        .0
        .lock()
        .iter()
        .filter(|(event, _)| event == "chat-send-status")
        .map(|(_, value)| serde_json::from_value(value.clone()).unwrap())
        .filter(|status: &ChatSendStatus| status.send_id == send.send_id)
        .collect();
    assert!(statuses
        .iter()
        .any(|status| status.state == ChatSendState::Unknown));
    assert!(statuses
        .iter()
        .all(|status| status.state != ChatSendState::Unknown
            || status
                .error
                .as_deref()
                .is_some_and(|reason| reason.starts_with(RPC_KEPT_BY_AGENT))));
    assert_eq!(statuses.last().unwrap().state, ChatSendState::Sent);
}

#[tokio::test]
async fn joined_prompt_after_stop_settles_agent_may_have_read_not_kept_by_agent() {
    use crate::service::chat_send_transaction::{
        ChatSendState, SendLiveBinding, RPC_KEPT_BY_AGENT, RPC_MAY_HAVE_READ,
    };

    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    session.state.lock().mid_turn_input = true;
    session.state.lock().mid_turn_reply = RuntimeMidTurnReply::Turn;

    let started = fixture
        .service
        .chat_send_ledger
        .try_start_scoped_with_normalization(
            &tab,
            "queued before stop",
            None,
            None,
            Default::default(),
        )
        .unwrap();
    assert!(fixture.service.chat_send_ledger.bind_rpc_send(
        &started.send_id,
        SendLiveBinding {
            session_id: Some(thread.clone()),
            binding_nonce: Some(context.binding_nonce.clone()),
        },
    ));
    fixture
        .service
        .chat_send_ledger
        .mark_rpc_awaiting_read(&started.send_id)
        .unwrap();

    let link = Link::new(true);
    link.accepted.store(2, Ordering::Release);
    let pending = request(&session, &started.send_id, 2, link);
    pending.witness.prove_written();

    // Stop cancelled the turn before the agent echoed the joined prompt.
    session.prompts_cancelled.store(true, Ordering::Release);
    engine::record_completed_turn(&session, &thread, Some(&pending.turn));
    session.control_changes.send_replace(());

    settle_at_turn_end(&fixture.service, &session, &process, &pending, false).await;
    release(&fixture.service, &session, &pending);

    let status = fixture
        .service
        .chat_send_ledger
        .status(&started.send_id)
        .unwrap();
    assert_eq!(status.state, ChatSendState::Unknown);
    let error = status.error.as_deref().unwrap_or("");
    assert!(
        error.starts_with(RPC_MAY_HAVE_READ),
        "expected {RPC_MAY_HAVE_READ} after Stop, got: {error}"
    );
    assert!(
        !error.starts_with(RPC_KEPT_BY_AGENT),
        "stopped idle turn must never claim agent_kept_unread: {error}"
    );
}

fn rpc_error(code: i64, message: &str) -> RpcFailure {
    RpcFailure {
        code,
        message: message.into(),
        data: None,
    }
}

#[tokio::test]
async fn a_joined_prompt_refused_before_the_running_reply_never_ends_or_fails_the_turn() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().mid_turn_reply = RuntimeMidTurnReply::Turn;

    let owner = request(&session, "owner", 1, Link::default());
    owner.witness.prove_written();
    owner.witness.record_reply_for_test(2);

    let joined = request(&session, "joined", 2, Link::new(true));
    joined.witness.prove_written();
    joined.witness.record_reply_for_test(1);
    joined.link.reply.send_replace(Some(Ok(rpc::TurnReply {
        // Non-standard error code outside -32600/-32601/-32602, with identical `through` (no events
        // between replies): arrival order alone proves the refusal.
        result: Err(rpc_error(-32000, "opaque refusal")),
        through: 7,
        received: 1,
    })));

    let owner_reply = rpc::TurnReply {
        result: Ok(serde_json::json!({"stopReason": "end_turn"})),
        through: 7,
        received: 2,
    };
    let (final_answer, last) = final_reply(&fixture.service, &session, &owner, owner_reply)
        .await
        .unwrap();
    assert!(
        final_answer.result.is_ok(),
        "a joined prompt refused before the running prompt's reply must never fail the turn"
    );
    assert_eq!(final_answer.received, 2);
    assert!(last.is_none());
    assert!(joined.link.accepted_after().is_none());
}

#[tokio::test]
async fn an_error_from_a_prompt_that_replaced_the_running_one_still_ends_the_turn_as_an_error() {
    for code in [-32602, -32000] {
        let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().mid_turn_reply = RuntimeMidTurnReply::Turn;

        let owner = request(&session, "owner", 1, Link::default());
        owner.witness.prove_written();
        owner.witness.record_reply_for_test(1);

        let joined = request(&session, "joined", 2, Link::new(true));
        joined.witness.prove_written();
        joined.witness.record_reply_for_test(2);
        joined.link.reply.send_replace(Some(Ok(rpc::TurnReply {
            result: Err(rpc_error(code, "opaque error after replacement")),
            through: 7,
            received: 2,
        })));

        let owner_reply = rpc::TurnReply {
            result: Ok(serde_json::json!({"stopReason": "end_turn"})),
            through: 7,
            received: 1,
        };
        let (final_answer, last) = final_reply(&fixture.service, &session, &owner, owner_reply)
            .await
            .unwrap();
        assert!(
            final_answer.result.is_err(),
            "error from a prompt that replaced the running one (code {code}) must end the turn as an error"
        );
        assert_eq!(final_answer.received, 2);
        assert_eq!(last.as_deref().map(PendingTurn::send_id), Some("joined"));
    }
}

#[tokio::test]
async fn a_middle_refused_joined_prompt_is_skipped_while_earlier_and_later_replacements_hold() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().mid_turn_reply = RuntimeMidTurnReply::Turn;

    let owner = request(&session, "owner", 1, Link::default());
    owner.witness.prove_written();
    owner.witness.record_reply_for_test(1);

    let first = request(&session, "first", 2, Link::new(true));
    first.witness.prove_written();
    first.witness.record_reply_for_test(3);
    first.link.reply.send_replace(Some(Ok(rpc::TurnReply {
        result: Ok(serde_json::json!({"stopReason": "end_turn"})),
        through: 7,
        received: 3,
    })));

    let middle = request(&session, "middle", 3, Link::new(true));
    middle.witness.prove_written();
    middle.witness.record_reply_for_test(2);
    middle.link.reply.send_replace(Some(Ok(rpc::TurnReply {
        result: Err(rpc_error(-32000, "opaque middle refusal")),
        through: 7,
        received: 2,
    })));

    let last = request(&session, "last", 4, Link::new(true));
    last.witness.prove_written();
    last.witness.record_reply_for_test(4);
    last.link.reply.send_replace(Some(Ok(rpc::TurnReply {
        result: Ok(serde_json::json!({"stopReason": "end_turn"})),
        through: 7,
        received: 4,
    })));

    let owner_reply = rpc::TurnReply {
        result: Ok(serde_json::json!({"stopReason": "end_turn"})),
        through: 7,
        received: 1,
    };
    let (final_answer, winner) = final_reply(&fixture.service, &session, &owner, owner_reply)
        .await
        .unwrap();
    assert!(final_answer.result.is_ok());
    assert_eq!(final_answer.received, 4);
    assert_eq!(winner.as_deref().map(PendingTurn::send_id), Some("last"));
    assert!(middle.link.accepted_after().is_none());
}

#[tokio::test]
async fn refusal_waits_for_stream_events_through_reply_and_keeps_delivered_when_evidence_arrives() {
    use crate::service::chat_send_transaction::SendLiveBinding;
    use futures_util::FutureExt;

    let (fixture, tab, _peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    session.state.lock().mid_turn_input = true;
    session.state.lock().mid_turn_reply = RuntimeMidTurnReply::Turn;

    let started = fixture
        .service
        .chat_send_ledger
        .try_start_scoped_with_normalization(
            &tab,
            "opaque echoed before error",
            None,
            None,
            Default::default(),
        )
        .unwrap();
    assert!(fixture.service.chat_send_ledger.bind_rpc_send(
        &started.send_id,
        SendLiveBinding {
            session_id: Some(thread.clone()),
            binding_nonce: Some(context.binding_nonce.clone()),
        },
    ));
    fixture
        .service
        .chat_send_ledger
        .mark_rpc_awaiting_read(&started.send_id)
        .unwrap();
    session.context.lock().claimed_sends.push(ClaimedSend {
        send_id: started.send_id.clone(),
        thread_id: thread.clone(),
        input: TurnInput {
            text: "opaque echoed before error".into(),
            attachments: Vec::new(),
        },
    });
    let pending = request(&session, &started.send_id, 2, Link::new(true));
    pending.witness.prove_written();

    // Stream progress is still 0 while the refusal reply carries `through = 1`.
    let mut refusing = std::pin::pin!(refuse_joined(
        &fixture.service,
        &session,
        &process,
        &pending,
        1,
        "opaque refusal",
    ));
    assert!(
        refusing.as_mut().now_or_never().is_none(),
        "refuse_joined must wait until stream events through `answered.through` are applied"
    );
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&started.send_id)
            .unwrap()
            .state,
        ChatSendState::Written
    );

    // Own-session evidence arrives in event 1 and is applied before stream_progress advances to 1.
    subscriber::publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::SendEvidence {
            thread_id: thread,
            send_id: started.send_id.clone(),
            turn_id: pending.turn.clone(),
            item_id: None,
        }],
        now(),
    )
    .await
    .unwrap();
    session.stream_progress.send_replace(1);

    assert!(
        !refusing.await,
        "evidence applied through `answered.through` must keep the send delivered"
    );
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&started.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
}

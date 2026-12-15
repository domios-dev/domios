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
    };
    let (reply, last) = final_reply(&fixture.service, &session, &owner, reply)
        .await
        .unwrap();
    assert_eq!(reply.through, 7);
    assert!(last.is_none());
    assert!(matches!(write(), Err(RuntimeFailure::PrewriteRefused(_))));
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

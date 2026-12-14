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

use super::super::super::engine::test_support::runtime_fixture_turn_scoped;
use super::super::tests::{accept, completed, operation, SOURCE};
use super::*;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// Answers the prompt with a damaged reply and returns the failure rows the chat shows.
async fn damaged_reply(reported_end: bool) -> usize {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let op = operation(&session.context.lock());
    let submit = engine::run_submit(&fixture.service, &session, &process, op);
    let server = async {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let request: serde_json::Value = serde_json::from_str(&line).unwrap();
        accept(&fixture.service, &session).await;
        if reported_end {
            let (epoch, thread_id) = {
                let context = session.context.lock();
                (context.epoch, context.thread_id.clone().unwrap())
            };
            let end = AgentRuntimeEvent::TurnState {
                thread_id,
                turn_id: Some("turn".into()),
                parent_thread_id: None,
                state: RuntimeTurnState::Idle,
                detail: None,
                status_line: None,
                started_at: None,
                completed_at: Some(now()),
            };
            subscriber::publish_events(&fixture.service, &session, epoch, vec![end], now())
                .await
                .unwrap();
        }
        let reply = format!("{{\"id\":{},\"result\":{{\"cut\":\n", request["id"]);
        peer.get_mut().write_all(reply.as_bytes()).await.unwrap();
        completed(&session).await;
        peer
    };
    let (_, _peer) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(submit, server)
    })
    .await
    .unwrap();
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(process.ended.borrow().is_none(), "the agent keeps running");
    let rows = session.cache.lock().snapshot();
    rows.iter()
        .filter(|row| row.system_subtype.as_deref() == Some("turn_stop_reason"))
        .count()
}

#[tokio::test]
async fn a_damaged_final_reply_ends_the_turn_visibly_and_keeps_the_process() {
    assert_eq!(damaged_reply(false).await, 1);
}

#[tokio::test]
async fn a_damaged_reply_after_the_reported_end_adds_no_failure() {
    assert_eq!(damaged_reply(true).await, 0);
}

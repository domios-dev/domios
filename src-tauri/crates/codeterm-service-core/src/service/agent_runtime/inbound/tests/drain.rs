use super::*;
use crate::service::agent_runtime::engine::test_support::runtime_fixture_with;

#[test]
fn oversized_serialized_digest_drains_as_individual_requests_in_order() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let first = format!("first {}", "\u{1}".repeat(360_000));
    let second = format!("second {}", "\u{2}".repeat(360_000));
    let head = hold_behind_turn(svc, &tab, &first);
    let member = hold_behind_turn(svc, &tab, &second);
    let combined = AgentInput::Framed(digest_frame(&[
        (head.clone(), first.clone()),
        (member.clone(), second.clone()),
    ]));
    let combined = super::super::super::transport::runtime_input(&combined).unwrap();
    assert!(combined.text.len() < DIGEST_BUDGET_BYTES);
    assert!(serde_json::to_vec(&combined).unwrap().len() > MAX_RUNTIME_VALUE_BYTES);

    mock.end_busy();
    for (record, text) in [(&head, &first), (&member, &second)] {
        let request = mock.next();
        assert_eq!(request["params"]["sendId"], record.send_id);
        assert_eq!(request["params"]["text"].as_str(), Some(text.as_str()));
        mock.accept(&request);
    }
    mock.finish(&fixture, &tab, &session);
}

#[test]
fn non_turn_scoped_runtime_drains_ordinary_owner_sends_individually_without_stop() {
    let source = SOURCE.replace(
        "sendId:op.sendId,text:op.input.text",
        "sendId:op.sendId,text:op.input.text,activeTurnId:op.activeTurnId",
    );
    let (fixture, tab, peer, _cleanup) = runtime_fixture_with(&source);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let first = admit(svc, &tab, "opaque first");
    let second = admit(svc, &tab, "opaque second");
    let first_id = first.send_id.clone();
    let second_id = second.send_id.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        for (send_id, text, active) in [
            (first_id.as_str(), "opaque first", None),
            (second_id.as_str(), "opaque second", Some(first_id.as_str())),
        ] {
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["params"]["sendId"], send_id);
            assert_eq!(request["params"]["text"], text);
            assert_eq!(request["params"]["activeTurnId"].as_str(), active);
            let reply = json!({"id":request["id"], "result":{"outcome":"accepted"}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        peer
    });
    user_delivery::drain(svc, &tab).unwrap();
    let mut peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server).await
    })
    .expect("both ordinary submits reached the peer")
    .unwrap();
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut peer);
}

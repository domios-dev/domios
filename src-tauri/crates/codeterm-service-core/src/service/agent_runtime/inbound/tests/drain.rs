use super::*;
use crate::service::agent_runtime::engine::test_support::runtime_fixture_with;

#[test]
fn oversized_serialized_digest_drains_as_individual_requests_in_order() {
    let source = SOURCE.replace(
        "return {kind:'complete',result:{kind:'turnAccepted'",
        "if (reply.value.confirmed) events.unshift({kind:'sendEvidence',threadId:op.threadId,sendId:op.sendId,turnId:turn});\n    return {kind:'complete',result:{kind:'turnAccepted'",
    );
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    // The hook receives both the claim and operation, so a single must fit twice.
    let first = format!("first {}", "\u{1}".repeat(235_000));
    let second = format!("second {}", "\u{2}".repeat(235_000));
    let third = format!("third {}", "\u{3}".repeat(235_000));
    let head = hold_behind_turn(svc, &tab, &first);
    let member = hold_behind_turn(svc, &tab, &second);
    let last = hold_behind_turn(svc, &tab, &third);
    let combined = AgentInput::Framed(digest_frame(&[
        (head.clone(), first.clone()),
        (member.clone(), second.clone()),
        (last.clone(), third.clone()),
    ]));
    let combined = super::super::super::transport::runtime_input(&combined).unwrap();
    assert!(combined.text.len() < DIGEST_BUDGET_BYTES);
    assert!(serde_json::to_vec(&combined).unwrap().len() > MAX_RUNTIME_VALUE_BYTES);

    mock.end_busy();
    let request = mock.next();
    assert_eq!(request["params"]["sendId"], head.send_id);
    assert_eq!(request["params"]["text"].as_str(), Some(first.as_str()));
    await_owner_idle(&fixture, &tab);
    assert_eq!(
        queued(svc, &tab),
        [member.send_id.clone(), last.send_id.clone()]
    );
    {
        let maps = session.maps.lock();
        assert!(maps.needs_individual_delivery(&member.send_id));
        assert!(maps.needs_individual_delivery(&last.send_id));
    }
    mock.reply_with(&request, json!({"confirmed": true}));
    for (record, text) in [(&member, &second), (&last, &third)] {
        let request = mock.next();
        assert_eq!(request["params"]["sendId"], record.send_id);
        assert_eq!(request["params"]["text"].as_str(), Some(text.as_str()));
        mock.reply_with(&request, json!({"confirmed": true}));
    }
    mock.finish(&fixture, &tab, &session);
    for record in [&head, &member, &last] {
        assert_eq!(state(svc, record), ChatSendState::Sent);
    }
}

#[test]
fn raw_digest_reply_evidence_confirms_the_projected_head_and_members() {
    let source = SOURCE.replace(
        "const events = reply.value.outcome ? [] :",
        r#"if (reply.value.digestEcho) {
      const itemId = "provider-row";
      const threadId = op.threadId;
      return {kind:'complete',result:{kind:'turnAccepted',threadId,sendId:op.sendId,turnId:turn},events:[
        {kind:'sendEvidence',threadId,sendId:op.sendId,turnId:turn,itemId},
        {kind:'chatItem',threadId,item:{id:itemId,type:'user',content:reply.value.digestEcho}},
        {kind:'turnState',threadId,turnId:turn,state:'idle'}
      ]};
    }
    const events = reply.value.outcome ? [] :"#,
    );
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(&source);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let head = hold_behind_turn(svc, &tab, "opaque first");
    let member = hold_behind_turn(svc, &tab, "opaque second");

    mock.end_busy();
    let request = mock.next();
    assert_eq!(request["params"]["sendId"], head.send_id);
    let wire = request["params"]["text"].as_str().unwrap();
    assert!(wire.contains("opaque first") && wire.contains("opaque second"));
    mock.reply_with(&request, json!({"digestEcho": wire}));
    mock.finish(&fixture, &tab, &session);

    assert_delivered_row(svc, &session, &head, "opaque first");
    assert_delivered_row(svc, &session, &member, "opaque second");
    let cache = session.cache.lock();
    assert!(cache.get("provider-row").is_none());
    assert_eq!(
        cache
            .get(&head.send_id)
            .unwrap()
            .runtime_source_item_id
            .as_deref(),
        Some("provider-row")
    );
}

#[test]
fn non_turn_scoped_runtime_drains_ordinary_owner_sends_individually_without_stop() {
    let source = SOURCE
        .replace(
            "sendId:op.sendId,text:op.input.text",
            "sendId:op.sendId,text:op.input.text,activeTurnId:op.activeTurnId",
        )
        .replace(
            "target:{threadId:op.threadId,turnId:turn}",
            "target:{threadId:op.threadId,turnId:op.activeTurnId}",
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

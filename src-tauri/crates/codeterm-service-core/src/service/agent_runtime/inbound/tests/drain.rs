use super::*;
use crate::service::agent_runtime::{engine::test_support::runtime_fixture, transport};

fn held_report(svc: &ServiceContext, tab: &str, token: &str, text: &str) -> UserSendRecord {
    let record = admit_with_token(svc, tab, text, Some(token));
    assert_eq!(
        svc.pending_delivery_payloads
            .user_sends
            .hold_queued_envelopes_on_stop(tab)
            .unwrap(),
        [record.send_id.clone()]
    );
    record
}

#[test]
fn a_command_after_stop_goes_alone_and_held_reports_follow_once_after_its_turn() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let first = held_report(
        svc,
        &tab,
        "runtime-envelope:first",
        "<domios from=\"tab\">opaque first report</domios>",
    );
    let second = held_report(
        svc,
        &tab,
        "runtime-envelope:second",
        "<domios from=\"tab\">opaque second report</domios>",
    );
    let command = admit(svc, &tab, "/compact");
    mock.end_busy();
    let request = mock.next();
    assert_eq!(request["params"]["sendId"], command.send_id);
    assert_eq!(request["params"]["text"], "/compact");
    await_owner_idle(&fixture, &tab);
    assert_eq!(
        queued(svc, &tab),
        [first.send_id.clone(), second.send_id.clone()]
    );
    for record in [&first, &second] {
        assert_eq!(state(svc, record), ChatSendState::Pending);
    }
    mock.accept(&request);
    let reports = mock.next();
    let wire = reports["params"]["text"].as_str().unwrap();
    assert!(wire.find("opaque first report").unwrap() < wire.find("opaque second report").unwrap());
    assert!(!wire.contains("/compact"));
    mock.accept(&reports);
    mock.finish(&fixture, &tab, &session);
}

#[test]
fn a_resume_digest_stops_at_a_whole_report_and_keeps_the_rest_in_order() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let first_text = format!(
        "<domios from=\"tab\">opaque first {}</domios>",
        "x".repeat(300)
    );
    let second_text = format!(
        "<domios from=\"tab\">opaque second {}</domios>",
        "y".repeat(300)
    );
    let first = held_report(svc, &tab, "runtime-envelope:first", &first_text);
    let second = held_report(svc, &tab, "runtime-envelope:second", &second_text);
    let owner = admit(svc, &tab, "opaque owner");
    let prefix = [
        (first.clone(), first_text.clone()),
        (owner.clone(), "opaque owner".into()),
    ];
    let input = transport::runtime_input(&AgentInput::Framed(digest_frame(&prefix))).unwrap();
    let limit = serde_json::to_vec(&input).unwrap().len();
    let rest = user_delivery::restore_input(&second, &second_text).unwrap();
    assert!(
        serde_json::to_vec(&transport::runtime_input(&rest).unwrap())
            .unwrap()
            .len()
            <= limit
    );
    svc.ext_or_init(|| transport::TestSerializedInputLimit(limit));

    mock.end_busy();
    let request = mock.next();
    assert_eq!(request["params"]["sendId"], owner.send_id);
    let wire = request["params"]["text"].as_str().unwrap();
    assert!(wire.find(&first_text).unwrap() < wire.find("opaque owner").unwrap());
    assert!(!wire.contains("opaque second"));
    await_owner_idle(&fixture, &tab);
    assert_eq!(queued(svc, &tab), [second.send_id.clone()]);
    assert_eq!(state(svc, &second), ChatSendState::Pending);
    mock.accept(&request);
    let report = mock.next();
    assert_eq!(report["params"]["sendId"], second.send_id);
    assert_eq!(report["params"]["text"], second_text);
    mock.accept(&report);
    mock.finish(&fixture, &tab, &session);
}

#[test]
fn oversized_serialized_digest_drains_as_individual_requests_in_order() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let first = format!("first {}", "\u{1}".repeat(64));
    let second = format!("second {}", "\u{2}".repeat(64));
    let third = format!("third {}", "\u{3}".repeat(64));
    let head = hold_behind_turn(svc, &tab, &first);
    let member = hold_behind_turn(svc, &tab, &second);
    let last = hold_behind_turn(svc, &tab, &third);
    let entries = [
        (head.clone(), first.clone()),
        (member.clone(), second.clone()),
        (last.clone(), third.clone()),
    ];
    let input =
        |entries| transport::runtime_input(&AgentInput::Framed(digest_frame(entries))).unwrap();
    let limit = serde_json::to_vec(&input(&entries[1..])).unwrap().len();
    let combined = input(entries.as_slice());
    assert!(combined.text.len() < limit);
    assert!(serde_json::to_vec(&combined).unwrap().len() > limit);
    svc.ext_or_init(|| transport::TestSerializedInputLimit(limit));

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
    mock.accept(&request);
    for (record, text) in [(&member, &second), (&last, &third)] {
        let request = mock.next();
        assert_eq!(request["params"]["sendId"], record.send_id);
        assert_eq!(request["params"]["text"].as_str(), Some(text.as_str()));
        mock.accept(&request);
    }
    mock.finish(&fixture, &tab, &session);
}

#[test]
fn raw_digest_live_evidence_confirms_the_projected_head_and_members() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_turn_scoped(SOURCE);
    let svc = &fixture.service;
    let (session, mut mock) = MockTurn::start(&fixture, &tab, peer);
    let head = hold_behind_turn(svc, &tab, "opaque first");
    let member = hold_behind_turn(svc, &tab, "opaque second");

    mock.end_busy();
    let request = mock.next();
    assert_eq!(request["params"]["sendId"], head.send_id);
    let wire = request["params"]["text"].as_str().unwrap();
    assert!(wire.contains("opaque first") && wire.contains("opaque second"));
    // Wait for the writer receipt and digest member handoff before injecting direct evidence.
    await_owner_idle(&fixture, &tab);
    let context = session.context.lock().clone();
    let thread_id = context.thread_id.clone().unwrap();
    let item_id = "provider-row";
    crate::async_runtime::block_on(subscriber::publish_live_events(
        svc,
        &session,
        context.epoch,
        vec![
            AgentRuntimeEvent::SendEvidence {
                thread_id: thread_id.clone(),
                send_id: head.send_id.clone(),
                turn_id: head.send_id.clone(),
                item_id: Some(item_id.into()),
            },
            AgentRuntimeEvent::ChatItem {
                thread_id,
                item: ChatMsg {
                    id: item_id.into(),
                    kind: "user".into(),
                    content: wire.into(),
                    ..Default::default()
                },
            },
        ],
        now(),
    ))
    .unwrap();
    mock.accept(&request);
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
    let (fixture, tab, peer, _cleanup) = runtime_fixture();
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let first = admit(svc, &tab, "opaque first");
    let second = admit(svc, &tab, "opaque second");
    let first_id = first.send_id.clone();
    let second_id = second.send_id.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let turn = first_id.as_str();
        for (send_id, text, active) in [
            (first_id.as_str(), "opaque first", None),
            (second_id.as_str(), "opaque second", Some(first_id.as_str())),
        ] {
            let mut line = String::new();
            assert!(
                peer.read_line(&mut line).await.unwrap() > 0,
                "peer closed before {send_id} reached the writer"
            );
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["params"]["sendId"], send_id);
            assert_eq!(request["method"], "fixture/submit");
            assert_eq!(request["params"]["input"]["text"], text);
            assert_eq!(request["params"]["activeTurnId"].as_str(), active);
            let reply = json!({"id":request["id"], "result":{"turnId":turn}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        }
        peer
    });
    svc.wake_user_owner_on_state_change(&tab);
    let mut peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server).await
    })
    .expect("both ordinary submits reached the peer")
    .unwrap();
    await_owner_idle(&fixture, &tab);
    assert!(queued(svc, &tab).is_empty());
    assert_nothing_written(&mut peer);
}

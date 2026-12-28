use super::*;

#[test]
fn held_reports_precede_the_owner_in_one_write_without_waiting_for_a_report_answer() {
    let (fixture, tab, peer, _cleanup) = engine::test_support::runtime_fixture();
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let first = admit_held_envelope(
        svc,
        &tab,
        "first",
        "<domios from=\"tab\" label=\"Worker\">opaque first</domios>",
    );
    let second = admit_held_envelope(
        svc,
        &tab,
        "second",
        "<domios from=\"tab\" label=\"Worker\">opaque second</domios>",
    );
    let owner = admit_plain(svc, &tab, "opaque owner");
    let owner_id = owner.send_id.clone();
    let server = crate::async_runtime::spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        let operation: RuntimeOperation =
            serde_json::from_value(request["params"].clone()).unwrap();
        let RuntimeOperation::SubmitTurn { send_id, input, .. } = operation else {
            panic!("expected submitTurn")
        };
        assert_eq!(send_id, owner_id);
        let a = input.text.find("opaque first").unwrap();
        let b = input.text.find("opaque second").unwrap();
        let c = input.text.find("opaque owner").unwrap();
        assert!(a < b && b < c);
        let reply = json!({"id":request["id"],"result":{"turnId":"resumed-turn"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        peer
    });
    drain(svc, &tab).unwrap();
    let mut peer = crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap()
    });
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
    assert!(svc
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    for record in [&first, &second, &owner] {
        assert_eq!(
            svc.chat_send_ledger.status(&record.send_id).unwrap().state,
            ChatSendState::Written
        );
    }
    assert!(matches!(
        Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
        Poll::Pending
    ));
}

use super::*;

fn prompt() -> RpcCall {
    RpcCall {
        method: "fixture/prompt".into(),
        params: json!({}),
        target: None,
    }
}

fn start(
    client: &Client,
    witness: &Arc<WriteWitness>,
) -> tokio::task::JoinHandle<Result<TurnReply, RuntimeFailure>> {
    let (client, witness) = (client.clone(), witness.clone());
    tokio::spawn(async move { client.request_turn(&prompt(), None, witness).await })
}

async fn handed_off(
    client: &Client,
    messages: &mut mpsc::Receiver<Write>,
    witness: &WriteWitness,
) -> (Write, Value) {
    let write = messages.recv().await.unwrap();
    write.begin(client).unwrap();
    write.hand_off();
    assert!(witness.handed_off());
    assert!(!witness.written(), "a handoff alone proves no admission");
    let frame = serde_json::from_str(&write.text).unwrap();
    (write, frame)
}

#[tokio::test]
async fn own_echo_admits_a_handed_off_prompt_and_its_late_transport_failure_is_a_no_op() {
    let (client, mut messages) = Client::channel(None, 16, 16);
    let witness = Arc::new(WriteWitness::default());
    let request = start(&client, &witness);
    let (write, frame) = handed_off(&client, &mut messages, &witness).await;
    witness.own_echo();
    assert!(witness.written());
    assert_eq!(
        lost_after_handoff(&client, &frame, write, failure("opaque late failure")),
        Ok(())
    );
    assert!(witness.written(), "a late failure cannot unwrite an echo");
    assert!(client.ended().borrow().is_none(), "the runtime stays open");
    let reply = request.await.unwrap().unwrap();
    assert!(matches!(reply.result, Err(error) if error.code == REPLY_LOST_AFTER_EVIDENCE));
    assert!(client.warm());
    assert!(client.0.state.lock().pending.is_empty());
}

#[tokio::test]
async fn http_receipt_admits_first_and_a_later_echo_changes_nothing() {
    let (client, mut messages) = Client::channel(None, 16, 16);
    let witness = Arc::new(WriteWitness::default());
    let request = start(&client, &witness);
    let (write, frame) = handed_off(&client, &mut messages, &witness).await;
    write.finish(Ok(()));
    let id: RpcId = serde_json::from_value(frame["id"].clone()).unwrap();
    client.ingest(WireFrame::Response {
        id,
        result: Ok(Value::Null),
    });
    witness.own_echo();
    assert!(witness.written());
    assert!(request.await.unwrap().unwrap().result.is_ok());
}

#[tokio::test(start_paused = true)]
async fn a_cold_prompt_without_response_or_echo_fails_only_at_its_bound_and_never_claims_writing() {
    let (client, mut messages) = Client::channel(None, 16, 16);
    let witness = Arc::new(WriteWitness::default());
    let started = tokio::time::Instant::now();
    let request = start(&client, &witness);
    let (write, frame) = handed_off(&client, &mut messages, &witness).await;
    assert_eq!(request.await.unwrap().err(), Some(RuntimeFailure::Deadline));
    assert!(started.elapsed() >= admission::admission_bound(false));
    assert!(!witness.written());
    assert_eq!(
        witness.after_sequence(),
        Some(0),
        "the request left the host"
    );
    assert!(client.0.state.lock().pending.is_empty());
    assert!(!client.warm());
    let late = failure("opaque late failure");
    assert_eq!(
        lost_after_handoff(&client, &frame, write, late.clone()),
        Err(late),
        "an unadmitted request keeps the honest transport failure"
    );
}

#[tokio::test(start_paused = true)]
async fn a_warm_launch_keeps_the_short_bound() {
    let (client, mut messages) = Client::channel(None, 16, 16);
    client.0.admitted_turn.store(true, Ordering::Release);
    let witness = Arc::new(WriteWitness::default());
    let started = tokio::time::Instant::now();
    let request = start(&client, &witness);
    let _held = handed_off(&client, &mut messages, &witness).await;
    assert_eq!(request.await.unwrap().err(), Some(RuntimeFailure::Deadline));
    let elapsed = started.elapsed();
    assert!(elapsed >= admission::admission_bound(true));
    assert!(elapsed < admission::admission_bound(false));
}

#[tokio::test]
async fn a_writer_that_drops_the_request_unsent_fails_it_at_once() {
    let (client, mut messages) = Client::channel(None, 16, 16);
    let witness = Arc::new(WriteWitness::default());
    let request = start(&client, &witness);
    drop(messages.recv().await.unwrap());
    assert_eq!(request.await.unwrap().err(), Some(RuntimeFailure::PipeEof));
    assert!(!witness.written());
    assert_eq!(witness.after_sequence(), None, "nothing left the host");
}

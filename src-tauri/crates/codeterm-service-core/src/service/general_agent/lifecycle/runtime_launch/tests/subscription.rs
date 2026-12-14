use crate::multiplexer::types::{PendingDeliveryChannel, TabBacking};

#[tokio::test]
async fn subscription_general_submits_its_bootstrap_once_for_the_owner() {
    use crate::service::agent_runtime::engine;
    use serde_json::{json, Value};
    use std::pin::Pin;
    use std::sync::atomic::Ordering;
    use std::task::{Context, Poll, Waker};
    use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader, ReadBuf};

    const INSTRUCTIONS: &str = "opaque instructions";
    const BOOTSTRAP: &str = "opaque bootstrap";
    let source = engine::sync_fixture::RUNTIME_FIXTURE_SOURCE
        .replace("initialize:'fixture/initialize'", "initialize:'fixture/initialize',openThread:'fixture/open'")
        .replace(
            "if (op.kind === 'resumeThread')",
            "if (op.kind === 'openThread') return {kind:'complete',result:{kind:'threadLoaded',threadId:reply.value.threadId,settings:op.settings}}; if (op.kind === 'resumeThread')",
        );
    let (fixture, tab, peer, _cleanup) =
        engine::sync_fixture::sdk_subscription_general_fixture(&source);
    fixture.install_seeded_storage_desk();
    let session = engine::for_tab(&tab).unwrap();
    let _permit = session.gate.acquire().await.unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.protected = true;
        target.agent_session_id = None;
        target.reported_session_binding_nonce = None;
        match &mut target.backing {
            TabBacking::ChatBackend { session_id, .. } => session_id.clear(),
            _ => panic!("expected runtime backing"),
        }
    }
    {
        let mut state = session.state.lock();
        state.phase = crate::service::agent_runtime::model::RuntimePhase::Loading;
        state.thread_id = None;
    }
    session.context.lock().thread_id = None;
    session.thread_loaded.store(false, Ordering::Release);

    let bootstrap_id = uuid::Uuid::new_v4().to_string();
    fixture
        .service
        .create_pending_delivery_with_send_id(
            &tab,
            PendingDeliveryChannel::InteractiveInput,
            BOOTSTRAP,
            Some(&bootstrap_id),
        )
        .unwrap();
    let mut peer = BufReader::new(peer);
    let config = json!({ "systemPrompt": INSTRUCTIONS });
    let (result, ()) = tokio::join!(
        engine::ensure_locked(
            &fixture.service,
            &tab,
            &session.provider,
            &config,
            &session,
            None,
            false,
        ),
        async {
            // History backfill runs beside the first turn, so only the set of calls is fixed.
            let mut methods = Vec::new();
            for _ in 0..4 {
                let request = read_request(&mut peer).await;
                let method = request["method"].as_str().unwrap().to_owned();
                let result = match method.as_str() {
                    "fixture/open" => {
                        assert_eq!(request["params"]["instructions"], INSTRUCTIONS);
                        json!({"threadId":"fresh-thread"})
                    }
                    "fixture/submit" => {
                        assert_eq!(request["params"]["threadId"], "fresh-thread");
                        assert_eq!(request["params"]["input"]["text"], BOOTSTRAP);
                        assert_eq!(request["params"]["sendId"], bootstrap_id);
                        assert_eq!(request["params"]["hostTurnOrigin"], "owner");
                        json!({"turnId":"bootstrap-turn"})
                    }
                    _ => json!({}),
                };
                reply(&mut peer, &request, result).await;
                methods.push(method);
            }
            methods.sort();
            assert_eq!(
                methods,
                [
                    "fixture/history",
                    "fixture/initialize",
                    "fixture/open",
                    "fixture/submit"
                ]
            );
        },
    );
    result.unwrap();
    assert!(session.thread_loaded.load(Ordering::Acquire));
    engine::validate_binding(&fixture.service, &session).unwrap();
    assert_eq!(
        session.context.lock().thread_id.as_deref(),
        Some("fresh-thread")
    );
    assert_no_request(&mut peer);

    engine::ensure_locked(
        &fixture.service,
        &tab,
        &session.provider,
        &config,
        &session,
        None,
        true,
    )
    .await
    .unwrap();
    assert_no_request(&mut peer);

    async fn read_request(peer: &mut BufReader<tokio::io::DuplexStream>) -> Value {
        let mut line = String::new();
        let bytes =
            tokio::time::timeout(std::time::Duration::from_secs(2), peer.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
        assert_ne!(bytes, 0);
        serde_json::from_str(&line).unwrap()
    }

    async fn reply(peer: &mut BufReader<tokio::io::DuplexStream>, request: &Value, result: Value) {
        let response = json!({"id":request["id"],"result":result});
        peer.get_mut()
            .write_all(format!("{response}\n").as_bytes())
            .await
            .unwrap();
    }

    fn assert_no_request(peer: &mut BufReader<tokio::io::DuplexStream>) {
        let mut bytes = [0; 1];
        assert!(matches!(
            Pin::new(peer).poll_read(
                &mut Context::from_waker(Waker::noop()),
                &mut ReadBuf::new(&mut bytes)
            ),
            Poll::Pending
        ));
    }
}

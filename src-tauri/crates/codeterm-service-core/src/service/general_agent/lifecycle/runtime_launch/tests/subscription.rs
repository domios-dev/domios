use super::prepare_startup_bootstrap;

#[test]
fn general_runtime_keeps_bootstrap_for_other_billing_authorities() {
    use crate::service::agent_runtime::engine::sync_fixture::{
        runtime_fixture, sdk_subscription_general_fixture, RUNTIME_FIXTURE_SOURCE,
    };
    use crate::service::agent_runtime::{engine, login};
    use crate::service::provider_accounts::{confirm_billing_selection, BillingConfirmationRequest};

    for billing in [None, Some("api"), Some("sso"), Some("subscription")] {
        let (fixture, tab, _peer, _cleanup) = match billing {
            None => runtime_fixture(),
            Some(_) => sdk_subscription_general_fixture(RUNTIME_FIXTURE_SOURCE),
        };
        let session = engine::for_tab(&tab).unwrap();
        if let Some(billing) = billing {
            let installation = login::local_installation_id(&fixture.service);
            confirm_billing_selection(
                &fixture.service,
                BillingConfirmationRequest {
                    installation_id: installation.as_deref(),
                    provider: &session.provider,
                    account: codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT,
                    profile: None,
                    selected_method: billing,
                    observed_mode: billing,
                    expected_generation: 0,
                },
            )
            .unwrap();
        }

        let mut composed = false;
        prepare_startup_bootstrap(
            &fixture.service,
            &tab,
            &session.provider,
            None,
            None,
            || {
                composed = true;
                None
            },
        )
        .unwrap();
        assert_eq!(composed, billing != Some("subscription"));
    }
}

#[tokio::test]
async fn subscription_general_loads_without_bootstrap_and_accepts_one_owner_turn() {
    use crate::multiplexer::types::TabBacking;
    use crate::service::agent_runtime::{engine, transport};
    use crate::service::messenger::{AgentInput, HumanInput};
    use serde_json::{json, Value};
    use std::pin::Pin;
    use std::sync::atomic::Ordering;
    use std::task::{Context, Poll, Waker};
    use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader, ReadBuf};

    const INSTRUCTIONS: &str = "opaque instructions";
    const OWNER_INPUT: &str = "opaque owner input";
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

    assert!(!prepare_startup_bootstrap(
        &fixture.service,
        &tab,
        &session.provider,
        None,
        None,
        || panic!("subscription startup must not compose an automatic prompt"),
    )
    .unwrap());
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
            for (method, result) in [
                ("fixture/initialize", json!({})),
                ("fixture/open", json!({"threadId":"fresh-thread"})),
                ("fixture/history", json!({})),
            ] {
                let request = read_request(&mut peer).await;
                assert_eq!(request["method"], method);
                if method == "fixture/open" {
                    assert_eq!(request["params"]["instructions"], INSTRUCTIONS);
                }
                reply(&mut peer, &request, result).await;
            }
        },
    );
    result.unwrap();
    assert!(session.thread_loaded.load(Ordering::Acquire));
    assert_eq!(session.state.lock().snapshot().state, "loaded");
    assert!(session.context.lock().active_turn_id.is_none());
    engine::validate_binding(&fixture.service, &session).unwrap();
    assert_eq!(
        session.context.lock().thread_id.as_deref(),
        Some("fresh-thread")
    );
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .pending_delivery
        .is_none());
    assert!(!fixture.service.chat_send_ledger.has_records_for_tab(&tab));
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

    let process = session.process.lock().clone().unwrap();
    let send = fixture
        .service
        .chat_send_ledger
        .try_start(&tab, OWNER_INPUT, None)
        .unwrap();
    let (result, ()) = tokio::join!(
        transport::submit_loaded(
            &fixture.service,
            &session,
            &process,
            &send.send_id,
            AgentInput::Human(HumanInput::local_owner_composer(OWNER_INPUT)),
        ),
        async {
            let request = read_request(&mut peer).await;
            assert_eq!(request["method"], "fixture/submit");
            assert_eq!(request["params"]["threadId"], "fresh-thread");
            assert_eq!(request["params"]["input"]["text"], OWNER_INPUT);
            assert_eq!(request["params"]["sendId"], send.send_id);
            assert_eq!(request["params"]["hostTurnOrigin"], "direct_local_owner");
            reply(&mut peer, &request, json!({"turnId":"owner-turn"})).await;
        },
    );
    result.unwrap();
    assert_no_request(&mut peer);

    async fn read_request(peer: &mut BufReader<tokio::io::DuplexStream>) -> Value {
        let mut line = String::new();
        let bytes = tokio::time::timeout(std::time::Duration::from_secs(2), peer.read_line(&mut line))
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

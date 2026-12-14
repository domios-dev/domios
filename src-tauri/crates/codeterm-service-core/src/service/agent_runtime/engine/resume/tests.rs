use super::super::tests::sync_send::runtime_fixture_with;
use super::*;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const PROVIDER: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:op.kind === 'resumeThread' ? 'fixture/resume' : 'fixture/open',params:{}}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'resumeThread') return {kind:'refused',reason:{code:'thread_not_found',message:'opaque-vendor-diagnostic'},beforeAcceptance:true};
    return {kind:'complete',result:{kind:'threadLoaded',threadId:'replacement-thread',settings:op.settings}};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

#[test]
fn exact_return_never_replaces_a_missing_even_unused_thread() {
    let (fixture, tab, peer, _cleanup) = runtime_fixture_with(PROVIDER);
    let session = for_tab(&tab).unwrap();
    crate::async_runtime::block_on(async {
        bind(&fixture.service, &session, "own-thread", true).unwrap();
        let server = tokio::spawn(async move {
            let (reader, mut writer) = tokio::io::split(peer);
            let mut lines = BufReader::new(reader).lines();
            let request: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(request["method"], "fixture/resume");
            let reply = json!({"jsonrpc":"2.0","id":request["id"],"result":{}});
            writer
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            lines
        });
        let process = session.process.lock().clone().unwrap();
        let result = load(
            &fixture.service,
            &session.provider,
            &session,
            &process,
            RuntimeOperation::ResumeThread {
                thread_id: "own-thread".into(),
                instructions: String::new(),
                settings: RuntimeSettings::default(),
            },
            true,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(
            session.context.lock().thread_id.as_deref(),
            Some("own-thread")
        );
        let _reader = server.await.unwrap();
    });
}

#[test]
fn refused_session_load_retains_binding_and_never_opens_even_an_unused_thread() {
    for unused_thread in [false, true] {
        let source = PROVIDER.replace("thread_not_found", "session_load_refused");
        let (fixture, tab, peer, _cleanup) = runtime_fixture_with(&source);
        let session = for_tab(&tab).unwrap();
        crate::async_runtime::block_on(async {
            if unused_thread {
                bind(&fixture.service, &session, "own-thread", true).unwrap();
            }
            let server = tokio::spawn(async move {
                let (reader, mut writer) = tokio::io::split(peer);
                let mut lines = BufReader::new(reader).lines();
                let request: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                assert_eq!(request["method"], "fixture/resume");
                let reply = json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32603,"message":"opaque refusal","data":{"details":"opaque detail"}}});
                writer
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            });
            let process = session.process.lock().clone().unwrap();
            let result = load(
                &fixture.service,
                &session.provider,
                &session,
                &process,
                RuntimeOperation::ResumeThread {
                    thread_id: "own-thread".into(),
                    instructions: String::new(),
                    settings: RuntimeSettings::default(),
                },
                false,
            )
            .await;
            server.await.unwrap();
            let expected = RuntimeFailure::SessionLoadRefused(
                "JSON-RPC -32603: opaque refusal; opaque detail".into(),
            );
            assert_eq!(result, Err(expected.clone()));
            assert_eq!(
                session.context.lock().thread_id.as_deref(),
                Some("own-thread")
            );
            assert_eq!(
                fixture
                    .service
                    .mux
                    .read()
                    .get_tab(&tab)
                    .unwrap()
                    .agent_session_id
                    .as_deref(),
                Some("own-thread")
            );
            let epoch = session.state.lock().epoch;
            session.state.lock().degrade(epoch, &expected);
            assert_eq!(
                session.state.lock().snapshot().failure_code,
                Some(RuntimeFailureCode::SessionLoadRefused)
            );
        });
    }
}

#[test]
fn missing_rollout_replaces_only_a_proven_unused_thread_without_sending_input() {
    for evidence in [
        "unused",
        "released-brief",
        "previous-provider-input",
        "own-input",
        "used",
        "unknown",
        "foreign",
        "pending-input",
        "archived",
    ] {
        let never_used = matches!(
            evidence,
            "unused" | "released-brief" | "previous-provider-input"
        );
        let (fixture, tab, peer, _cleanup) = runtime_fixture_with(PROVIDER);
        let session = for_tab(&tab).unwrap();
        crate::async_runtime::block_on(async {
            let svc = &fixture.service;
            let mut startup_env = None;
            if never_used {
                bind(svc, &session, "own-thread", true).unwrap();
                if evidence == "released-brief" {
                    svc.mux.write().get_tab_mut(&tab).unwrap().pending_delivery =
                        Some(crate::multiplexer::types::PendingDeliveryRecord::new(
                            "digest".into(),
                            crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
                        ));
                }
                if evidence == "previous-provider-input" {
                    record_delivered_input(svc, &tab, "previous-thread");
                }
                let context = session.context.lock().clone();
                let old = svc
                    .mint_tab_credential(&tab, &context.binding_nonce)
                    .unwrap();
                prepare_startup_credential(svc, &context);
                let env = crate::service::agent_runtime::environment::compose(
                    svc,
                    &tab,
                    &session.provider,
                    &context.binding_nonce,
                )
                .unwrap();
                assert!(svc.authenticate_local_credential(&old).is_err());
                assert_neighbor_launch_credential(svc, &env);
                startup_env = Some(env);
            } else if evidence == "used" {
                fixture
                    .service
                    .mux
                    .write()
                    .get_tab_mut(&tab)
                    .unwrap()
                    .agent_runtime_config = Some(json!({"usedThreadId":"own-thread"}));
            } else if evidence == "foreign" {
                fixture
                    .service
                    .mux
                    .write()
                    .get_tab_mut(&tab)
                    .unwrap()
                    .agent_runtime_config = Some(json!({"unusedThreadId":"foreign-thread"}));
            } else if matches!(evidence, "pending-input" | "own-input" | "archived") {
                bind(svc, &session, "own-thread", true).unwrap();
                if evidence == "pending-input" {
                    svc.chat_send_ledger
                        .try_start(&tab, "opaque input", None)
                        .unwrap();
                } else if evidence == "own-input" {
                    record_delivered_input(svc, &tab, "own-thread");
                } else {
                    svc.mux
                        .write()
                        .get_tab_mut(&tab)
                        .unwrap()
                        .archive_context_epoch(&session.provider, "own-thread");
                }
            }
            let server = tokio::spawn(async move {
                let (reader, mut writer) = tokio::io::split(peer);
                let mut lines = BufReader::new(reader).lines();
                for expected in if never_used {
                    vec!["fixture/resume", "fixture/open"]
                } else {
                    vec!["fixture/resume"]
                } {
                    let request: Value =
                        serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                    assert_eq!(request["method"], expected);
                    let reply = json!({"jsonrpc":"2.0","id":request["id"],"result":{}});
                    writer
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
            });
            let process = session.process.lock().clone().unwrap();
            let result = load(
                &fixture.service,
                &session.provider,
                &session,
                &process,
                RuntimeOperation::ResumeThread {
                    thread_id: "own-thread".into(),
                    instructions: "opaque-instructions".into(),
                    settings: RuntimeSettings::default(),
                },
                false,
            )
            .await;
            server.await.unwrap();
            if never_used {
                assert!(
                    matches!(result, Ok(RuntimeResult::ThreadLoaded { thread_id, .. }) if thread_id == "replacement-thread")
                );
                assert_eq!(session.context.lock().thread_id, None);
                assert_eq!(
                    fixture
                        .service
                        .mux
                        .read()
                        .get_tab(&tab)
                        .unwrap()
                        .agent_session_id,
                    None
                );
                session.context.lock().thread_id = Some("replacement-thread".into());
                bind(&fixture.service, &session, "replacement-thread", true).unwrap();
                let epoch = session.context.lock().epoch;
                assert!(session.state.lock().load(epoch, "replacement-thread"));
                validate_binding(&fixture.service, &session).unwrap();
                assert_eq!(
                    fixture
                        .service
                        .mux
                        .read()
                        .get_tab(&tab)
                        .unwrap()
                        .agent_session_id
                        .as_deref(),
                    Some("replacement-thread")
                );
                let env = startup_env.unwrap();
                assert_neighbor_launch_credential(svc, &env);
                let nonce = svc.rotate_session_binding_nonce(&tab);
                assert!(svc
                    .authenticate_local_credential(&env["CODETERM_API_TOKEN"])
                    .is_err());
                let relaunched = crate::service::agent_runtime::environment::compose(
                    svc,
                    &tab,
                    &session.provider,
                    &nonce,
                )
                .unwrap();
                assert_neighbor_launch_credential(svc, &relaunched);
            } else {
                assert_eq!(result, Err(RuntimeFailure::ConversationMissing));
                assert_eq!(
                    session.context.lock().thread_id.as_deref(),
                    Some("own-thread")
                );
            }
        });
    }
}

fn record_delivered_input(svc: &ServiceContext, tab: &str, thread: &str) {
    let ledger = &svc.chat_send_ledger;
    let send = ledger.try_start(tab, "opaque input", None).unwrap();
    assert!(ledger.bind_rpc_send(
        &send.send_id,
        crate::service::chat_send_transaction::SendLiveBinding {
            session_id: Some(thread.into()),
            binding_nonce: Some("opaque-nonce".into()),
        },
    ));
    ledger.mark_rpc_accepted(&send.send_id).unwrap();
}

fn assert_neighbor_launch_credential(
    svc: &ServiceContext,
    env: &std::collections::HashMap<String, String>,
) {
    let credential = &env["CODETERM_API_TOKEN"];
    let caller = svc.identify_tab_credential(credential).unwrap();
    assert_eq!(caller.tab_id, env["CODETERM_TAB_ID"]);
    assert_eq!(caller.binding_nonce, env["CODETERM_SESSION_BINDING_NONCE"]);
    let mut params = Some(json!({
        "method": "POST",
        "path": "/api/account/neighbors/runtime",
        "caller_tab_id": caller.tab_id,
        "session_binding_nonce": caller.binding_nonce,
    }));
    svc.bind_local_rpc(credential, "api.request", &mut params)
        .unwrap();
}

#[test]
fn first_turn_durably_removes_unused_evidence_before_any_provider_write() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture_with(PROVIDER);
    let session = for_tab(&tab).unwrap();
    bind(&fixture.service, &session, "own-thread", true).unwrap();
    let storage = fixture.install_seeded_storage_desk();
    let adapter = crate::session::store::StorageDeskAdapter::from_storage(storage);
    crate::async_runtime::block_on(before_turn(&fixture.service, &session)).unwrap();
    let persisted = crate::multiplexer::state::MultiplexerState::from_session_snapshot(
        &adapter.snapshot().unwrap(),
    );
    assert!(!unused(
        persisted
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_config
            .as_ref()
            .unwrap(),
        "own-thread"
    ));
    let mux = fixture.service.mux.read();
    let config = mux
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_config
        .as_ref()
        .unwrap();
    assert!(!unused(config, "own-thread"));
    assert!(config.get("usedThreadId").is_none());
}

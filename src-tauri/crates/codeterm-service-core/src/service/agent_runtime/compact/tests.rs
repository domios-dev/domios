use super::*;
use crate::service::agent_runtime::engine::sync_fixture;
use futures_util::FutureExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const CONTROL: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse() { return {kind:'complete',result:{kind:'done'},events:[]}; },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

fn request(tab: &str) -> Request {
    let session = engine::for_tab(tab).unwrap();
    let context = session.context.lock();
    Request {
        action: Action::Compact,
        thread_id: context.thread_id.clone().unwrap(),
        binding_nonce: context.binding_nonce.clone(),
        epoch: Some(context.epoch),
        operation_id: uuid::Uuid::new_v4().to_string(),
        typed: false,
    }
}

#[tokio::test]
async fn compact_calls_native_control_once_and_stale_bindings_never_write() {
    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact":true})).unwrap());
    let operation = request(&tab);
    let mut peer = BufReader::new(peer);
    for concierge in [false, true] {
        {
            let mut mux = fixture.service.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            target.role_profile = (!concierge).then(|| "curator".into());
            target.neighbor_authority =
                concierge.then(|| crate::multiplexer::types::NeighborAuthority {
                    uid: "friend".into(),
                    friendship_id: "friendship".into(),
                    root_tab_id: None,
                });
        }
        let error = operate(&fixture.service, &tab, operation.clone())
            .now_or_never()
            .expect("read-only admission must finish before native work")
            .unwrap_err();
        assert!(error.starts_with(if concierge {
            "concierge_read_only:"
        } else {
            "curator_read_only:"
        }));
        {
            let mut mux = fixture.service.mux.write();
            mux.get_tab_mut(&tab).unwrap().backing = TabBacking::Pty;
        }
        let pty_request = Request {
            epoch: None,
            ..operation.clone()
        };
        assert_eq!(
            operate(&fixture.service, &tab, pty_request)
                .now_or_never()
                .expect("read-only admission must finish before PTY work")
                .unwrap_err(),
            error
        );
        {
            let mut mux = fixture.service.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            target.backing = TabBacking::ChatBackend {
                plugin_id: session.provider.clone(),
                session_id: operation.thread_id.clone(),
            };
            target.role_profile = None;
            target.neighbor_authority = None;
        }
    }
    let mut unexpected = String::new();
    assert!(peer.read_line(&mut unexpected).now_or_never().is_none());
    for stale in [
        Request {
            thread_id: "foreign-thread".into(),
            ..operation.clone()
        },
        Request {
            binding_nonce: "foreign-nonce".into(),
            ..operation.clone()
        },
        Request {
            epoch: operation.epoch.map(|epoch| epoch + 1),
            ..operation.clone()
        },
    ] {
        assert!(operate(&fixture.service, &tab, stale).await.is_err());
    }
    let receive = async {
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let call: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(call["method"], "fixture/control");
        assert_eq!(call["params"]["kind"], "control");
        assert_eq!(call["params"]["action"], "compact");
        assert_eq!(call["params"]["threadId"], operation.thread_id);
        let response = json!({"jsonrpc":"2.0","id":call["id"],"result":{}}).to_string() + "\n";
        peer.get_mut().write_all(response.as_bytes()).await.unwrap();
    };
    let (result, ()) = tokio::join!(operate(&fixture.service, &tab, operation.clone()), receive);
    assert_eq!(result.unwrap()["status"], "requested");
    assert!(operate(&fixture.service, &tab, operation.clone())
        .await
        .unwrap_err()
        .contains("already requested"));
    {
        let mut mux = fixture.service.mux.write();
        mux.get_tab_mut(&tab).unwrap().session_binding_nonce = Some("replacement".into());
    }
    assert!(operate(
        &fixture.service,
        &tab,
        Request {
            operation_id: uuid::Uuid::new_v4().to_string(),
            ..operation
        }
    )
    .await
    .is_err());
    let mut extra = String::new();
    assert!(peer.read_line(&mut extra).now_or_never().is_none());
}

#[tokio::test]
async fn unsupported_runtime_never_falls_back_to_a_user_turn() {
    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let mut peer = BufReader::new(peer);
    assert!(operate(&fixture.service, &tab, request(&tab))
        .await
        .unwrap_err()
        .contains("unsupported"));
    let mut extra = String::new();
    assert!(peer.read_line(&mut extra).now_or_never().is_none());
}

#[tokio::test]
async fn declared_compact_command_routes_via_current_runtime_and_refuses_literal_submit() {
    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact":true})).unwrap());
    assert_eq!(
        declared_command(&fixture.service, &tab).as_deref(),
        Some("/compact")
    );
    assert!(matches_command(&fixture.service, &tab, " /COMPACT "));
    assert!(!matches_command(&fixture.service, &tab, "explain /compact"));

    let thread_id = session.context.lock().thread_id.clone().unwrap();
    let mut peer = BufReader::new(peer);
    let receive = async {
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let call: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(call["method"], "fixture/control");
        assert_eq!(call["params"]["kind"], "control");
        assert_eq!(call["params"]["action"], "compact");
        assert_eq!(call["params"]["threadId"], thread_id);
        let response = json!({"jsonrpc":"2.0","id":call["id"],"result":{}}).to_string() + "\n";
        peer.get_mut().write_all(response.as_bytes()).await.unwrap();
    };
    let (result, ()) = tokio::join!(
        operate_current_runtime(&fixture.service, &tab, None),
        receive
    );
    assert_eq!(result.unwrap()["status"], "requested");

    // Managed tab: unattributed source_tab is refused, authorized agent source_tab succeeds.
    let manager_tab = {
        let mut mux = fixture.service.mux.write();
        let workspace = mux.find_workspace_for_tab(&tab).unwrap();
        let manager = mux.create_tab(&workspace).unwrap();
        mux.get_tab_mut(&manager).unwrap().agent_type = Some(session.provider.clone());
        mux.get_tab_mut(&tab).unwrap().managed = Some(crate::multiplexer::types::ManagedTab {
            manager_tab_id: manager.clone(),
            manager_name: "Manager".into(),
            manager_closed: false,
        });
        manager
    };
    assert!(operate_current_runtime(&fixture.service, &tab, None)
        .await
        .unwrap_err()
        .contains("managed by Manager"));
    let receive_managed = async {
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let call: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(call["method"], "fixture/control");
        assert_eq!(call["params"]["action"], "compact");
        let response = json!({"jsonrpc":"2.0","id":call["id"],"result":{}}).to_string() + "\n";
        peer.get_mut().write_all(response.as_bytes()).await.unwrap();
    };
    let (managed_result, ()) = tokio::join!(
        operate_current_runtime(&fixture.service, &tab, Some(manager_tab.as_str())),
        receive_managed
    );
    assert_eq!(managed_result.unwrap()["status"], "requested");
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .managed = None;

    let process = session.process.lock().clone().unwrap();
    let refusal = crate::service::agent_runtime::transport::submit_loaded(
        &fixture.service,
        &session,
        &process,
        "compact-guard-send",
        crate::service::messenger::AgentInput::Human(
            crate::service::messenger::HumanInput::composer("/compact"),
        ),
    )
    .await
    .unwrap_err();
    assert!(!refusal.bytes_written());
    assert!(crate::service::agent_runtime::transport::rejected_before_write(&refusal));

    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compactCommand":"compress"})).unwrap());
    assert_eq!(
        declared_command(&fixture.service, &tab).as_deref(),
        Some("/compress")
    );
    assert!(matches_command(&fixture.service, &tab, "/compress"));
    assert!(!matches_command(&fixture.service, &tab, "/compact"));

    // PTY backing for a runtime-capable provider must NOT be intercepted by runtime compact routing.
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .backing = TabBacking::Pty;
    assert_eq!(declared_command(&fixture.service, &tab), None);
    assert!(!matches_command(&fixture.service, &tab, "/compress"));
    assert!(!matches_command(&fixture.service, &tab, "/compact"));

    let mut extra = String::new();
    assert!(peer.read_line(&mut extra).now_or_never().is_none());
}

#[tokio::test]
async fn classic_chat_backend_compact_routes_through_provider_compact_session() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;
    use codeterm_plugin::js_runtime::{JsChatBackend, PluginManifest, PluginVm};

    let manifest: PluginManifest = serde_json::from_value(json!({
        "id": "compact-chatbackend",
        "version": "0.1.0",
        "hostIoJobs": true,
        "displayName": "Compact ChatBackend",
        "capabilities": {
            "chatBackend": { "spawnable": true, "compact": true }
        }
    }))
    .unwrap();
    let vm = PluginVm::from_source(
        "compact-chatbackend",
        r#"let count = 0;
        module.exports.default = {
            openSession(ctx) { return { sessionId: "cb-" + ctx.tabId }; },
            sendMessage() {},
            poll() { return { messages: [], cursor: String(count), done: true }; },
            closeSession(id) { return { sessionId: id, processExited: true }; },
            compactSession(id) { count += 1; return { sessionId: id, compacted: true, summaryTokens: 321 }; }
        };"#
        .into(),
    )
    .unwrap();
    let provider = Arc::new(JsChatBackend::from_manifest(Arc::new(vm), &manifest));

    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let tab = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("compact-chatbackend".into());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .chatbackend_registry
        .register("compact-chatbackend", provider);

    let open_svc = fixture.service.clone();
    let open_tab = tab.clone();
    let session_id = crate::service::blocking::run(move || {
        open_svc.chatbackend_open_session("compact-chatbackend", &open_tab, json!({}))
    })
    .await
    .unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .backing = TabBacking::ChatBackend {
        plugin_id: "compact-chatbackend".into(),
        session_id: session_id.clone(),
    };
    let nonce = fixture
        .service
        .bind_in_process_chatbackend_session(&tab, "compact-chatbackend", &session_id)
        .unwrap();

    assert_eq!(
        declared_command(&fixture.service, &tab).as_deref(),
        Some("/compact")
    );
    assert!(matches_command(&fixture.service, &tab, " /compact "));
    assert!(!matches_command(&fixture.service, &tab, "explain /compact"));

    let via_control = operate(
        &fixture.service,
        &tab,
        Request {
            action: Action::Compact,
            thread_id: session_id.clone(),
            binding_nonce: nonce.clone(),
            epoch: None,
            operation_id: uuid::Uuid::new_v4().to_string(),
            typed: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(via_control["ok"], true);
    assert_eq!(via_control["status"], "completed");
    assert_eq!(via_control["sessionId"], session_id);
    assert_eq!(via_control["compacted"], true);
    assert_eq!(via_control["summaryTokens"], 321);

    let via_command = operate_current_runtime(&fixture.service, &tab, None)
        .await
        .unwrap();
    assert_eq!(via_command["status"], "completed");
    assert_eq!(via_command["compacted"], true);

    assert!(operate(
        &fixture.service,
        &tab,
        Request {
            action: Action::Compact,
            thread_id: session_id.clone(),
            binding_nonce: "stale-nonce".into(),
            epoch: None,
            operation_id: uuid::Uuid::new_v4().to_string(),
            typed: false,
        },
    )
    .await
    .is_err());

    let no_compact_manifest: PluginManifest = serde_json::from_value(json!({
        "id": "no-compact-chatbackend",
        "version": "0.1.0",
        "hostIoJobs": true,
        "displayName": "No Compact",
        "capabilities": { "chatBackend": { "spawnable": true } }
    }))
    .unwrap();
    let no_compact_vm = PluginVm::from_source(
        "no-compact-chatbackend",
        r#"module.exports.default = {
            openSession(ctx) { return { sessionId: "nc-" + ctx.tabId }; },
            sendMessage() {},
            poll() { return { messages: [], cursor: "0", done: true }; },
            closeSession(id) { return { sessionId: id, processExited: true }; }
        };"#
        .into(),
    )
    .unwrap();
    fixture.service.chatbackend_registry.register(
        "no-compact-chatbackend",
        Arc::new(JsChatBackend::from_manifest(
            Arc::new(no_compact_vm),
            &no_compact_manifest,
        )),
    );
    let tab2 = fixture.service.mux.write().create_tab(&workspace).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab2)
        .unwrap()
        .agent_type = Some("no-compact-chatbackend".into());
    let open_svc2 = fixture.service.clone();
    let open_tab2 = tab2.clone();
    let session2 = crate::service::blocking::run(move || {
        open_svc2.chatbackend_open_session("no-compact-chatbackend", &open_tab2, json!({}))
    })
    .await
    .unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab2)
        .unwrap()
        .backing = TabBacking::ChatBackend {
        plugin_id: "no-compact-chatbackend".into(),
        session_id: session2.clone(),
    };
    let nonce2 = fixture
        .service
        .bind_in_process_chatbackend_session(&tab2, "no-compact-chatbackend", &session2)
        .unwrap();
    assert_eq!(declared_command(&fixture.service, &tab2), None);
    let err = operate_typed(
        &fixture.service,
        &tab2,
        Request {
            action: Action::Compact,
            thread_id: session2,
            binding_nonce: nonce2,
            epoch: None,
            operation_id: uuid::Uuid::new_v4().to_string(),
            typed: false,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, Some("compact_unsupported"));
    assert!(err.message.contains("unsupported"), "{}", err.message);
    assert!(!err.message.trim_start().starts_with('{'));
}

#[tokio::test]
async fn compact_refuses_working_and_question_states_with_typed_codes() {
    let (fixture, tab, _peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact": true})).unwrap());

    session.context.lock().active_turn_id = Some("turn-1".into());
    let working = operate_typed(&fixture.service, &tab, request(&tab))
        .await
        .unwrap_err();
    assert_eq!(working.code, Some("compact_agent_working"));
    assert!(!working.message.trim_start().starts_with('{'));
    let working_plain = operate(&fixture.service, &tab, request(&tab))
        .await
        .unwrap_err();
    assert_eq!(working_plain, working.message);
    let parsed: Value = serde_json::from_str(&working.to_http_json()).expect("http JSON");
    assert_eq!(parsed["error"]["code"], "compact_agent_working");
    assert_eq!(parsed["error"]["message"], working.message);
    session.context.lock().active_turn_id = None;

    let req_id = codeterm_plugin::agent_runtime::RpcId::String("q-1".into());
    session.prompts.lock().insert(
        req_id.clone(),
        engine::OutstandingRequest {
            request: codeterm_plugin::agent_runtime::PendingRuntimeRequest {
                request_id: req_id,
                method: "session/request_permission".into(),
                params: json!({"sessionId": "own-thread"}),
            },
            prompt: None,
            permission: None,
            outlives_turn: false,
        },
    );
    let question = operate_typed(&fixture.service, &tab, request(&tab))
        .await
        .unwrap_err();
    assert_eq!(question.code, Some("compact_waiting_for_answer"));
    assert!(!question.message.trim_start().starts_with('{'));
    let question_plain = operate(&fixture.service, &tab, request(&tab))
        .await
        .unwrap_err();
    assert_eq!(question_plain, question.message);
}

#[test]
fn user_send_during_compact_waits_for_gate_and_delivers_once() {
    use crate::service::{
        agent_runtime::user_delivery, chat_send_transaction::ChatSendState,
        parked_user_delivery::UserDrain,
    };
    use std::time::Duration;

    const CONTROL_AND_SUBMIT: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    if (op.kind === 'submitTurn') {
      return {action:{kind:'request',call:{method:'fixture/submit',params:op}},state:null};
    }
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (op.kind === 'submitTurn') {
      return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:reply.value.turnId},events:[]};
    }
    return {kind:'complete',result:{kind:'done'},events:[]};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL_AND_SUBMIT);
    let svc = fixture.service.clone();
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact": true})).unwrap());

    let compact_svc = svc.clone();
    let compact_tab = tab.clone();
    let compact_req = request(&tab);
    let compact_task = crate::async_runtime::spawn(async move {
        operate(&compact_svc, &compact_tab, compact_req).await
    });

    let mut peer = BufReader::new(peer);
    let compact_call: Value = crate::async_runtime::block_on(async {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    });
    assert_eq!(compact_call["method"], "fixture/control");
    assert_eq!(compact_call["params"]["action"], "compact");

    // Admit two user messages while compaction holds the session gate: both stay held, never fail.
    let store = &svc.pending_delivery_payloads.user_sends;
    let admit_user = |text: &str| {
        let authority = svc.user_send_authority(&tab).unwrap();
        let reservation = store
            .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
            .unwrap();
        let record = store.admit(&reservation, text, text, None).unwrap();
        drop(reservation);
        svc.chat_send_ledger.admit_user(&record);
        record.send_id
    };
    let first_id = admit_user("first after compact");
    let second_id = admit_user("second after compact");

    assert!(matches!(
        user_delivery::drain(&svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert_eq!(
        svc.chat_send_ledger.status(&first_id).unwrap().state,
        ChatSendState::Pending
    );
    assert_eq!(
        svc.chat_send_ledger.status(&second_id).unwrap().state,
        ChatSendState::Pending
    );
    let mut unexpected = String::new();
    assert!(peer.read_line(&mut unexpected).now_or_never().is_none());

    // Complete compaction; both waiting user sends must wake and submit in order, once each.
    let (first_call, second_call): (Value, Value) = crate::async_runtime::block_on(async {
        let response =
            json!({"jsonrpc":"2.0","id":compact_call["id"],"result":{}}).to_string() + "\n";
        peer.get_mut().write_all(response.as_bytes()).await.unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), compact_task)
                .await
                .unwrap()
                .unwrap()
                .unwrap()["status"],
            "requested"
        );
        let mut received = Vec::new();
        for turn_id in ["post-compact-turn-1", "post-compact-turn-2"] {
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let call: Value = serde_json::from_str(&line).unwrap();
            let reply = json!({"jsonrpc":"2.0","id":call["id"],"result":{"turnId":turn_id}})
                .to_string()
                + "\n";
            peer.get_mut().write_all(reply.as_bytes()).await.unwrap();
            received.push(call);
        }
        (received.remove(0), received.remove(0))
    });
    assert_eq!(first_call["method"], "fixture/submit");
    assert_eq!(first_call["params"]["sendId"], first_id);
    assert_eq!(first_call["params"]["input"]["text"], "first after compact");
    assert_eq!(second_call["method"], "fixture/submit");
    assert_eq!(second_call["params"]["sendId"], second_id);
    assert_eq!(
        second_call["params"]["input"]["text"],
        "second after compact"
    );

    // Wait for drain to finish completing the durable queue entry and verify no duplicate submit.
    crate::async_runtime::block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !store.queued(&tab).unwrap().is_empty() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "queued send did not settle"
            );
            tokio::task::yield_now().await;
        }
    });
    assert!(peer.read_line(&mut unexpected).now_or_never().is_none());
}

#[tokio::test]
async fn sync_compact_publishes_compacting_state_clears_on_done_error_and_retirement() {
    use codeterm_types::pty::TimelineState;
    use std::time::Duration;

    const CONTROL_WITH_ERROR: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (reply.kind === 'error') {
      return {kind:'refused',reason:{code:'provider_refused',message:reply.error.message},beforeAcceptance:false};
    }
    return {kind:'complete',result:{kind:'done'},events:[]};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL_WITH_ERROR);
    let svc = fixture.service.clone();
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact": true})).unwrap());
    let epoch = session.context.lock().epoch;
    let mut peer = BufReader::new(peer);
    let live_status = || {
        svc.mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state
            .as_ref()
            .unwrap()["compaction"]
            .clone()
    };

    // 1. Sync compaction publishes Working/compacting immediately and clears to Idle on completion.
    let op1 = request(&tab);
    let task1 = {
        let svc = svc.clone();
        let tab = tab.clone();
        crate::async_runtime::spawn(async move { operate(&svc, &tab, op1).await })
    };
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let call1: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(call1["params"]["action"], "compact");
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Working);
        assert_eq!(live.phase.as_deref(), Some("compacting"));
    }
    assert!(session.compaction.lock().is_compacting(epoch));
    assert!(live_status().is_object());
    assert!(session.cache.lock().snapshot().is_empty());
    assert!(
        !session.compaction.lock().has_deadline_watchdog(epoch),
        "sync compaction must rely on its own request deadline, not the 180s async watchdog"
    );
    let concurrent = operate_typed(&svc, &tab, request(&tab)).await.unwrap_err();
    assert_eq!(concurrent.code, Some("compact_already_running"));

    let ok_reply = json!({"jsonrpc":"2.0","id":call1["id"],"result":{}}).to_string() + "\n";
    peer.get_mut().write_all(ok_reply.as_bytes()).await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), task1)
            .await
            .unwrap()
            .unwrap()
            .unwrap()["status"],
        "requested"
    );
    assert!(!session.compaction.lock().is_compacting(epoch));
    assert!(live_status().is_null());
    assert!(session.cache.lock().snapshot().is_empty());
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Idle);
        assert_eq!(live.phase, None);
    }

    // 2. Sync compaction RPC error clears Working/compacting to Idle/failed.
    let op2 = request(&tab);
    let task2 = {
        let svc = svc.clone();
        let tab = tab.clone();
        crate::async_runtime::spawn(async move { operate_typed(&svc, &tab, op2).await })
    };
    line.clear();
    tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let call2: Value = serde_json::from_str(&line).unwrap();
    let err_reply = json!({
        "jsonrpc": "2.0",
        "id": call2["id"],
        "error": {"code": -32000, "message": "Nothing to compact"}
    })
    .to_string()
        + "\n";
    peer.get_mut()
        .write_all(err_reply.as_bytes())
        .await
        .unwrap();
    let refusal = tokio::time::timeout(Duration::from_secs(2), task2)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(refusal.code, Some("compact_refused"));
    assert!(!session.compaction.lock().is_compacting(epoch));
    assert!(live_status().is_null());
    assert!(session.cache.lock().snapshot().is_empty());
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Idle);
        assert_eq!(live.phase.as_deref(), Some("failed"));
    }

    // 3. Session retirement during compaction clears Working/compacting so it never sticks.
    let op3 = request(&tab);
    let task3 = {
        let svc = svc.clone();
        let tab = tab.clone();
        crate::async_runtime::spawn(async move { operate_typed(&svc, &tab, op3).await })
    };
    line.clear();
    tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    assert!(session.compaction.lock().is_compacting(epoch));
    assert!(live_status().is_object());
    assert!(session.cache.lock().snapshot().is_empty());
    engine::stop(&svc, &tab).await.unwrap();
    assert!(!session.compaction.lock().is_compacting(epoch));
    assert!(live_status().is_null());
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Idle);
        assert_ne!(live.phase.as_deref(), Some("compacting"));
    }
    task3.abort();
}

#[test]
fn stop_during_sync_compact_interrupts_immediately_and_releases_queued_send() {
    use crate::service::{
        agent_runtime::user_delivery, chat_send_transaction::ChatSendState,
        parked_user_delivery::UserDrain,
    };
    use codeterm_types::pty::TimelineState;
    use std::time::Duration;

    const CONTROL_SUBMIT_INTERRUPT: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    if (op.kind === 'submitTurn') {
      return {action:{kind:'request',call:{method:'fixture/submit',params:op}},state:null};
    }
    if (op.kind === 'interrupt') {
      return {action:{kind:'request',call:{method:'fixture/interrupt',params:op,target:{threadId:op.threadId}}},state:null};
    }
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (reply.kind === 'error') {
      return {kind:'refused',reason:{code:'provider_refused',message:reply.error.message},beforeAcceptance:false};
    }
    if (op.kind === 'submitTurn') {
      return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:reply.value.turnId},events:[]};
    }
    return {kind:'complete',result:{kind:'done'},events:[]};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with_capabilities(
        CONTROL_SUBMIT_INTERRUPT,
        sync_fixture::FixtureCapabilities {
            holds_busy_sends: true,
            ..Default::default()
        },
    );
    let svc = fixture.service.clone();
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact": true})).unwrap());

    let compact_req = request(&tab);
    let compact_task = {
        let svc = svc.clone();
        let tab = tab.clone();
        crate::async_runtime::spawn(async move { operate_typed(&svc, &tab, compact_req).await })
    };

    let mut peer = BufReader::new(peer);
    let compact_call: Value = crate::async_runtime::block_on(async {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    });
    assert_eq!(compact_call["method"], "fixture/control");
    assert_eq!(compact_call["params"]["action"], "compact");
    {
        let mux = svc.mux.read();
        let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
        assert_eq!(live.state, TimelineState::Working);
        assert_eq!(live.phase.as_deref(), Some("compacting"));
    }

    // Queue a user message while compaction is running; it must stay Pending.
    let store = &svc.pending_delivery_payloads.user_sends;
    let authority = svc.user_send_authority(&tab).unwrap();
    let reservation = store
        .reserve(authority, None, || svc.chat_send_ledger.reserve_identity())
        .unwrap();
    let record = store
        .admit(
            &reservation,
            "deliver after stop",
            "deliver after stop",
            None,
        )
        .unwrap();
    drop(reservation);
    svc.chat_send_ledger.admit_user(&record);
    let send_id = record.send_id;
    assert!(matches!(
        user_delivery::drain(&svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert_eq!(
        svc.chat_send_ledger.status(&send_id).unwrap().state,
        ChatSendState::Pending
    );

    // Press Stop while compaction RPC is still open: interrupt must reach the runtime immediately.
    let stop_svc = svc.clone();
    let stop_tab = tab.clone();
    let stop_thread =
        std::thread::spawn(move || super::super::controls::interrupt(&stop_svc, &stop_tab));

    let submit_call: Value = crate::async_runtime::block_on(async {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let interrupt_call: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(interrupt_call["method"], "fixture/interrupt");

        // Abort the in-flight compaction RPC with an error, then reply to interrupt.
        let compact_err = json!({
            "jsonrpc": "2.0",
            "id": compact_call["id"],
            "error": {"code": -32003, "message": "Compaction was stopped."}
        })
        .to_string()
            + "\n";
        let interrupt_ok =
            json!({"jsonrpc": "2.0", "id": interrupt_call["id"], "result": {}}).to_string() + "\n";
        peer.get_mut()
            .write_all(compact_err.as_bytes())
            .await
            .unwrap();
        peer.get_mut()
            .write_all(interrupt_ok.as_bytes())
            .await
            .unwrap();

        let _ = tokio::time::timeout(Duration::from_secs(2), compact_task)
            .await
            .unwrap()
            .unwrap();
        {
            let mux = svc.mux.read();
            let live = mux.get_tab(&tab).unwrap().agent_state.as_ref().unwrap();
            assert_eq!(live.state, TimelineState::Idle);
            assert_eq!(live.phase.as_deref(), Some("interrupted"));
        }

        // Queued user message must now submit once.
        line.clear();
        tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let submit: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(submit["method"], "fixture/submit");
        let submit_ok = json!({
            "jsonrpc": "2.0",
            "id": submit["id"],
            "result": {"turnId": "post-stop-turn-1"}
        })
        .to_string()
            + "\n";
        peer.get_mut()
            .write_all(submit_ok.as_bytes())
            .await
            .unwrap();
        submit
    });

    assert_eq!(stop_thread.join().unwrap().unwrap(), true);
    let epoch = session.context.lock().epoch;
    assert!(session.compaction.lock().live_snapshot(epoch).is_null());
    assert_eq!(submit_call["params"]["sendId"], send_id);
    assert_eq!(submit_call["params"]["input"]["text"], "deliver after stop");

    crate::async_runtime::block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !store.queued(&tab).unwrap().is_empty() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "queued send did not settle after stop"
            );
            tokio::task::yield_now().await;
        }
    });
    let mut unexpected = String::new();
    assert!(peer.read_line(&mut unexpected).now_or_never().is_none());
}

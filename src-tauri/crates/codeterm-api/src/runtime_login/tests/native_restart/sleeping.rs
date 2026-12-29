use super::*;

#[derive(Clone, Copy)]
enum Escape {
    Cancel,
    Replace,
    Deadline,
    Disconnect,
    Revoke,
}

#[test]
fn full_peer_cold_native_declared_and_send_fit_half_the_production_stack() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .thread_name("signin-peer-proof")
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        for declared in [false, true] {
            for asleep in [false, true] {
                Box::pin(exercise_sleeping(true, declared, false, asleep, None)).await;
            }
        }
        Box::pin(exercise_cold_peer_send()).await;
    });
}

#[tokio::test]
async fn sleeping_native_and_declared_signin_wakes_once_for_local_and_full_peer_requests() {
    for remote in [false, true] {
        for declared in [false, true] {
            for escape in [
                None,
                Some(Escape::Cancel),
                Some(Escape::Replace),
                Some(Escape::Deadline),
            ] {
                exercise_sleeping(remote, declared, false, true, escape).await;
            }
        }
    }
}

#[tokio::test]
async fn a_refused_signin_wake_is_visible_and_start_again_uses_the_same_tab() {
    exercise_sleeping(true, true, true, true, None).await;
}

#[tokio::test]
async fn admitted_signin_survives_a_lost_http_waiter_but_remote_revocation_ends_the_work() {
    for escape in [Escape::Disconnect, Escape::Revoke] {
        exercise_sleeping(true, false, false, true, Some(escape)).await;
    }
}

async fn exercise_sleeping(
    remote: bool,
    declared: bool,
    refuse_wake: bool,
    asleep: bool,
    escape: Option<Escape>,
) {
    let source = if declared {
        PROVIDER
            .replace("events:[{kind:'auth',state:'signedOut'},", "events:[")
            .replace("events:[{kind:'auth',state:'signedOut'}]", "events:[]")
    } else {
        PROVIDER.to_owned()
    };
    let (fixture, tab, _peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(&source, false);
    let stack = engine::stack_budget::Observation::install(&tab);
    fixture.install_seeded_storage_desk();
    engine::stop(&fixture.service, &tab).await.unwrap();
    assert!(engine::for_tab(&tab).is_none());
    let cwd = {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = None;
        target.reported_session_binding_nonce = None;
        target.restored_from_snapshot = true;
        target.frozen = asleep;
        target.agent_runtime_state =
            Some(json!({"state":"loginPending","auth":"signedOut","epoch":4}));
        if let codeterm_service_core::multiplexer::types::TabBacking::ChatBackend {
            session_id,
            ..
        } = &mut target.backing
        {
            session_id.clear();
        }
        let cwd = target.cwd.clone();
        if refuse_wake {
            target.cwd = Some(
                fixture
                    .temp
                    .path()
                    .join("absent-workspace")
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        cwd
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let spawns = Arc::new(AtomicUsize::new(0));
    let wire = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let servers = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let restarted = servers.clone();
    let login_gate = Arc::new(tokio::sync::Semaphore::new(0));
    let login_started = Arc::new(tokio::sync::Notify::new());
    let held_login = login_gate.clone();
    let first_login_started = login_started.clone();
    let observed = calls.clone();
    let spawned = spawns.clone();
    let captured = wire.clone();
    let _ports = test_ports::register(&tab, move || {
        let first = spawned.fetch_add(1, Ordering::SeqCst) == 0;
        let (process, peer) = test_ports::connected();
        restarted.lock().push(serve_with_login_gate(
            peer,
            observed.clone(),
            captured.clone(),
            (first && escape.is_some()).then(|| (held_login.clone(), first_login_started.clone())),
        ));
        process
    });
    let (app, token) = owner_app(&fixture, remote);
    let request = |body: Option<Value>| {
        let app = app.clone();
        let path = format!("/api/tabs/{tab}/agent/runtime/login");
        let token = token.clone();
        let target = tab.clone();
        async move {
            let mut request = Request::builder()
                .uri(path)
                .header("authorization", format!("Bearer {token}"));
            let body = if let Some(body) = body {
                request = request
                    .method("POST")
                    .header("content-type", "application/json");
                Body::from(body.to_string())
            } else {
                Body::empty()
            };
            let request = request.body(body).unwrap();
            let response = tokio::spawn(async move {
                engine::stack_budget::record(&target, "request.enter");
                Box::pin(app.oneshot(request)).await.unwrap()
            });
            let _http = super::transport::AbortRequest(response.abort_handle());
            let response = response.await.unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            (
                status,
                serde_json::from_slice::<Value>(&bytes)
                    .unwrap_or_else(|_| json!({"reason":String::from_utf8_lossy(&bytes)})),
            )
        }
    };
    let (status, empty) = request(None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["loginBinding"]["epoch"], 0);
    assert_eq!(
        fixture.service.mux.read().get_tab(&tab).unwrap().frozen,
        asleep
    );
    assert_eq!(spawns.load(Ordering::SeqCst), 0);
    let start = |id: &str, binding: &Value| {
        let mut value = json!({"startId":id,"binding":binding});
        if declared {
            value["methodId"] = json!("fixture:device");
        } else {
            value["method"] = json!("device");
        }
        value
    };
    let first = uuid::Uuid::new_v4().to_string();
    if refuse_wake {
        let (status, refused) = request(Some(start(&first, &empty["loginBinding"]))).await;
        assert_eq!(status, StatusCode::CONFLICT, "{refused}");
        let (_, visible) = request(None).await;
        assert_eq!(visible["failure"]["startId"], first);
        assert!(visible["failure"]["reason"]
            .as_str()
            .is_some_and(|reason| !reason.is_empty()));
        assert_eq!(spawns.load(Ordering::SeqCst), 0);
        fixture.service.mux.write().get_tab_mut(&tab).unwrap().cwd = cwd;
    }
    let second = uuid::Uuid::new_v4().to_string();
    let mut body = start(&second, &empty["loginBinding"]);
    if refuse_wake {
        body["action"] = json!("replace");
        body["ownerConfirmed"] = json!(true);
        body["replacesStartId"] = json!(first);
    }
    let another = uuid::Uuid::new_v4().to_string();
    if let Some(escape) = escape {
        let replacing = matches!(escape, Escape::Replace);
        let deadline = matches!(escape, Escape::Deadline);
        let first_start = tokio::spawn(request(Some(body)));
        tokio::time::timeout(std::time::Duration::from_secs(2), login_started.notified())
            .await
            .unwrap();
        let (_, starting) = request(None).await;
        assert_eq!(starting["startId"], second);
        assert_eq!(starting["login"]["status"], "pending");
        if declared {
            assert!(starting["login"]["loginId"].is_string());
            assert!(starting["login"]["codeInput"].is_null());
            let id = format!(":{}", starting["login"]["loginId"]);
            assert!(wire.lock().iter().any(|call| call.ends_with(&id)));
        } else {
            assert!(starting["login"]["loginId"].is_null());
        }
        if matches!(escape, Escape::Disconnect | Escape::Revoke) {
            if matches!(escape, Escape::Disconnect) {
                first_start.abort();
                assert!(first_start.await.unwrap_err().is_cancelled());
                let (_, visible) = request(None).await;
                assert_eq!(visible["startId"], second);
                assert_eq!(visible["login"]["status"], "pending");
                login_gate.add_permits(1);
                let (status, joined) =
                    request(Some(start(&another, &visible["loginBinding"]))).await;
                assert_eq!(status, StatusCode::OK);
                assert!(joined["login"]["loginId"].is_string());
                let (_, current) = request(None).await;
                assert_eq!(current["startId"], second);
                assert_eq!(current["login"]["loginId"], joined["login"]["loginId"]);
                let (status, _) = request(Some(json!({"action":"cancel","startId":second}))).await;
                assert_eq!(status, StatusCode::OK);
            } else {
                {
                    let mut mesh = fixture
                        .service
                        .ext::<codeterm_service_core::MeshStateHandle>()
                        .lock();
                    let mut account = mesh.account_state().clone();
                    account.presence =
                        codeterm_service_core::mesh::account_mesh::AccountPresence::SignedOut;
                    mesh.apply_account_state(account);
                }
                let ended = tokio::time::timeout(std::time::Duration::from_secs(2), first_start)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(ended.0, StatusCode::SERVICE_UNAVAILABLE);
                tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    crate::runtime_login::tasks::wait_idle(&fixture.service),
                )
                .await
                .unwrap();
                login_gate.add_permits(1);
                let visible = codeterm_service_core::service::agent_runtime::login::show(
                    &fixture.service,
                    &tab,
                )
                .unwrap();
                assert!(visible["login"]["loginId"].is_null());
                codeterm_service_core::service::agent_runtime::login::operate(
                    &fixture.service,
                    &tab,
                    serde_json::from_value(json!({"action":"cancel","startId":second})).unwrap(),
                )
                .await
                .unwrap();
            }
            assert_eq!(spawns.load(Ordering::SeqCst), 1);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            for server in servers.lock().drain(..) {
                server.abort();
            }
            return;
        }
        let waiting_request = Request::builder()
            .method("POST")
            .uri(format!("/api/tabs/{tab}/agent/runtime/login"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(
                start(&another, &starting["loginBinding"]).to_string(),
            ))
            .unwrap();
        let reached_gate = engine::test_support::observe_login_account_gate(&fixture.service);
        if deadline {
            tokio::time::pause();
        }
        let waiting_app = app.clone();
        let mut waiting = Box::pin(tokio::spawn(async move {
            waiting_app.oneshot(waiting_request).await.unwrap()
        }));
        tokio::time::timeout(std::time::Duration::from_secs(2), reached_gate)
            .await
            .unwrap()
            .unwrap();
        assert!(!waiting.is_finished());
        if deadline {
            tokio::time::advance(std::time::Duration::from_secs(3)).await;
            let response = waiting.as_mut().await.unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            tokio::time::resume();
            assert_eq!(status, StatusCode::CONFLICT);
            assert!(String::from_utf8_lossy(&bytes).contains("Start again"));
            let (_, visible) = request(None).await;
            assert_eq!(visible["login"]["status"], "pending");
            assert_eq!(visible["startId"], second);
        }
        let third = uuid::Uuid::new_v4().to_string();
        let mut fresh = start(&third, &starting["loginBinding"]);
        if replacing {
            fresh["action"] = json!("replace");
            fresh["ownerConfirmed"] = json!(true);
            fresh["replacesStartId"] = json!(second);
        } else {
            let (status, canceled) =
                request(Some(json!({"action":"cancel","startId":second}))).await;
            assert_eq!(status, StatusCode::OK, "{canceled}");
            assert!(canceled["login"].is_null());
            if !deadline {
                let response =
                    tokio::time::timeout(std::time::Duration::from_secs(2), &mut waiting)
                        .await
                        .unwrap()
                        .unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 65536)
                    .await
                    .unwrap();
                let answer: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                assert_eq!(
                    status,
                    StatusCode::CONFLICT,
                    "cancelled waiter: startId={} loginStatus={} loginId={} spawns={}",
                    answer["startId"],
                    answer["login"]["status"],
                    answer["login"]["loginId"],
                    spawns.load(Ordering::SeqCst)
                );
                let reason = String::from_utf8_lossy(&bytes);
                assert!(
                    reason.contains("ended") || reason.contains("unavailable"),
                    "{reason}"
                );
            }
        }
        let (status, pending) = request(Some(fresh)).await;
        assert_eq!(status, StatusCode::OK, "{pending}");
        assert_eq!(pending["startId"], third);
        assert!(pending["login"]["loginId"].is_string());
        if replacing {
            let response = tokio::time::timeout(std::time::Duration::from_secs(2), &mut waiting)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            assert!(!bytes.is_empty());
        }
        let ended = tokio::time::timeout(std::time::Duration::from_secs(2), first_start)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ended.0, StatusCode::CONFLICT);
        assert_eq!(spawns.load(Ordering::SeqCst), 2);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        login_gate.add_permits(1);
        let (_, current) = request(None).await;
        assert_eq!(current["startId"], third);
        assert_eq!(current["login"]["loginId"], pending["login"]["loginId"]);
        let (status, canceled) = request(Some(
            json!({"action":"cancel","startId":third,"loginId":pending["login"]["loginId"]}),
        ))
        .await;
        assert_eq!(status, StatusCode::OK, "{canceled}");
        assert!(canceled["login"].is_null());
        for server in servers.lock().drain(..) {
            server.abort();
        }
        return;
    }
    let (left, right) = if refuse_wake {
        let retried = request(Some(body)).await;
        (retried.clone(), retried)
    } else {
        tokio::join!(
            request(Some(body)),
            request(Some(start(&another, &empty["loginBinding"])))
        )
    };
    assert_eq!(left.0, StatusCode::OK, "{}", left.1);
    assert_eq!(right.0, StatusCode::OK, "{}", right.1);
    assert_eq!(left.1["login"]["loginId"], right.1["login"]["loginId"]);
    assert_eq!(spawns.load(Ordering::SeqCst), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(!fixture.service.mux.read().get_tab(&tab).unwrap().frozen);
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_session_id
        .is_none());
    assert!(wire.lock().iter().all(|call| !call.contains("fixture/open")
        && !call.contains("fixture/resume")
        && !call.contains("fixture/submit")));
    let (status, canceled) = request(Some(
        json!({"action":"cancel","startId":left.1["startId"],"loginId":left.1["login"]["loginId"]}),
    ))
    .await;
    assert_eq!(status, StatusCode::OK, "{canceled}");
    assert!(canceled["login"].is_null());
    assert!(engine::for_tab(&tab).is_none());
    let samples = stack.samples();
    eprintln!(
        "peer sign-in stack declared={declared} remote={remote} asleep={asleep}: {samples:?}"
    );
    #[cfg(any(windows, target_os = "linux"))]
    {
        assert!(samples.iter().any(|sample| sample.stage == "login.http"));
        assert!(samples
            .iter()
            .any(|sample| sample.stage == "operation.enter"));
        assert!(
            samples.iter().all(|sample| sample.used < 1024 * 1024),
            "{samples:?}"
        );
    }
    for server in servers.lock().drain(..) {
        server.abort();
    }
}

fn owner_app(fixture: &ServiceFixture, remote: bool) -> (axum::Router, String) {
    let mut state = crate::test_support::app_state(fixture);
    state.mesh = fixture
        .service
        .ext::<codeterm_service_core::MeshStateHandle>()
        .clone();
    state.config.lock().api.token = Some("owner-token".into());
    {
        let mut mesh = state.mesh.lock();
        let account = mesh.account_state().clone();
        mesh.apply_account_state(account);
    }
    let (private, public_key) = generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: "owner-peer".into(),
        instance_name: "Owner peer".into(),
        addresses: vec![],
        api_port: 7685,
        public_key,
        paired_at: "now".into(),
        last_seen: None,
        online: true,
        is_primary: false,
        access_level: AccessLevel::Full,
        domios_version: None,
        domios_build: None,
        web_ui: None,
        relay_protocol_version: RELAY_PROTOCOL_VERSION,
        consecutive_misses: 0,
        last_active_ms: None,
    });
    let token = if remote {
        sign_request_with_origin(&private, "owner-peer", AuthenticatedOrigin::Owner).unwrap()
    } else {
        "owner-token".into()
    };
    let routes = router().route(
        "/api/tabs/{id}/chat-send",
        axum::routing::post(crate::tab_routes::chat_send_text),
    );
    (
        super::transport::outer_router(crate::routes::apply_middleware(routes, state), remote),
        token,
    )
}

async fn exercise_cold_peer_send() {
    use codeterm_service_core::service::{
        agent_runtime::engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
        parked_user_delivery::test_support::await_owner_idle,
    };
    let (fixture, tab, _peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(RUNTIME_FIXTURE_SOURCE, false);
    let snapshot = fixture.service.mux.read().to_session_snapshot();
    // A daemon restart drops process ownership; Stop also revokes launch authority.
    tokio::task::block_in_place(|| engine::test_support::stop_test(&tab));
    *fixture.service.mux.write() =
        codeterm_service_core::multiplexer::state::MultiplexerState::from_session_snapshot(
            &snapshot,
        );
    fixture.install_seeded_storage_desk();
    assert!(engine::for_tab(&tab).is_none());
    assert!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .restored_from_snapshot
    );
    assert!(!fixture.service.mux.read().get_tab(&tab).unwrap().frozen);
    let stack = engine::stack_budget::Observation::install(&tab);
    let writes = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let captured = writes.clone();
    let servers = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let spawned = servers.clone();
    let _ports = test_ports::register(&tab, move || {
        let (process, peer) = test_ports::connected();
        let writes = captured.clone();
        spawned.lock().push(tokio::spawn(async move {
            let mut peer = BufReader::new(peer);
            loop {
                let mut line = String::new();
                if peer.read_line(&mut line).await.unwrap_or_default() == 0 {
                    break;
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                if request["method"] == "fixture/submit" {
                    writes.lock().push((
                        request["params"]["sendId"].clone(),
                        request["params"]["input"]["text"].clone(),
                    ));
                }
                let result = match request["method"].as_str().unwrap() {
                    "fixture/initialize" => json!({}),
                    "fixture/resume" => json!({"threadId":request["params"]["threadId"]}),
                    "fixture/history" => json!({"items":[],"openItems":[]}),
                    "fixture/submit" => json!({"turnId":"cold-peer-turn"}),
                    method => panic!("Unexpected cold-send request: {method}"),
                };
                let reply = json!({"id":request["id"],"result":result});
                if peer
                    .get_mut()
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }));
        process
    });
    let (app, token) = owner_app(&fixture, true);
    let send = || {
        let app = app.clone();
        let token = token.clone();
        let tab = tab.clone();
        async move {
            let request = Request::builder()
                .method("POST")
                .uri(format!("/api/tabs/{tab}/chat-send"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"text":"opaque cold peer input","client_token":"cold-peer-once"})
                        .to_string(),
                ))
                .unwrap();
            let response = tokio::spawn(async move {
                engine::stack_budget::record(&tab, "request.send");
                Box::pin(app.oneshot(request)).await.unwrap()
            })
            .await
            .unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            assert_eq!(
                status,
                StatusCode::OK,
                "{}",
                String::from_utf8_lossy(&bytes)
            );
            serde_json::from_slice::<Value>(&bytes).unwrap()
        }
    };
    let accepted = send().await;
    // The existing idle boundary waits for ledger publication after the single runtime write.
    tokio::task::block_in_place(|| await_owner_idle(&fixture, &tab));
    assert_eq!(
        writes.lock().len(),
        1,
        "accepted={accepted:?}; settled={:?}; runtime={:?}",
        fixture
            .service
            .chat_send_ledger
            .status(accepted["send_id"].as_str().unwrap()),
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state
    );
    assert_eq!(writes.lock()[0].1, "opaque cold peer input");
    let repeated = send().await;
    tokio::task::block_in_place(|| await_owner_idle(&fixture, &tab));
    assert_eq!(
        writes.lock().len(),
        1,
        "repeated={repeated:?}; settled={:?}",
        fixture
            .service
            .chat_send_ledger
            .status(repeated["send_id"].as_str().unwrap())
    );
    let samples = stack.samples();
    eprintln!("cold peer send stack: {samples:?}");
    #[cfg(any(windows, target_os = "linux"))]
    {
        assert!(samples
            .iter()
            .any(|sample| sample.stage == "operation.enter"));
        assert!(
            samples.iter().all(|sample| sample.used < 1024 * 1024),
            "{samples:?}"
        );
    }
    engine::stop(&fixture.service, &tab).await.unwrap();
    for server in servers.lock().drain(..) {
        server.abort();
    }
}

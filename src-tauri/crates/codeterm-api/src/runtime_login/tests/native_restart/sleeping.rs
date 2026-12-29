use super::*;

#[tokio::test]
async fn sleeping_native_and_declared_signin_wakes_once_for_local_and_full_peer_requests() {
    for remote in [false, true] {
        for declared in [false, true] {
            exercise_sleeping(remote, declared, false).await;
        }
    }
}

#[tokio::test]
async fn a_refused_signin_wake_is_visible_and_start_again_uses_the_same_tab() {
    exercise_sleeping(true, true, true).await;
}

async fn exercise_sleeping(remote: bool, declared: bool, refuse_wake: bool) {
    let source = if declared {
        PROVIDER
            .replace("events:[{kind:'auth',state:'signedOut'},", "events:[")
            .replace("events:[{kind:'auth',state:'signedOut'}]", "events:[]")
    } else {
        PROVIDER.to_owned()
    };
    let (fixture, tab, _peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(&source, false);
    fixture.install_seeded_storage_desk();
    engine::stop(&fixture.service, &tab).await.unwrap();
    assert!(engine::for_tab(&tab).is_none());
    let cwd = {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = None;
        target.reported_session_binding_nonce = None;
        target.restored_from_snapshot = true;
        target.frozen = true;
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
    let observed = calls.clone();
    let spawned = spawns.clone();
    let captured = wire.clone();
    let _ports = test_ports::register(&tab, move || {
        spawned.fetch_add(1, Ordering::SeqCst);
        let (process, peer) = test_ports::connected();
        restarted
            .lock()
            .push(serve(peer, observed.clone(), captured.clone()));
        process
    });
    let mut state = crate::test_support::app_state(&fixture);
    state.mesh = fixture
        .service
        .ext::<codeterm_service_core::MeshStateHandle>()
        .clone();
    state.config.lock().api.token = Some("owner-token".into());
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
    let app = router()
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state);
    let request = |body: Option<Value>| {
        let app = app.clone();
        let path = format!("/api/tabs/{tab}/agent/runtime/login");
        let token = if remote {
            sign_request_with_origin(&private, "owner-peer", AuthenticatedOrigin::Owner).unwrap()
        } else {
            "owner-token".into()
        };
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
            let response = app.oneshot(request.body(body).unwrap()).await.unwrap();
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
    assert!(fixture.service.mux.read().get_tab(&tab).unwrap().frozen);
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
    for server in servers.lock().drain(..) {
        server.abort();
    }
}

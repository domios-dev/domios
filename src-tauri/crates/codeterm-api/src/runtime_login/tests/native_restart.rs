use super::*;
use codeterm_service_core::{
    mesh::{
        crown::{generate_peer_keypair, sign_request_with_origin, AuthenticatedOrigin},
        types::{AccessLevel, PairedPeer, RELAY_PROTOCOL_VERSION},
    },
    service::agent_runtime::{engine, model::RuntimeFailure, process::test_ports},
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[path = "native_restart/sleeping.rs"]
mod sleeping;

#[path = "native_restart/transport.rs"]
mod transport;

const PROVIDER: &str = r#"module.exports = {
  runtimePlan(ctx,op) { const method={initialize:'fixture/initialize',control:'fixture/control',openThread:'fixture/open',resumeThread:'fixture/resume',readHistory:'fixture/history'}[op.kind]; return {action:{kind:'request',call:{method,params:op}},state:null}; },
  runtimeResponse(ctx,op,state,reply) {
    if(op.kind==='initialize') return {kind:'complete',result:{kind:'initialized'},events:[{kind:'auth',state:'signedOut'},{kind:'authentication',authentication:{state:'needs_auth',methods:[{id:'fixture:device',name:'Fixture device',available:true,input:'none'}]}}]};
    if(op.kind==='control' && op.action==='auth') return {kind:'complete',result:{kind:'done'},events:[{kind:'auth',state:'signedOut'}]};
    if(op.kind==='control') return {kind:'complete',result:{kind:'done'},events:[{kind:'authLogin',login:{status:'pending',method:'device',loginId:op.value.loginId||reply.value.loginId,url:'https://example.test/owned-challenge',userCode:'opaque-device-code'}}]};
    return {kind:'complete',result:{kind:'historyPage',threadId:op.threadId,items:[],openItems:[],order:op.order}};
  },
  runtimeReduce() {return {state:null,events:[]};}
};"#;

fn serve(
    peer: tokio::io::DuplexStream,
    calls: Arc<AtomicUsize>,
    wire: Arc<parking_lot::Mutex<Vec<String>>>,
) -> tokio::task::JoinHandle<()> {
    serve_with_login_gate(peer, calls, wire, None)
}

fn serve_with_login_gate(
    peer: tokio::io::DuplexStream,
    calls: Arc<AtomicUsize>,
    wire: Arc<parking_lot::Mutex<Vec<String>>>,
    mut first_login: Option<(Arc<tokio::sync::Semaphore>, Arc<tokio::sync::Notify>)>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut peer = BufReader::new(peer);
        loop {
            let mut line = String::new();
            match peer.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let request: Value = serde_json::from_str(&line).unwrap();
            wire.lock().push(format!(
                "{}:{}:{}",
                request["method"],
                request["params"]["action"],
                request["params"]["value"]["loginId"]
            ));
            if request["params"]["action"] == "login"
                && request["params"]["value"]["action"] == "start"
            {
                calls.fetch_add(1, Ordering::SeqCst);
                if let Some((gate, started)) = first_login.take() {
                    started.notify_one();
                    let _permit = gate.acquire().await.unwrap();
                }
            }
            let reply =
                json!({"id":request["id"],"result":{"loginId":uuid::Uuid::new_v4().to_string()}});
            if peer
                .get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
        }
    })
}

#[tokio::test]
async fn reloaded_unbound_native_signin_replaces_after_fast_exit_locally_and_from_a_full_peer() {
    for remote in [false, true] {
        for declared in [false, true] {
            exercise(remote, false, declared).await;
        }
    }
}

#[tokio::test]
async fn reloaded_unbound_native_signin_replacement_survives_slow_exit_locally_and_from_a_full_peer(
) {
    for remote in [false, true] {
        for declared in [false, true] {
            exercise(remote, true, declared).await;
        }
    }
}

async fn exercise(remote: bool, slow: bool, declared: bool) {
    let source = if declared {
        PROVIDER
            .replace("events:[{kind:'auth',state:'signedOut'},", "events:[")
            .replace("events:[{kind:'auth',state:'signedOut'}]", "events:[]")
    } else {
        PROVIDER.to_owned()
    };
    let (fixture, tab, _original_peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(&source, false);
    fixture.install_seeded_storage_desk();
    let original = engine::for_tab(&tab).unwrap();
    *original.auth.lock() = codeterm_plugin::agent_runtime::RuntimeAuthState::SignedOut;
    original.context.lock().thread_id = None;
    original.state.lock().thread_id = None;
    original.maps.lock().authentication=Some(serde_json::from_value(json!({"state":"needs_auth","methods":[{"id":"fixture:device","name":"Fixture device","available":true,"input":"none"}]})).unwrap());
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_session_id = None;
        target.restored_from_snapshot = false;
        if let codeterm_service_core::multiplexer::types::TabBacking::ChatBackend {
            session_id,
            ..
        } = &mut target.backing
        {
            *session_id = String::new();
        }
    }
    let (process, peer, mut stopping, exited) = test_ports::controlled();
    let process = Arc::new(process);
    *original.process.lock() = Some(process.clone());
    let calls = Arc::new(AtomicUsize::new(0));
    let wire = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let servers = Arc::new(parking_lot::Mutex::new(vec![serve(
        peer,
        calls.clone(),
        wire.clone(),
    )]));
    let restarted = servers.clone();
    let observed = calls.clone();
    let captured = wire.clone();
    let _ports = test_ports::register(&tab, move || {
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
            let value: Value = serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| json!({"error":String::from_utf8_lossy(&bytes)}));
            (status, value)
        }
    };
    let start_fields = |mut body: Value| {
        if declared {
            body["methodId"] = json!("fixture:device");
        } else {
            body["method"] = json!("device");
        }
        body
    };
    let first = uuid::Uuid::new_v4().to_string();
    let (status, pending) = request(Some(start_fields(json!({"startId":first})))).await;
    assert_eq!(status, StatusCode::OK, "{pending}");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let (status, reloaded) = request(None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reloaded["login"]["loginId"], pending["login"]["loginId"]);
    assert_eq!(reloaded["startId"], first);
    assert_eq!(reloaded["loginBinding"], pending["loginBinding"]);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .restored_from_snapshot = true;
    let second = uuid::Uuid::new_v4().to_string();
    let replacing = tokio::spawn(request(Some(start_fields(
        json!({"action":"replace","ownerConfirmed":true,"startId":second,
        "replacesStartId":first,"loginId":reloaded["login"]["loginId"],"binding":reloaded["loginBinding"]}),
    ))));
    stopping.changed().await.unwrap();
    let (_, empty) = request(None).await;
    assert!(empty["login"].is_null());
    assert_eq!(empty["loginBinding"]["epoch"], 0);
    if slow {
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(3)).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
    }
    let awaited_exit = !replacing.is_finished();
    let reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    process.client.close(reason.clone());
    exited.send_replace(Some(reason));
    let (status, replaced) = replacing.await.unwrap();
    assert!(
        awaited_exit,
        "retirement must not abandon its replacement before the process exits"
    );
    assert_eq!(
        status,
        StatusCode::OK,
        "{replaced}; wire={:?}; runtime={:?}",
        wire.lock(),
        engine::for_tab(&tab).map(|session| (
            session.context.lock().epoch,
            session.state.lock().clone(),
            session.gate.is_closed(),
            session
                .process
                .lock()
                .as_ref()
                .map(|process| process.ended.borrow().clone())
        ))
    );
    assert_eq!(replaced["startId"], second);
    assert_ne!(replaced["login"]["loginId"], pending["login"]["loginId"]);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(!Arc::ptr_eq(&original, &engine::for_tab(&tab).unwrap()));
    let (status,canceled)=request(Some(json!({"action":"cancel","startId":second,"loginId":replaced["login"]["loginId"],"binding":replaced["loginBinding"]}))).await;
    assert_eq!(status, StatusCode::OK, "{canceled}");
    assert!(canceled["login"].is_null());
    assert_eq!(canceled["loginBinding"]["epoch"], 0);
    let third = uuid::Uuid::new_v4().to_string();
    let mut foreign = canceled["loginBinding"].clone();
    foreign["nonce"] = json!("foreign-binding");
    let (status, _) = request(Some(start_fields(
        json!({"startId":uuid::Uuid::new_v4().to_string(),"binding":foreign}),
    )))
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let (status, started) = request(Some(start_fields(
        json!({"startId":third,"binding":canceled["loginBinding"]}),
    )))
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert_eq!(started["startId"], third);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    engine::stop(&fixture.service, &tab).await.unwrap();
    assert!(engine::for_tab(&tab).is_none());
    let (_, unbound) = request(None).await;
    assert_eq!(unbound["loginBinding"]["epoch"], 0);
    let fourth = uuid::Uuid::new_v4().to_string();
    let (status, restarted) = request(Some(start_fields(json!({"startId":fourth,
        "binding":unbound["loginBinding"]}))))
    .await;
    assert_eq!(status, StatusCode::OK, "{restarted}");
    assert_eq!(restarted["startId"], fourth);
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    let (status, _) = request(Some(
        json!({"action":"cancel","startId":fourth,"loginId":restarted["login"]["loginId"]}),
    ))
    .await;
    assert_eq!(status, StatusCode::OK);
    for server in servers.lock().drain(..) {
        server.abort();
    }
}

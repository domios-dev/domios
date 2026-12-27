use super::{chat_send_queue, chat_send_queue_change, chat_send_text, send_text};
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    routing::{get, post},
    Router,
};
use codeterm_service_core::async_runtime::{block_on, spawn};
use codeterm_service_core::service::agent_runtime::engine::sync_fixture::{
    sdk_subscription_general_fixture, RUNTIME_FIXTURE_SOURCE,
};
use codeterm_service_core::service::parked_user_delivery::test_support::await_owner_idle;
use futures_util::FutureExt;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tower::ServiceExt;

fn post_request(uri: String, token: &str, peer_addr: SocketAddr, body: Value) -> Request<Body> {
    let mut request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    request.extensions_mut().insert(ConnectInfo(peer_addr));
    request
}

fn send_router(state: super::AppState) -> Router {
    Router::new()
        .route("/api/tabs/{id}/chat-send", post(chat_send_text))
        .route(
            "/api/tabs/{id}/chat-send/queue",
            get(chat_send_queue).post(chat_send_queue_change),
        )
        .route("/api/tabs/{id}/send", post(send_text))
        .with_state(state.clone())
        .layer(axum::middleware::from_fn_with_state(
            state,
            crate::auth::auth_middleware,
        ))
}

#[test]
fn only_a_peer_with_full_access_counts_as_the_owner() {
    use crate::auth::{is_limited_caller, CallerIdentity};
    use codeterm_service_core::mesh::types::{AccessLevel, Permission};

    let peer = |access_level| CallerIdentity::Peer {
        instance_id: "peer".into(),
        access_level,
        relay_protocol_version: 0,
    };
    assert!(!is_limited_caller(&CallerIdentity::Local));
    assert!(!is_limited_caller(&peer(AccessLevel::Full)));
    for limited in [
        AccessLevel::ReadOnly,
        AccessLevel::AgentIsolated,
        AccessLevel::Custom(vec![Permission::SendInput]),
        AccessLevel::Custom(vec![Permission::Admin]),
    ] {
        assert!(is_limited_caller(&peer(limited)));
    }
}

#[test]
fn chat_send_route_preserves_direct_local_owner_origin_through_chat_backend_runtime_pipe() {
    let (fixture, tab_id, peer, _cleanup) =
        sdk_subscription_general_fixture(RUNTIME_FIXTURE_SOURCE);
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let router = send_router(state);
    let loopback = SocketAddr::from(([127, 0, 0, 1], 43210));

    let reader = spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("runtime pipe timed out waiting for submitTurn")
            .expect("read runtime pipe");
        let call: Value = serde_json::from_str(&line).expect("json-rpc frame");
        let reply = json!({
            "jsonrpc": "2.0",
            "id": call["id"],
            "result": { "turnId": "turn-0" }
        });
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .expect("write rpc reply");
        call
    });

    // Direct local owner General send WITHOUT expected_recipient (the real ChatComposer
    // payload on chat_backend General that flows through send.rs -> start_human_chat_send).
    let chat_backend_req = post_request(
        format!("/api/tabs/{tab_id}/chat-send"),
        "preview-test-token",
        loopback,
        json!({
            "text": "opaque direct general turn",
            "client_token": "owner-turn-1"
        }),
    );
    let response = block_on(router.oneshot(chat_backend_req)).unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    await_owner_idle(&fixture, &tab_id);

    let frame = block_on(reader).expect("runtime reader task");
    assert_eq!(frame["method"], "fixture/submit");
    assert_eq!(
        frame["params"]["input"]["text"],
        "opaque direct general turn"
    );
    assert_eq!(frame["params"]["hostTurnOrigin"], "direct_local_owner");
    assert_eq!(
        frame["params"]["expectedScope"]["subscriptionScope"],
        "owner"
    );
    assert_eq!(frame["params"]["expectedScope"]["accountId"], "default");
    assert!(frame["params"]["expectedScope"]["selectedBillingMethod"].is_null());
}

#[test]
fn programmatic_send_runs_once_on_the_owner_subscription_in_a_team_tab() {
    let (fixture, tab_id, peer, _cleanup) =
        sdk_subscription_general_fixture(RUNTIME_FIXTURE_SOURCE);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.team_id = Some("team".into());
        tab.worker_id = Some("worker".into());
    }
    let router = send_router(crate::transport_tabs::fixture::app_state(&fixture));
    let reader = spawn(async move {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .expect("runtime pipe timed out waiting for submitTurn")
            .expect("read runtime pipe");
        let call: Value = serde_json::from_str(&line).expect("json-rpc frame");
        let reply = json!({"jsonrpc": "2.0", "id": call["id"], "result": {"turnId": "turn-0"}});
        peer.get_mut()
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .expect("write rpc reply");
        (call, peer)
    });
    let response = block_on(router.oneshot(post_request(
        format!("/api/tabs/{tab_id}/send"),
        "preview-test-token",
        SocketAddr::from(([127, 0, 0, 1], 43210)),
        json!({ "text": "automated send" }),
    )))
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    await_owner_idle(&fixture, &tab_id);
    let (frame, mut peer) = block_on(reader).expect("runtime reader task");
    assert_eq!(frame["method"], "fixture/submit");
    assert_eq!(frame["params"]["hostTurnOrigin"], "owner");
    assert_eq!(
        frame["params"]["expectedScope"]["subscriptionScope"],
        "owner"
    );
    let mut repeated = String::new();
    assert!(block_on(async { peer.read_line(&mut repeated).now_or_never() }).is_none());
}

#[test]
fn chat_send_route_lists_and_cancels_held_composer_message_on_agent_runtime_tab() {
    let (fixture, tab_id, peer, _cleanup) =
        sdk_subscription_general_fixture(RUNTIME_FIXTURE_SOURCE);
    let router = send_router(crate::transport_tabs::fixture::app_state(&fixture));
    let loopback = SocketAddr::from(([127, 0, 0, 1], 43210));
    let hold = fixture
        .service
        .hold_sends_for_provider_switch(&tab_id)
        .unwrap();

    // Real ChatComposer request on a ChatBackend agent-runtime tab without expected_recipient.
    let send_res = block_on(router.clone().oneshot(post_request(
        format!("/api/tabs/{tab_id}/chat-send"),
        "preview-test-token",
        loopback,
        json!({
            "text": "held composer message",
            "client_token": "route-tok-1"
        }),
    )))
    .unwrap();
    assert_eq!(send_res.status(), StatusCode::OK);

    let mut get_req = Request::builder()
        .method("GET")
        .uri(format!("/api/tabs/{tab_id}/chat-send/queue"))
        .header("authorization", "Bearer preview-test-token")
        .body(Body::empty())
        .unwrap();
    get_req.extensions_mut().insert(ConnectInfo(loopback));
    let queue_res = block_on(router.clone().oneshot(get_req)).unwrap();
    assert_eq!(queue_res.status(), StatusCode::OK);
    let queue_bytes = block_on(axum::body::to_bytes(queue_res.into_body(), usize::MAX)).unwrap();
    let queue: Value = serde_json::from_slice(&queue_bytes).unwrap();
    let items = queue["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["correlationId"], "route-tok-1");
    assert_eq!(items[0]["preview"], "held composer message");
    let send_id = items[0]["sendId"].as_str().unwrap().to_owned();

    let cancel_res = block_on(router.oneshot(post_request(
        format!("/api/tabs/{tab_id}/chat-send/queue"),
        "preview-test-token",
        loopback,
        json!({
            "action": "cancel",
            "sendId": send_id,
            "correlationId": "route-tok-1",
            "version": 0
        }),
    )))
    .unwrap();
    assert_eq!(cancel_res.status(), StatusCode::OK);
    let cancel_bytes = block_on(axum::body::to_bytes(cancel_res.into_body(), usize::MAX)).unwrap();
    let cancel_body: Value = serde_json::from_slice(&cancel_bytes).unwrap();
    assert_eq!(cancel_body["outcome"], "cancelled");

    drop(hold);
    await_owner_idle(&fixture, &tab_id);
    let mut peer = BufReader::new(peer);
    let mut written = String::new();
    assert!(block_on(async { peer.read_line(&mut written).now_or_never() }).is_none());
}

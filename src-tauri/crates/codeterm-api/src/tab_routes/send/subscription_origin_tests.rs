use super::{chat_send_text, send_text};
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    routing::post,
    Router,
};
use codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener;
use codeterm_service_core::async_runtime::{block_on, spawn};
use codeterm_service_core::service::agent_runtime::engine::sync_fixture::{
    sdk_subscription_general_fixture, RUNTIME_FIXTURE_SOURCE,
};
use codeterm_service_core::service::chat_send_transaction::ChatSendState;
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
        .route("/api/tabs/{id}/send", post(send_text))
        .with_state(state.clone())
        .layer(axum::middleware::from_fn_with_state(
            state,
            crate::auth::auth_middleware,
        ))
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
        "local_owner_general"
    );
    assert_eq!(frame["params"]["expectedScope"]["accountId"], "default");
    assert!(frame["params"]["expectedScope"]["selectedBillingMethod"].is_null());
}

#[test]
fn non_owner_and_programmatic_routes_are_refused_before_runtime_write_on_subscription_general() {
    let (fixture, tab_id, peer, _cleanup) =
        sdk_subscription_general_fixture(RUNTIME_FIXTURE_SOURCE);
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let router = send_router(state.clone());
    let loopback = SocketAddr::from(([127, 0, 0, 1], 43210));
    let mut peer = BufReader::new(peer);

    let tab_token = state
        .svc
        .frontend_pty_env(Some(&tab_id))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();

    let mut tailnet_req = post_request(
        format!("/api/tabs/{tab_id}/chat-send"),
        "preview-test-token",
        loopback,
        json!({ "text": "tailnet caller", "client_token": "non-owner-tailnet" }),
    );
    tailnet_req.extensions_mut().insert(TailnetListener);

    let mut peer_header_req = post_request(
        format!("/api/tabs/{tab_id}/chat-send"),
        "preview-test-token",
        loopback,
        json!({ "text": "peer header caller", "client_token": "non-owner-header" }),
    );
    peer_header_req
        .headers_mut()
        .insert("x-codeterm-peer-id", "remote-peer".parse().unwrap());

    let non_owner_chat_cases = vec![
        (
            "tab_token",
            post_request(
                format!("/api/tabs/{tab_id}/chat-send"),
                &tab_token,
                loopback,
                json!({ "text": "tab caller", "client_token": "non-owner-tab" }),
            ),
        ),
        ("tailnet_listener", tailnet_req),
        (
            "non_loopback_peer",
            post_request(
                format!("/api/tabs/{tab_id}/chat-send"),
                "preview-test-token",
                SocketAddr::from(([192, 0, 2, 10], 43210)),
                json!({ "text": "non-loopback caller", "client_token": "non-owner-remote-ip" }),
            ),
        ),
        ("remote_peer_header", peer_header_req),
        (
            "source_tab_body",
            post_request(
                format!("/api/tabs/{tab_id}/chat-send"),
                "preview-test-token",
                loopback,
                json!({
                    "text": "sourced caller",
                    "source_tab": "worker-tab",
                    "client_token": "non-owner-source-tab"
                }),
            ),
        ),
    ];

    for (label, request) in non_owner_chat_cases {
        let response = block_on(router.clone().oneshot(request)).unwrap();
        assert!(
            !response.status().is_success(),
            "non-owner chat-send case {label} unexpectedly succeeded with {}",
            response.status()
        );
    }

    // Programmatic /api/tabs/{id}/send (CLI/automation) must also never reach the runtime pipe.
    let programmatic_resp = block_on(router.oneshot(post_request(
        format!("/api/tabs/{tab_id}/send"),
        "preview-test-token",
        loopback,
        json!({ "text": "automated send" }),
    )))
    .unwrap();
    await_owner_idle(&fixture, &tab_id);
    if programmatic_resp.status().is_success() {
        let statuses = fixture
            .service
            .reconcile_user_send_statuses(&tab_id)
            .unwrap();
        assert!(
            statuses.iter().any(|status| {
                status.state == ChatSendState::Failed
                    && status
                        .error
                        .as_deref()
                        .is_some_and(|err| err.contains("runtime_auth_refused:"))
            }),
            "programmatic send on subscription General must settle as a prewrite auth refusal"
        );
    }

    let mut unexpected = String::new();
    assert!(
        block_on(async { peer.read_line(&mut unexpected).now_or_never() }).is_none(),
        "non-owner callers must never write a frame to the runtime pipe; saw: {unexpected}"
    );
}

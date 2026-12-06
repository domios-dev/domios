use std::net::SocketAddr;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
};
use codeterm_service_core::{
    multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-secret-token";

#[tokio::test]
async fn browser_runtime_routes_require_owner_authority() {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Primary".into(), None);
    let tab_id = mux.create_tab(&ws.id).expect("tab");
    mux.get_tab_mut(&tab_id).unwrap().session_binding_nonce = Some("nonce-1".into());
    let fixture = ServiceFixture::new(mux);
    let state = app_state(&fixture);
    state.config.lock().api.token = Some(OWNER_TOKEN.into());
    let token = fixture
        .service
        .mint_tab_credential(&tab_id, "nonce-1")
        .unwrap();
    for (method, path) in [
        (Method::GET, "/api/browser/runtime"),
        (Method::POST, "/api/browser/runtime/choice"),
        (Method::POST, "/api/browser/runtime/install"),
        (Method::POST, "/api/browser/runtime/install/cancel"),
        (Method::POST, "/api/browser/runtime/recheck"),
    ] {
        let (status, body) = send(&state, method, path, &token, None, json!({})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
        assert_eq!(body["error"], "owner_only");
    }
    let (status, body) = send(
        &state,
        Method::GET,
        "/api/browser/runtime",
        OWNER_TOKEN,
        None,
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["detected"].is_array());
    assert!(body["bundled"]["install_supported"].is_boolean());
}

async fn send(
    state: &AppState,
    method: Method,
    path: &str,
    token: &str,
    tab_header: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let app = create_router(state.clone());
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    if let Some(tab) = tab_header {
        builder = builder.header("x-codeterm-tab-id", tab);
    }
    let mut req = builder.body(Body::from(body.to_string())).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 45100))));
    let resp = app.oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, parsed)
}

fn sample_ask_body() -> Value {
    json!({
        "question": "Please align the gain button.",
        "region": {
            "x": 80,
            "y": 50,
            "width": 320,
            "height": 150,
            "frame_width": 800,
            "frame_height": 500,
            "x_pct": 10.0,
            "y_pct": 10.0,
            "w_pct": 40.0,
            "h_pct": 30.0
        },
        "elements": [
            { "role": "button", "name": "Normalize gain", "agent_id": "normalize-btn" }
        ]
    })
}

#[tokio::test]
async fn ask_route_requires_owner_authority_and_rejects_agents() {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Primary".into(), None);
    let tab_id = mux.create_tab(&ws.id).expect("tab");
    if let Some(tab) = mux.get_tab_mut(&tab_id) {
        tab.title = "Studio".into();
        tab.session_binding_nonce = Some("nonce-1".into());
    }
    let fixture = ServiceFixture::new(mux);
    let mut state = app_state(&fixture);
    state.api_port = 8123;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());

    let tab_token = fixture
        .service
        .mint_tab_credential(&tab_id, "nonce-1")
        .expect("mint tab token");

    let (status, body) = send(
        &state,
        Method::POST,
        "/api/apps/app_missing/ask",
        &tab_token,
        None,
        sample_ask_body(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "owner_only");

    let (status, body) = send(
        &state,
        Method::POST,
        "/api/apps/app_missing/ask",
        OWNER_TOKEN,
        Some(&tab_id),
        sample_ask_body(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "owner_only");

    let (status, body) = send(
        &state,
        Method::POST,
        "/api/apps/app_missing/ask",
        OWNER_TOKEN,
        None,
        sample_ask_body(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not_found");
}

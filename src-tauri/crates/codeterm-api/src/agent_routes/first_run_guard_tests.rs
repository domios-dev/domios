use axum::{
    body::Body,
    http::{Request, StatusCode},
    middleware,
    routing::{get, post},
    Router,
};
use codeterm_service_core::{
    multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use tower::ServiceExt;

async fn json_call(
    app: &Router,
    method: &str,
    uri: &str,
    token: &str,
    body: Option<serde_json::Value>,
) -> (StatusCode, String) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"));
    let req_body = if let Some(json) = body {
        builder = builder.header("content-type", "application/json");
        Body::from(json.to_string())
    } else {
        Body::empty()
    };
    let resp = app
        .clone()
        .oneshot(builder.body(req_body).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn first_run_consent_routes_forbid_non_owner_and_refuse_missing_picker_tab() {
    let (mut mux, tab) = MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = Router::new()
        .route(
            "/api/agents/general/first-run-context/{provider_id}",
            get(super::prepare_general_agent_first_run),
        )
        .route(
            "/api/agents/general/complete-first-run",
            post(super::complete_general_agent_first_run),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state.clone());

    // Agent tab caller is forbidden before challenge issuance or effects.
    let (status, _) = json_call(
        &app,
        "GET",
        "/api/agents/general/first-run-context/claude",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_call(
        &app,
        "POST",
        "/api/agents/general/complete-first-run",
        &agent_token,
        Some(serde_json::json!({ "provider_id": "claude" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner call with no live first-run picker tab is refused (no fabricated tab id).
    let (status, body) = json_call(
        &app,
        "GET",
        "/api/agents/general/first-run-context/claude",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "missing picker must fail closed: {body}"
    );
}

#[tokio::test]
async fn confirm_billing_route_forbids_agent_and_requires_owner_confirmed_flag() {
    let (mut mux, tab) = MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = Router::new()
        .route(
            "/api/tabs/{id}/agent/runtime/login",
            post(crate::runtime_login::login),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state.clone());

    // Agent tab caller is forbidden from confirming billing.
    let (status, _) = json_call(
        &app,
        "POST",
        &format!("/api/tabs/{tab}/agent/runtime/login"),
        &agent_token,
        Some(serde_json::json!({
            "action": "confirm_billing",
            "account": "console",
            "ownerConfirmed": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner caller omitting ownerConfirmed=true is refused with 400.
    let (status, _) = json_call(
        &app,
        "POST",
        &format!("/api/tabs/{tab}/agent/runtime/login"),
        "owner-token",
        Some(serde_json::json!({
            "action": "confirm_billing",
            "account": "console",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

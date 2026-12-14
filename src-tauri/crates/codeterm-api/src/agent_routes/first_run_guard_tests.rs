use axum::{
    body::Body,
    http::{Request, StatusCode},
    middleware,
    routing::{get, post},
    Router,
};
use codeterm_service_core::{
    multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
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

fn register_native_provider(fixture: &ServiceFixture) -> String {
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(fixture.service.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in native plugins");
    fixture
        .service
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|p| p.first_run_onboarding().is_some())
        .expect("registered native first-run provider")
        .id()
        .to_owned()
}

#[tokio::test]
async fn first_run_consent_routes_forbid_non_owner_and_refuse_missing_picker_tab() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let provider_id = register_native_provider(&fixture);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_type = Some(provider_id.clone());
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

    let context_uri = format!("/api/agents/general/first-run-context/{provider_id}");

    // Agent tab caller is forbidden before challenge issuance or effects.
    let (status, _) = json_call(&app, "GET", &context_uri, &agent_token, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_call(
        &app,
        "POST",
        "/api/agents/general/complete-first-run",
        &agent_token,
        Some(serde_json::json!({ "provider_id": provider_id })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner call with no live first-run picker tab is refused (no fabricated tab id).
    let (status, body) = json_call(&app, "GET", &context_uri, "owner-token", None).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "missing picker must fail closed: {body}"
    );
    assert!(
        body.contains("No active first-run picker tab"),
        "expected missing picker refusal, got: {body}"
    );
}

#[tokio::test]
async fn confirm_billing_route_forbids_agent_and_requires_owner_confirmed_flag() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let provider_id = register_native_provider(&fixture);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_type = Some(provider_id);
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

#[tokio::test]
async fn first_run_auth_refuses_agents_and_returns_only_uncached_boolean_to_owner() {
    let mut mux = MultiplexerState::empty();
    codeterm_service_core::service::general_agent::ensure_first_run_tab(&mut mux);
    let picker = mux.all_tabs().next().unwrap().id.clone();
    let workspace = mux.list_workspaces()[0].id.clone();
    let tab = mux.create_tab(&workspace).unwrap();
    let fixture = ServiceFixture::new(mux);
    let provider = register_native_provider(&fixture);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_type = Some(provider.clone());
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let before = serde_json::to_value(&*state.config.lock()).unwrap();
    let app = Router::new()
        .route(
            "/api/agents/general/first-run-auth/{provider_id}",
            get(super::general_agent_first_run_auth),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state.clone());
    let uri = format!("/api/agents/general/first-run-auth/{provider}");
    assert_eq!(
        json_call(&app, "GET", &uri, &agent_token, None).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        json_call(&app, "GET", &uri, "invalid", None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri(&uri)
                .header("authorization", "Bearer owner-token")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        serde_json::json!({"signedIn":false})
    );
    assert_eq!(serde_json::to_value(&*state.config.lock()).unwrap(), before);
    assert_eq!(
        state
            .svc
            .mux
            .read()
            .get_tab(&picker)
            .unwrap()
            .description
            .as_deref(),
        Some(codeterm_service_core::service::general_agent::FIRST_RUN_TAB_MARKER)
    );
}

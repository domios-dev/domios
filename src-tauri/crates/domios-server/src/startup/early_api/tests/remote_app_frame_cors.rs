use super::*;
use axum::http::{header, HeaderMap, HeaderValue};
use codeterm_api::routes::AppState;
use codeterm_service_core::{
    multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
};
use serde_json::{json, Value};

const OWNER_TOKEN: &str = "early-api-remote-frame-owner";

fn build_app_state(fixture: &ServiceFixture) -> AppState {
    let config = codeterm_service_core::config::schema::AppConfig::default();
    let mut mesh = codeterm_service_core::mesh::MeshManager::new("early-api-cors-test".into(), 0);
    mesh.disk_persist = false;
    let config_state = fixture
        .service
        .ext::<codeterm_service_core::config::ConfigState>()
        .clone();
    config_state.lock().api.token = Some(OWNER_TOKEN.into());
    AppState {
        frontend_dev_url: None,
        svc: Arc::new(fixture.service.clone()),
        cron: Arc::new(Mutex::new(
            codeterm_service_core::cron::store::CronStore::new_with_path(
                fixture.temp.path().join("cron.json"),
            ),
        )),
        cron_wake: Default::default(),
        api_port: 8123,
        update_state: Arc::new(Mutex::new(codeterm_update::UpdateState {
            install_method: codeterm_update::InstallMethod::Unknown,
            last_check: None,
            last_check_time: None,
            channel: config.updater.channel,
            phase: codeterm_update::UpdatePhase::Idle,
            last_error: None,
            phase_changed_at: None,
            downloaded_bytes: 0,
            download_total_bytes: None,
        })),
        config: config_state,
        mesh: Arc::new(Mutex::new(mesh)),
        keepawake: Arc::new(Mutex::new(None)),
        resize_owner: Arc::new(Mutex::new(Default::default())),
        rest_api: Arc::new(RestApiControl::new()),
        test_clock: None,
        events: fixture.service.events.clone(),
        web_dist: None,
    }
}

async fn send(
    router: &Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, axum::body::Bytes) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let req_body = if let Some(json_body) = body {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        Body::from(serde_json::to_vec(&json_body).unwrap())
    } else {
        Body::empty()
    };
    let mut req = builder.body(req_body).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
    let resp = router.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let resp_headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    (status, resp_headers, bytes)
}

async fn start_mock_app_backend() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/api/projects",
            any(|req: Request| async move {
                let method = req.method().to_string();
                let custom = req
                    .headers()
                    .get("x-custom-app-header")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let body = to_bytes(req.into_body(), 64 * 1024).await.unwrap();
                let mut resp = (
                    StatusCode::OK,
                    Json(json!({
                        "method": method,
                        "custom": custom,
                        "body": String::from_utf8_lossy(&body),
                    })),
                )
                    .into_response();
                resp.headers_mut().insert(
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("attachment; filename=\"project.json\""),
                );
                resp
            }),
        )
        .route(
            "/clip.mp4",
            axum::routing::get(|| async {
                let mut resp = (StatusCode::PARTIAL_CONTENT, vec![b'V'; 100]).into_response();
                let headers = resp.headers_mut();
                headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp4"));
                headers.insert(
                    header::CONTENT_RANGE,
                    HeaderValue::from_static("bytes 0-99/300"),
                );
                headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                headers.insert(
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("inline; filename=\"clip.mp4\""),
                );
                headers.insert(header::ETAG, HeaderValue::from_static("\"clip-v1\""));
                resp
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, handle)
}

fn assert_exposed_headers(headers: &HeaderMap) {
    let exposed = headers
        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    for expected in [
        "Content-Range",
        "Accept-Ranges",
        "Content-Length",
        "Content-Disposition",
        "ETag",
    ] {
        assert!(
            exposed
                .split(',')
                .any(|item| item.trim().eq_ignore_ascii_case(expected)),
            "expected {expected} in Access-Control-Expose-Headers, got: {exposed}"
        );
    }
}

#[tokio::test]
async fn production_listener_router_serves_remote_app_frame_preflight_and_exposes_media_headers() {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Primary".into(), None);
    let _tab = mux.create_tab(&ws.id).expect("tab");
    let fixture = ServiceFixture::new(mux);
    let state = build_app_state(&fixture);

    // Assemble the exact production domios-server router stack:
    // EarlyApi::listener_router (outer CORS wrapper) -> EarlyApi::route ->
    // with_startup_events(create_router_with_frontend).
    let api = EarlyApi::new(Some(OWNER_TOKEN.into()));
    let published = api.with_startup_events(codeterm_api::routes::create_router_with_frontend(
        state, None,
    ));
    complete_service(&api);
    api.complete("integrity");
    api.activate(published).unwrap();
    let origins = vec![
        "http://127.0.0.1:1463".to_owned(),
        "tauri://localhost".to_owned(),
    ];
    let listener_router = api.listener_router(&origins, &[]);

    let (mock_addr, mock_server) = start_mock_app_backend().await;
    let auth = format!("Bearer {OWNER_TOKEN}");

    let (status, _, opened_bytes) = send(
        &listener_router,
        Method::POST,
        "/api/apps/open",
        &[("authorization", &auth)],
        Some(json!({
            "scope": { "kind": "general" },
            "title": "Video Studio",
            "icon": "film",
            "description": "Production router CORS test",
            "url": format!("http://127.0.0.1:{}", mock_addr.port()),
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "open app failed: {}",
        String::from_utf8_lossy(&opened_bytes)
    );
    let opened: Value = serde_json::from_slice(&opened_bytes).unwrap();
    let app_id = opened["app_id"].as_str().unwrap();

    let (status, _, minted_bytes) = send(
        &listener_router,
        Method::POST,
        &format!("/api/apps/{app_id}/remote-frame"),
        &[("authorization", &auth)],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let minted: Value = serde_json::from_slice(&minted_bytes).unwrap();
    let base_url = minted["base_url"].as_str().unwrap();

    // 1. CORS preflight through the full domios-server listener stack must reach
    // remote_app_frame_routes (204 with ACAO: null, requested custom headers, no credentials).
    for method in ["POST", "PUT", "PATCH", "DELETE"] {
        let (status, pre_headers, _) = send(
            &listener_router,
            Method::OPTIONS,
            &format!("{base_url}/api/projects"),
            &[
                ("origin", "null"),
                ("access-control-request-method", method),
                (
                    "access-control-request-headers",
                    "content-type, x-custom-app-header",
                ),
            ],
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NO_CONTENT,
            "preflight for {method} must be handled by /app-frames/, not outer CorsLayer"
        );
        assert_eq!(
            pre_headers
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("null"),
            "missing ACAO: null on {method} preflight"
        );
        assert!(
            pre_headers
                .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
                .is_none(),
            "Access-Control-Allow-Credentials must never be sent"
        );
        let allow_headers = pre_headers
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(allow_headers.contains("content-type"));
        assert!(allow_headers.contains("x-custom-app-header"));
        let vary = pre_headers
            .get(header::VARY)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(vary.contains("Origin"));
    }

    // 2. Actual JSON POST/PUT/DELETE with Origin: null and custom header succeed and expose headers.
    for method in [Method::POST, Method::PUT, Method::DELETE] {
        let (status, resp_headers, resp_bytes) = send(
            &listener_router,
            method.clone(),
            &format!("{base_url}/api/projects"),
            &[("origin", "null"), ("x-custom-app-header", "studio-v1")],
            Some(json!({ "name": "demo" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            resp_headers
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("null")
        );
        assert!(resp_headers
            .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
            .is_none());
        assert_exposed_headers(&resp_headers);
        let body: Value = serde_json::from_slice(&resp_bytes).unwrap();
        assert_eq!(body["method"], method.as_str());
        assert_eq!(body["custom"], "studio-v1");
    }

    // 3. Range/media response preserves Access-Control-Expose-Headers through the outer listener.
    let (status, media_headers, media_bytes) = send(
        &listener_router,
        Method::GET,
        &format!("{base_url}/clip.mp4"),
        &[("origin", "null"), ("range", "bytes=0-99")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(media_bytes.len(), 100);
    assert_eq!(
        media_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("null")
    );
    assert_exposed_headers(&media_headers);

    // 4. /api/* still strictly refuses Origin: null through the production listener stack.
    let (_, api_headers, _) = send(
        &listener_router,
        Method::OPTIONS,
        "/api/apps",
        &[("origin", "null"), ("access-control-request-method", "GET")],
        None,
    )
    .await;
    assert!(
        api_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none(),
        "/api/* must refuse Origin: null"
    );

    // 5. Foreign origin on /app-frames/* is still rejected with 403 and no ACAO.
    let (status, evil_headers, _) = send(
        &listener_router,
        Method::OPTIONS,
        &format!("{base_url}/api/projects"),
        &[
            ("origin", "https://evil.example"),
            ("access-control-request-method", "POST"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(evil_headers
        .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    mock_server.abort();
}

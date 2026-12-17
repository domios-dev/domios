use std::net::SocketAddr;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use codeterm_service_core::{
    mesh::types::{AccessLevel, PairedPeer},
    multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use serde_json::{json, Value};
use tower::ServiceExt;

use super::{
    confine_redirect_location, redact_path_for_log, strip_dangerous_upstream_headers,
    REMOTE_FRAME_CSP,
};
use crate::{
    routes::{create_router, AppState},
    test_support::app_state,
};

const OWNER_TOKEN: &str = "owner-remote-frame-secret";

struct Harness {
    _fixture: ServiceFixture,
    state: AppState,
    tab_a: String,
    tab_a_token: String,
    peer_token: String,
}

fn setup() -> Harness {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Primary".into(), None);
    let tab_a = mux.create_tab(&ws.id).expect("tab a");
    if let Some(tab) = mux.get_tab_mut(&tab_a) {
        tab.title = "Worker".into();
        tab.session_binding_nonce = Some("nonce-a".into());
    }
    let fixture = ServiceFixture::new(mux);
    let mut state = app_state(&fixture);
    state.api_port = 8123;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());
    state.config.lock().mesh.enabled = true;

    let tab_a_token = fixture
        .service
        .mint_tab_credential(&tab_a, "nonce-a")
        .expect("mint tab token");

    let (private_key, public_key) = codeterm_service_core::mesh::crown::generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: "remote-peer".into(),
        instance_name: "remote-peer".into(),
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
        relay_protocol_version: codeterm_service_core::mesh::types::RELAY_PROTOCOL_VERSION,
        consecutive_misses: 0,
        last_active_ms: None,
    });
    let peer_token =
        codeterm_service_core::mesh::crown::sign_request(&private_key, "remote-peer").unwrap();

    Harness {
        _fixture: fixture,
        state,
        tab_a,
        tab_a_token,
        peer_token,
    }
}

async fn send_raw(
    state: &AppState,
    method: Method,
    uri: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, axum::body::Bytes) {
    let router = create_router(state.clone());
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header("authorization", format!("Bearer {tok}"));
    }
    for (name, value) in extra_headers {
        builder = builder.header(*name, *value);
    }
    let req_body = if let Some(json_body) = body {
        builder = builder.header("content-type", "application/json");
        Body::from(serde_json::to_vec(&json_body).unwrap())
    } else {
        Body::empty()
    };
    let mut req = builder.body(req_body).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
    let resp = router.oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    (status, headers, bytes)
}

async fn send_json(
    state: &AppState,
    method: Method,
    uri: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let (status, headers, bytes) = send_raw(state, method, uri, token, extra_headers, body).await;
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).to_string() }));
    (status, headers, parsed)
}

fn assert_sandboxed_headers(headers: &HeaderMap) {
    let csp = headers
        .get(header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .expect("CSP header must be set on /app-frames/");
    assert_eq!(csp, REMOTE_FRAME_CSP);
    assert!(
        !csp.contains("allow-same-origin"),
        "CSP must never include allow-same-origin: {csp}"
    );
    assert!(csp.contains("frame-ancestors 'self'"));
    assert_eq!(
        headers
            .get(header::REFERRER_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some("no-referrer")
    );
    assert_eq!(
        headers
            .get(header::X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert!(
        headers
            .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
            .is_none(),
        "Access-Control-Allow-Credentials must never be sent"
    );
}

#[tokio::test]
async fn remote_frame_mint_serves_rewritten_html_bridge_module_cors_and_private_media_range() {
    let h = setup();
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("index.html"),
        "<html><head><script type=\"module\" src=\"./app.mjs\"></script></head><body>Video Studio</body></html>",
    )
    .unwrap();
    std::fs::write(dir.path().join("app.mjs"), "export const ok = true;\n").unwrap();
    std::fs::write(dir.path().join("clip.mp4"), vec![b'V'; 300]).unwrap();

    let (status, _, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({
            "scope": { "kind": "general" },
            "title": "Video Studio",
            "icon": "film",
            "description": "Remote frame test app",
            "dir": dir.path().to_string_lossy()
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open failed: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_owned();

    let (status, mint_headers, minted) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/remote-frame"),
        Some(OWNER_TOKEN),
        &[
            ("x-codeterm-client-id", "iphone-1"),
            ("origin", "https://blackstar.tailnet.ts.net"),
        ],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "mint failed: {minted}");
    assert_eq!(
        mint_headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let ticket = minted["ticket"].as_str().unwrap();
    let url = minted["url"].as_str().unwrap();
    let base_url = minted["base_url"].as_str().unwrap();
    let nonce = minted["nonce"].as_str().unwrap();
    assert_eq!(ticket.len(), 64);
    assert_eq!(nonce.len(), 32);
    assert_eq!(base_url, format!("/app-frames/{ticket}"));
    assert_eq!(url, format!("/app-frames/{ticket}/index.html"));
    assert!(minted["expires_at"].as_u64().unwrap() > 0);
    assert_eq!(minted["ttl_ms"].as_u64(), Some(600_000));

    // HTML entry: rewritten bridge script src, sandbox CSP, no-store, no-referrer.
    let (status, html_headers, html_bytes) = send_raw(
        &h.state,
        Method::GET,
        url,
        None,
        &[("origin", "null")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_sandboxed_headers(&html_headers);
    assert_eq!(
        html_headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        html_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("null")
    );
    let html = String::from_utf8(html_bytes.to_vec()).unwrap();
    assert!(
        html.contains(&format!(
            "<script src=\"/app-frames/{ticket}/__domios/bridge.js\"></script>"
        )),
        "expected ticketed bridge script in HTML: {html}"
    );
    assert!(!html.contains("src=\"/__domios/bridge.js\""));

    // Ticketed bridge.js: includes host origin, nonce, app_id, no-store, sandbox CSP.
    let (status, bridge_headers, bridge_bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_url}/__domios/bridge.js"),
        None,
        &[("origin", "null")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_sandboxed_headers(&bridge_headers);
    assert_eq!(
        bridge_headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let bridge_js = String::from_utf8(bridge_bytes.to_vec()).unwrap();
    assert!(bridge_js.contains("https://blackstar.tailnet.ts.net"));

    // Module script with Origin: null gets Access-Control-Allow-Origin: null.
    let (status, mod_headers, mod_bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_url}/app.mjs"),
        None,
        &[("origin", "null")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_sandboxed_headers(&mod_headers);
    assert_eq!(
        mod_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("null")
    );
    assert_eq!(
        String::from_utf8_lossy(&mod_bytes),
        "export const ok = true;\n"
    );

    // Static video range request gets 206 Partial Content + Cache-Control: private.
    let (status, range_headers, range_bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_url}/clip.mp4"),
        None,
        &[("origin", "null"), ("range", "bytes=0-99")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_sandboxed_headers(&range_headers);
    assert_eq!(
        range_headers
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        Some("bytes 0-99/300")
    );
    assert_eq!(
        range_headers
            .get(header::ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(
        range_headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("private")
    );
    let exposed = range_headers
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
            "expected {expected} in Access-Control-Expose-Headers: {exposed}"
        );
    }
    assert_eq!(range_bytes.len(), 100);
}

#[tokio::test]
async fn remote_frame_cors_preflight_is_scoped_and_api_still_refuses_null_origin() {
    let h = setup();
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("index.html"),
        "<html><body>ok</body></html>",
    )
    .unwrap();

    let (status, _, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({
            "scope": { "kind": "general" },
            "title": "CorsApp",
            "icon": "box",
            "description": "CORS test",
            "dir": dir.path().to_string_lossy()
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open CorsApp failed: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_owned();
    let (_, _, minted) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/remote-frame"),
        Some(OWNER_TOKEN),
        &[],
        Some(json!({})),
    )
    .await;
    let base_url = minted["base_url"].as_str().unwrap();

    // Valid ticket + Origin: null preflight -> 204 with ACAO: null, stripping auth/cookie headers.
    let (status, pre_headers, _) = send_raw(
        &h.state,
        Method::OPTIONS,
        &format!("{base_url}/api/render"),
        None,
        &[
            ("origin", "null"),
            ("access-control-request-method", "POST"),
            (
                "access-control-request-headers",
                "content-type, x-custom-app-header, x.app.trace, Authorization, Cookie",
            ),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_sandboxed_headers(&pre_headers);
    assert_eq!(
        pre_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("null")
    );
    let vary = pre_headers
        .get(header::VARY)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(vary.contains("Origin"), "expected Origin in Vary: {vary}");
    let allow_methods = pre_headers
        .get(header::ACCESS_CONTROL_ALLOW_METHODS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    for method_name in ["POST", "PUT", "PATCH", "DELETE"] {
        assert!(
            allow_methods
                .split(',')
                .any(|value| value.trim() == method_name),
            "expected {method_name} in Access-Control-Allow-Methods: {allow_methods}"
        );
    }
    let allow_headers = pre_headers
        .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(allow_headers.contains("content-type"));
    assert!(allow_headers.contains("x-custom-app-header"));
    assert!(allow_headers.contains("x.app.trace"));
    assert!(!allow_headers.to_ascii_lowercase().contains("authorization"));
    assert!(!allow_headers.to_ascii_lowercase().contains("cookie"));

    // Foreign Origin preflight and state-changing request are refused with 403 and no ACAO.
    let (status, evil_headers, _) = send_raw(
        &h.state,
        Method::OPTIONS,
        &format!("{base_url}/api/render"),
        None,
        &[
            ("origin", "https://evil.example"),
            ("access-control-request-method", "POST"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_sandboxed_headers(&evil_headers);
    assert!(evil_headers
        .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    let (status, evil_post_headers, _) = send_raw(
        &h.state,
        Method::POST,
        &format!("{base_url}/api/render"),
        None,
        &[("origin", "https://evil.example")],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_sandboxed_headers(&evil_post_headers);
    assert!(evil_post_headers
        .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    // /api/* MUST NEVER allow Origin: null.
    let (_, api_headers, _) = send_raw(
        &h.state,
        Method::OPTIONS,
        "/api/apps",
        None,
        &[("origin", "null"), ("access-control-request-method", "GET")],
        None,
    )
    .await;
    assert!(
        api_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none(),
        "/api/ must never allow Origin: null"
    );

    // Forged ticket fails closed with 404 and full sandbox headers.
    let (status, forged_headers, _) = send_raw(
        &h.state,
        Method::GET,
        &format!("/app-frames/{}/index.html", "a".repeat(64)),
        None,
        &[("origin", "null")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_sandboxed_headers(&forged_headers);
}

#[tokio::test]
async fn remote_frame_enforces_owner_authority_cross_app_isolation_path_escape_and_close_revocation(
) {
    let h = setup();
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    std::fs::write(dir_a.path().join("index.html"), "<html>App A</html>").unwrap();
    std::fs::write(dir_a.path().join("only-a.txt"), "alpha").unwrap();
    std::fs::write(dir_b.path().join("index.html"), "<html>App B</html>").unwrap();
    std::fs::write(dir_b.path().join("only-b.txt"), "beta").unwrap();

    let (status_a, _, open_a) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({
            "scope": { "kind": "general" },
            "title": "App A",
            "icon": "box",
            "description": "App A",
            "dir": dir_a.path().to_string_lossy()
        })),
    )
    .await;
    assert_eq!(status_a, StatusCode::OK, "open App A failed: {open_a}");
    let (status_b, _, open_b) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({
            "scope": { "kind": "general" },
            "title": "App B",
            "icon": "box",
            "description": "App B",
            "dir": dir_b.path().to_string_lossy()
        })),
    )
    .await;
    assert_eq!(status_b, StatusCode::OK, "open App B failed: {open_b}");
    let app_a = open_a["app_id"].as_str().unwrap().to_owned();
    let app_b = open_b["app_id"].as_str().unwrap().to_owned();

    // Unauth -> 401; agent tab, tab-header owner, and mesh peer -> 403.
    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_a}/remote-frame"),
        None,
        &[],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    for (tok, extra) in [
        (h.tab_a_token.as_str(), vec![]),
        (OWNER_TOKEN, vec![("x-codeterm-tab-id", h.tab_a.as_str())]),
        (h.peer_token.as_str(), vec![]),
    ] {
        let (status, _, _) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_a}/remote-frame"),
            Some(tok),
            &extra,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    // Mint for App A bound to client "phone-a".
    let (status, _, minted_a) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_a}/remote-frame"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-a")],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let ticket_a = minted_a["ticket"].as_str().unwrap().to_owned();
    let nonce_a = minted_a["nonce"].as_str().unwrap().to_owned();
    let base_a = minted_a["base_url"].as_str().unwrap().to_owned();

    // Ticket A reads App A, cannot read App B, cannot traverse, cannot authenticate /api/.
    let (status, _, bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_a}/only-a.txt"),
        None,
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bytes.as_ref(), b"alpha");

    let (status, _, _) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_a}/only-b.txt"),
        None,
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    for escape in ["../etc/passwd", "%2e%2e/secret.txt", "..%5csecret.txt"] {
        let (status, headers, _) = send_raw(
            &h.state,
            Method::GET,
            &format!("{base_a}/{escape}"),
            None,
            &[],
            None,
        )
        .await;
        assert!(
            matches!(
                status,
                StatusCode::FORBIDDEN | StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND
            ),
            "path escape {escape} must be refused, got {status}"
        );
        if status != StatusCode::BAD_REQUEST {
            assert_sandboxed_headers(&headers);
        }
    }

    // Ticket is never a valid /api/ Bearer token.
    let (status, _, _) = send_json(
        &h.state,
        Method::GET,
        "/api/apps",
        Some(&ticket_a),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Renew enforces client + app binding; same client renews in-place with same ticket + nonce.
    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_a}/remote-frame"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-other")],
        Some(json!({ "ticket": ticket_a })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_b}/remote-frame"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-a")],
        Some(json!({ "ticket": ticket_a })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, renewed) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_a}/remote-frame"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-a")],
        Some(json!({ "ticket": ticket_a })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(renewed["ticket"].as_str(), Some(ticket_a.as_str()));
    assert_eq!(renewed["nonce"].as_str(), Some(nonce_a.as_str()));

    // Closing App A kills ticket A immediately for both serving and renewal.
    let (status, _, _) = send_json(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/{app_a}"),
        Some(OWNER_TOKEN),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_a}/only-a.txt"),
        None,
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_a}/remote-frame"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-a")],
        Some(json!({ "ticket": ticket_a })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Explicit revoke on App B kills its ticket immediately.
    let (_, _, minted_b) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_b}/remote-frame"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-b")],
        Some(json!({})),
    )
    .await;
    let ticket_b = minted_b["ticket"].as_str().unwrap().to_owned();
    let base_b = minted_b["base_url"].as_str().unwrap().to_owned();

    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_b}/remote-frame/revoke"),
        Some(OWNER_TOKEN),
        &[("x-codeterm-client-id", "phone-b")],
        Some(json!({ "ticket": ticket_b })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_b}/only-b.txt"),
        None,
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Log redaction never leaks the raw ticket.
    let raw_path = format!("{base_b}/only-b.txt");
    let redacted = redact_path_for_log(&raw_path);
    assert_eq!(redacted, "/app-frames/<redacted>");
    assert!(!redacted.contains(&ticket_b));
}

#[tokio::test]
async fn remote_frame_proxy_strips_cookies_and_confines_redirects_and_supports_peer_mint() {
    let h = setup();

    // Start a tiny loopback mock app server that checks inbound headers and emits hostile headers/redirects.
    let mock_router = Router::new()
        .route(
            "/check",
            get(|headers: HeaderMap| async move {
                let had_cookie = headers.contains_key(header::COOKIE);
                let had_auth = headers.contains_key(header::AUTHORIZATION);
                let mut resp = (
                    StatusCode::OK,
                    axum::Json(json!({
                        "had_cookie": had_cookie,
                        "had_auth": had_auth,
                    })),
                )
                    .into_response();
                let out = resp.headers_mut();
                out.insert(
                    header::SET_COOKIE,
                    HeaderValue::from_static("evil=1; Path=/"),
                );
                out.insert(
                    axum::http::HeaderName::from_static("clear-site-data"),
                    HeaderValue::from_static("\"storage\""),
                );
                out.insert(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static("default-src *"),
                );
                out.insert(
                    header::ACCESS_CONTROL_ALLOW_ORIGIN,
                    HeaderValue::from_static("https://evil.example"),
                );
                out.insert(
                    header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                    HeaderValue::from_static("true"),
                );
                resp
            }),
        )
        .route(
            "/redir-internal",
            get(|| async { (StatusCode::FOUND, [(header::LOCATION, "/next/step?ok=1")]) }),
        )
        .route(
            "/redir-external",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [(header::LOCATION, "https://evil.example/phish")],
                )
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_router).await;
    });

    let (status, _, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({
            "scope": { "kind": "general" },
            "title": "LocalUrlApp",
            "icon": "globe",
            "description": "Loopback mock app",
            "url": format!("http://127.0.0.1:{}", mock_addr.port())
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open url app failed: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_owned();

    let (status, _, minted) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/remote-frame"),
        Some(OWNER_TOKEN),
        &[],
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let ticket = minted["ticket"].as_str().unwrap();
    let base_url = minted["base_url"].as_str().unwrap();

    // Inbound Cookie + Authorization never reach upstream; outbound hostile headers are stripped.
    let (status, resp_headers, body_bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_url}/check"),
        Some(OWNER_TOKEN),
        &[
            ("cookie", "codeterm-web-token=secret-cookie"),
            ("origin", "null"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_sandboxed_headers(&resp_headers);
    assert!(resp_headers.get(header::SET_COOKIE).is_none());
    assert!(resp_headers.get("clear-site-data").is_none());
    assert_eq!(
        resp_headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("null")
    );
    let body: Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(body["had_cookie"], false);
    assert_eq!(body["had_auth"], false);

    // Root-absolute redirect stays confined inside /app-frames/<ticket>/...; external redirect is blocked.
    let (status, redir_headers, _) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_url}/redir-internal"),
        None,
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(
        redir_headers
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some(format!("/app-frames/{ticket}/next/step?ok=1").as_str())
    );

    let (status, ext_headers, _) = send_raw(
        &h.state,
        Method::GET,
        &format!("{base_url}/redir-external"),
        None,
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_sandboxed_headers(&ext_headers);
    assert!(ext_headers.get(header::LOCATION).is_none());

    // Paired Mesh peer (#6): mint succeeds for paired peer, fails for unpaired peer or bad entry.
    let (status, _, peer_minted) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/app_remote_1/remote-frame",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({ "peer_id": "remote-peer", "entry": "dist/index.html" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "peer mint failed: {peer_minted}");
    let peer_ticket = peer_minted["ticket"].as_str().unwrap();
    assert_eq!(
        peer_minted["url"].as_str(),
        Some(format!("/app-frames/{peer_ticket}/dist/index.html").as_str())
    );

    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/app_remote_1/remote-frame",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({ "peer_id": "unknown-peer" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/app_remote_1/remote-frame",
        Some(OWNER_TOKEN),
        &[],
        Some(json!({ "peer_id": "remote-peer", "entry": "../escape.html" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    server.abort();
}

#[test]
fn redirect_and_header_sanitizers_block_escape_vectors() {
    let ticket = "0".repeat(64);
    for bad in [
        "//evil.example/a",
        "https://evil.example/",
        "javascript:alert(1)",
        "/../api/apps",
        "../api/apps",
        "/foo\\bar",
        "/..%2f..%2fapi/apps",
        "/..%2F..%2Fapi/apps",
        "/..%5capi/apps",
        "/..#x",
        "..#x",
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(header::LOCATION, HeaderValue::from_str(bad).unwrap());
        assert!(
            !confine_redirect_location(&mut headers, &ticket),
            "expected unsafe redirect to be blocked: {bad}"
        );
        assert!(headers.get(header::LOCATION).is_none());
    }

    let mut ok = HeaderMap::new();
    ok.insert(
        header::LOCATION,
        HeaderValue::from_static("/dashboard?tab=1"),
    );
    assert!(confine_redirect_location(&mut ok, &ticket));
    assert_eq!(
        ok.get(header::LOCATION).unwrap(),
        format!("/app-frames/{ticket}/dashboard?tab=1").as_str()
    );

    let mut with_fragment = HeaderMap::new();
    with_fragment.insert(header::LOCATION, HeaderValue::from_static("/view#a:b"));
    assert!(confine_redirect_location(&mut with_fragment, &ticket));
    assert_eq!(
        with_fragment.get(header::LOCATION).unwrap(),
        format!("/app-frames/{ticket}/view#a:b").as_str()
    );

    let mut with_query_and_fragment = HeaderMap::new();
    with_query_and_fragment.insert(
        header::LOCATION,
        HeaderValue::from_static("/view?mode=1#a:b"),
    );
    assert!(confine_redirect_location(
        &mut with_query_and_fragment,
        &ticket
    ));
    assert_eq!(
        with_query_and_fragment.get(header::LOCATION).unwrap(),
        format!("/app-frames/{ticket}/view?mode=1#a:b").as_str()
    );

    let mut stripped = HeaderMap::new();
    stripped.insert(header::SET_COOKIE, HeaderValue::from_static("a=1"));
    stripped.insert(
        axum::http::HeaderName::from_static("clear-site-data"),
        HeaderValue::from_static("\"cookies\""),
    );
    stripped.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src *"),
    );
    stripped.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    strip_dangerous_upstream_headers(&mut stripped);
    assert!(stripped.is_empty());
}

#[tokio::test]
async fn loopback_ws_closes_immediately_on_remote_access_epoch_change_without_remote_fence() {
    use codeterm_service_core::{
        mesh::account_mesh::AccountPresence,
        service::workspace_apps::remote_frames::{RemoteFrameOwner, RemoteFrameTarget},
    };
    use futures_util::{SinkExt, StreamExt};
    use std::time::Duration;
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    let h = setup();
    {
        let mut mesh = h.state.mesh.lock();
        let mut account = mesh.account_state().clone();
        account.presence = AccountPresence::SignedIn {
            account_id: "acct-ws-test".into(),
        };
        mesh.apply_account_state(account);
    }
    let initial_epoch = h.state.mesh.lock().remote_access_epoch();
    assert!(initial_epoch.is_some());

    let issued = h
        .state
        .svc
        .workspace_apps()
        .remote_frames()
        .issue(
            RemoteFrameTarget::Local {
                app_id: "app_ws".into(),
            },
            RemoteFrameOwner {
                token_fp: "fp".into(),
                client_id: Some("phone-ws".into()),
                remote_access_epoch: initial_epoch,
            },
            None,
        )
        .unwrap();
    let active = h
        .state
        .svc
        .workspace_apps()
        .remote_frames()
        .validate_active(&issued.ticket, initial_epoch)
        .unwrap();

    let (client_io, bridge_client_io) = tokio::io::duplex(4096);
    let (bridge_upstream_io, upstream_io) = tokio::io::duplex(4096);
    let mut client_ws = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
    let bridge_client_ws =
        WebSocketStream::from_raw_socket(bridge_client_io, Role::Server, None).await;
    let bridge_upstream_ws =
        WebSocketStream::from_raw_socket(bridge_upstream_io, Role::Client, None).await;
    let mut upstream_ws = WebSocketStream::from_raw_socket(upstream_io, Role::Server, None).await;

    let pump = tokio::spawn(super::ws::pump_bridge(
        h.state.clone(),
        issued.ticket.clone(),
        active.expires_at,
        active.revoked,
        initial_epoch,
        None,
        None,
        bridge_client_ws,
        bridge_upstream_ws,
    ));

    // Prove frames flow bidirectionally before sign-out.
    client_ws.send(Message::Text("hello".into())).await.unwrap();
    let received = tokio::time::timeout(Duration::from_secs(1), upstream_ws.next())
        .await
        .expect("upstream frame deadline")
        .unwrap()
        .unwrap();
    assert_eq!(received, Message::Text("hello".into()));
    upstream_ws
        .send(Message::Text("world".into()))
        .await
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(1), client_ws.next())
        .await
        .expect("client frame deadline")
        .unwrap()
        .unwrap();
    assert_eq!(reply, Message::Text("world".into()));

    // Sign out while RemoteFence is None (matching loopback tailscale serve): WS must close immediately.
    {
        let mut mesh = h.state.mesh.lock();
        let mut account = mesh.account_state().clone();
        account.presence = AccountPresence::SignedOut;
        mesh.apply_account_state(account);
    }
    assert_ne!(h.state.mesh.lock().remote_access_epoch(), initial_epoch);

    tokio::time::timeout(Duration::from_secs(1), pump)
        .await
        .expect("ws bridge must close immediately on epoch change")
        .unwrap();
    let client_close = tokio::time::timeout(Duration::from_secs(1), client_ws.next())
        .await
        .expect("client close frame deadline");
    assert!(matches!(
        client_close,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));
}

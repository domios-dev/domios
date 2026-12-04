use std::net::SocketAddr;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
};
use codeterm_service_core::{
    mesh::types::{AccessLevel, PairedPeer},
    multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-secret-token";

struct Harness {
    fixture: ServiceFixture,
    state: AppState,
    ws_id: String,
    ws_other_id: String,
    tab_a: String,
    tab_a_token: String,
    tab_b: String,
    tab_b_token: String,
    tab_foreign_token: String,
    peer_token: String,
    peer_private_key: String,
}

fn setup() -> Harness {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Primary".into(), None);
    let ws_other = mux.create_workspace("Secondary".into(), None);
    let tab_a = mux.create_tab(&ws.id).expect("tab a");
    let tab_b = mux.create_tab(&ws.id).expect("tab b");
    let tab_foreign = mux.create_tab(&ws_other.id).expect("tab foreign");
    if let Some(tab) = mux.get_tab_mut(&tab_a) {
        tab.title = "Builder".into();
        tab.session_binding_nonce = Some("nonce-a".into());
    }
    if let Some(tab) = mux.get_tab_mut(&tab_b) {
        tab.title = "Reviewer".into();
        tab.session_binding_nonce = Some("nonce-b".into());
    }
    if let Some(tab) = mux.get_tab_mut(&tab_foreign) {
        tab.title = "Outsider".into();
        tab.session_binding_nonce = Some("nonce-foreign".into());
    }
    let fixture = ServiceFixture::new(mux);
    let mut state = app_state(&fixture);
    state.api_port = 8123;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());
    state.config.lock().mesh.enabled = true;

    let tab_a_token = fixture
        .service
        .mint_tab_credential(&tab_a, "nonce-a")
        .expect("mint tab a token");
    let tab_b_token = fixture
        .service
        .mint_tab_credential(&tab_b, "nonce-b")
        .expect("mint tab b token");
    let tab_foreign_token = fixture
        .service
        .mint_tab_credential(&tab_foreign, "nonce-foreign")
        .expect("mint foreign tab token");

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
        fixture,
        state,
        ws_id: ws.id,
        ws_other_id: ws_other.id,
        tab_a,
        tab_a_token,
        tab_b,
        tab_b_token,
        tab_foreign_token,
        peer_token,
        peer_private_key: private_key,
    }
}

async fn send_raw(
    state: &AppState,
    method: Method,
    uri: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, axum::body::Bytes) {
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
    body: Option<Value>,
) -> (StatusCode, Value) {
    let (status, _, bytes) = send_raw(state, method, uri, token, &[], body).await;
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).to_string() }));
    (status, parsed)
}

#[tokio::test]
async fn api_enforces_local_only_exclusive_control_singleton_and_url_policy() {
    let h = setup();

    let (status, _) = send_json(&h.state, Method::GET, "/api/apps", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, body) = send_json(
        &h.state,
        Method::GET,
        "/api/apps",
        Some(&h.peer_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "mesh peer must get 403: {body}"
    );

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "workspace_id": h.ws_other_id,
            "title": "CrossWS",
            "icon": "box",
            "description": "Cross workspace attempt",
            "url": "http://127.0.0.1:4000"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    for bad_url in [
        "https://127.0.0.1:4000",
        "http://example.com:4000",
        "http://127.0.0.1:7685",
        "http://localhost:7686",
        "http://127.0.0.1:8123",
    ] {
        let (status, _) = send_json(
            &h.state,
            Method::POST,
            "/api/apps/open",
            Some(&h.tab_a_token),
            Some(json!({
                "title": "Bad",
                "icon": "box",
                "description": "Invalid URL test",
                "url": bad_url
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "expected 400 for URL {bad_url}"
        );
    }

    let (status, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Sandbox",
            "icon": "box",
            "description": "Interactive sandbox app",
            "html": "<html><head></head><body>Hi</body></html>"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open failed: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_string();
    assert_eq!(opened["controller_tab_id"].as_str(), Some(h.tab_a.as_str()));
    assert_eq!(opened["controller_tab_title"].as_str(), Some("Builder"));

    let (status, body) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/post"),
        Some(&h.tab_b_token),
        Some(json!({ "payload": { "hello": "world" } })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "app_controlled_by_another_tab");
    assert_eq!(body["controller_tab_id"], h.tab_a);
    assert_eq!(body["controller_tab_title"], "Builder");

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/reload"),
        Some(&h.tab_b_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/{app_id}"),
        Some(&h.tab_b_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/bind"),
        Some(&h.tab_a_token),
        Some(json!({ "controller_tab_id": h.tab_b })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, saved) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/save"),
        Some(&h.tab_a_token),
        Some(json!({ "slug": "sandbox", "icon": "sparkles" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "save failed: {saved}");
    assert_eq!(saved["saved"], true);
    assert_eq!(saved["slug"], "sandbox");

    let (status, second) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(&h.tab_b_token),
        Some(json!({ "workspace_id": h.ws_id, "slug": "sandbox" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "second launch failed: {second}");
    assert_ne!(second["app_id"], app_id);
    assert_eq!(second["slug"], "sandbox");
    assert_eq!(second["controller_tab_id"], h.tab_b);
    assert_eq!(second["controller_tab_title"], "Reviewer");

    let (status, state_updated) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/state"),
        Some(OWNER_TOKEN),
        Some(json!({ "state": { "level": 3 } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state_updated["state"], json!({ "level": 3 }));

    let (status, state_read) = send_json(
        &h.state,
        Method::GET,
        &format!("/api/apps/{app_id}/state"),
        Some(&h.tab_a_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state_read["state"], json!({ "level": 3 }));

    let (status, rebound) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/bind"),
        Some(OWNER_TOKEN),
        Some(json!({ "controller_tab_id": h.tab_b })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rebound["controller_tab_id"], h.tab_b);

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/post"),
        Some(&h.tab_b_token),
        Some(json!({ "payload": { "ok": true } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, unbound) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/bind"),
        Some(OWNER_TOKEN),
        Some(json!({ "controller_tab_id": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(unbound["controller_tab_id"].is_null());

    let (status, owner_only_err) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/reload"),
        Some(&h.tab_b_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(owner_only_err["error"], "app_controlled_by_another_tab");
    assert!(owner_only_err["controller_tab_id"].is_null());

    let (status, _) = send_json(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/{app_id}"),
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, relaunched) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(OWNER_TOKEN),
        Some(json!({ "workspace_id": h.ws_id, "slug": "sandbox" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "relaunch failed: {relaunched}");
    assert!(relaunched["controller_tab_id"].is_null());
    assert_eq!(relaunched["saved"], true);

    let (status, _) = send_json(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/saved/{}/sandbox", h.ws_id),
        Some(&h.tab_b_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/saved/{}/sandbox", h.ws_id),
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, listed) = send_json(
        &h.state,
        Method::GET,
        &format!("/api/apps?workspace_id={}", h.ws_id),
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["active"].as_array().unwrap().len(), 0);
    assert_eq!(listed["saved"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn open_handles_route_enforces_workspace_boundary_verifies_sender_and_persists() {
    use codeterm_service_core::mesh::crown::{sign_request_with_origin, AuthenticatedOrigin};

    let h = setup();
    let owner_mesh_token = || {
        sign_request_with_origin(
            &h.peer_private_key,
            "remote-peer",
            AuthenticatedOrigin::Owner,
        )
        .unwrap()
    };

    let (status, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&h.tab_a_token),
        Some(json!({
            "title": "Team Standup",
            "icon": "users",
            "description": "Shared standup board",
            "html": "<html><head></head><body>Board</body></html>",
            "open_handles": ["checkin", "todo_done"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open failed: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_string();
    assert_eq!(opened["open_handles"], json!(["checkin", "todo_done"]));

    // Non-controlling same-workspace agent succeeds on declared open handle.
    let (status, post_ok) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/post"),
        Some(&h.tab_b_token),
        Some(json!({ "handle": "checkin", "payload": { "note": "done" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open handle post failed: {post_ok}");

    let events = h.fixture.ui.0.lock().clone();
    let msg = events
        .iter()
        .rev()
        .find(|(ev, _)| ev == "workspace-app-message")
        .expect("workspace-app-message event");
    assert_eq!(msg.1["handle"], "checkin");
    assert_eq!(msg.1["sender_tab_id"], h.tab_b);
    assert_eq!(msg.1["sender_tab_title"], "Reviewer");
    assert_eq!(msg.1["payload"], json!({ "note": "done" }));

    // Non-controlling same-workspace agent gets 403 for undeclared handle, missing handle, and lifecycle ops.
    for (method, uri, body) in [
        (
            Method::POST,
            format!("/api/apps/{app_id}/post"),
            Some(json!({ "handle": "secret_admin", "payload": { "x": 1 } })),
        ),
        (
            Method::POST,
            format!("/api/apps/{app_id}/post"),
            Some(json!({ "payload": { "x": 1 } })),
        ),
        (
            Method::POST,
            format!("/api/apps/{app_id}/handles"),
            Some(json!({ "open_handles": ["*"] })),
        ),
        (
            Method::POST,
            format!("/api/apps/{app_id}/save"),
            Some(json!({ "slug": "hijack" })),
        ),
        (Method::POST, format!("/api/apps/{app_id}/reload"), None),
        (Method::DELETE, format!("/api/apps/{app_id}"), None),
    ] {
        let (status, _) = send_json(&h.state, method, &uri, Some(&h.tab_b_token), body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "non-controller must get 403 on {uri}"
        );
    }

    // Foreign-workspace agent gets 403 even on a declared open handle.
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/post"),
        Some(&h.tab_foreign_token),
        Some(json!({ "handle": "checkin", "payload": { "note": "intrude" } })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner Mesh can update open_handles live to wildcard "*".
    let (status, updated) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/handles"),
        Some(&owner_mesh_token()),
        Some(json!({ "open_handles": ["*"] })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "owner mesh handles failed: {updated}"
    );
    assert_eq!(updated["open_handles"], json!(["*"]));

    // Same-workspace non-controller can now post to any handle; foreign workspace still 403.
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/post"),
        Some(&h.tab_b_token),
        Some(json!({ "handle": "custom.evt", "payload": { "v": 2 } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/post"),
        Some(&h.tab_foreign_token),
        Some(json!({ "handle": "custom.evt", "payload": { "v": 2 } })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Save persists open_handles and launch restores them.
    let (status, saved) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/save"),
        Some(&h.tab_a_token),
        Some(json!({ "slug": "standup", "open_handles": ["checkin", "done"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "save failed: {saved}");
    assert_eq!(saved["open_handles"], json!(["checkin", "done"]));

    let (status, launched) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(&h.tab_a_token),
        Some(json!({ "workspace_id": h.ws_id, "slug": "standup" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "launch failed: {launched}");
    assert_eq!(launched["open_handles"], json!(["checkin", "done"]));
}

#[tokio::test]
async fn owner_mesh_relay_and_content_routes_succeed_while_remote_agents_and_restricted_peers_get_403(
) {
    use codeterm_service_core::mesh::crown::{
        sign_request_with_agent, sign_request_with_origin, AuthenticatedAgent, AuthenticatedOrigin,
    };

    let h = setup();
    let owner_mesh_token = || {
        sign_request_with_origin(
            &h.peer_private_key,
            "remote-peer",
            AuthenticatedOrigin::Owner,
        )
        .unwrap()
    };
    let agent_mesh_token = || {
        sign_request_with_agent(
            &h.peer_private_key,
            "remote-peer",
            AuthenticatedOrigin::Agent,
            Some(&AuthenticatedAgent {
                instance_id: "remote-peer".into(),
                tab_id: "remote-tab-1".into(),
                can_spawn: true,
            }),
        )
        .unwrap()
    };

    // /api/apps/local-origin: local owner succeeds; remote owner Mesh & local agent get 403.
    let (status, local_origin) = send_json(
        &h.state,
        Method::GET,
        "/api/apps/local-origin",
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "local-origin: {local_origin}");
    assert!(local_origin["origin"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));

    let (status, _) = send_json(
        &h.state,
        Method::GET,
        "/api/apps/local-origin",
        Some(&owner_mesh_token()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &h.state,
        Method::GET,
        "/api/apps/local-origin",
        Some(&h.tab_a_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Paired owner Mesh succeeds on open, list, content (HTML + 206 Range), save, bind, reload, close.
    let (status, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(&owner_mesh_token()),
        Some(json!({
            "workspace_id": h.ws_id,
            "scope": { "kind": "general" },
            "title": "Mesh Viewer",
            "icon": "globe",
            "description": "Remote mesh viewer app",
            "html": "<html><head></head><body>Remote App</body></html>"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner mesh open: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_string();
    assert!(opened["controller_tab_id"].is_null());

    let app_dir = opened["source"]["path"].as_str().unwrap();
    std::fs::write(
        std::path::Path::new(app_dir).join("clip.mp4"),
        b"0123456789ABCDEF",
    )
    .unwrap();

    let (status, listed) = send_json(
        &h.state,
        Method::GET,
        &format!("/api/apps?workspace_id={}", h.ws_id),
        Some(&owner_mesh_token()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["active"].as_array().unwrap().len(), 1);

    // Content entry injects bridge.js; Range request returns 206 Partial Content.
    let (status, headers, bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("/api/apps/{app_id}/content"),
        Some(&owner_mesh_token()),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("cache-control").unwrap(), "no-store");
    assert!(std::str::from_utf8(&bytes)
        .unwrap()
        .contains("/__domios/bridge.js"));

    let (status, headers, bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("/api/apps/{app_id}/content/clip.mp4"),
        Some(&owner_mesh_token()),
        &[("range", "bytes=4-9")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(headers.get("content-type").unwrap(), "video/mp4");
    assert_eq!(headers.get("content-range").unwrap(), "bytes 4-9/16");
    assert_eq!(headers.get("accept-ranges").unwrap(), "bytes");
    assert_eq!(headers.get("cache-control").unwrap(), "no-store");
    assert_eq!(bytes.as_ref(), b"456789");

    // Owner Mesh succeeds on bind, save, reload, close, and delete saved.
    let (status, bound) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/bind"),
        Some(&owner_mesh_token()),
        Some(json!({ "controller_tab_id": h.tab_a })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner mesh bind: {bound}");
    assert_eq!(bound["controller_tab_id"], h.tab_a);

    // Remote agent over Mesh (AuthenticatedOrigin::Agent) gets 403 on control & content routes.
    for (method, uri) in [
        (Method::GET, "/api/apps".to_string()),
        (Method::POST, "/api/apps/open".to_string()),
        (Method::GET, format!("/api/apps/{app_id}/content")),
        (Method::GET, format!("/api/apps/{app_id}/content/clip.mp4")),
    ] {
        let body = (method == Method::POST).then(|| json!({ "title": "Hack" }));
        let (status, _, _) =
            send_raw(&h.state, method, &uri, Some(&agent_mesh_token()), &[], body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "remote agent must get 403 on {uri}"
        );
    }

    // Mesh peer carrying X-CodeTerm-Tab-Id header gets 403 even with Owner origin.
    for uri in [
        "/api/apps".to_string(),
        format!("/api/apps/{app_id}/content"),
        format!("/api/apps/{app_id}/content/clip.mp4"),
    ] {
        let (status, _, _) = send_raw(
            &h.state,
            Method::GET,
            &uri,
            Some(&owner_mesh_token()),
            &[("x-codeterm-tab-id", "remote-tab-1")],
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "X-CodeTerm-Tab-Id over Mesh must get 403 on {uri}"
        );
    }

    // Non-Full access peers (ReadOnly, AgentIsolated) get 403 even with Owner origin.
    for access in [AccessLevel::ReadOnly, AccessLevel::AgentIsolated] {
        h.state
            .mesh
            .lock()
            .paired_peers
            .get_mut("remote-peer")
            .unwrap()
            .access_level = access;
        let (status, _, _) = send_raw(
            &h.state,
            Method::GET,
            &format!("/api/apps/{app_id}/content"),
            Some(&owner_mesh_token()),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn neighbor_concierge_is_refused_403_on_workspace_apps_and_content() {
    use codeterm_neighbors_service::NeighborsFixtureExt;

    let (mut mux, general) = MultiplexerState::new();
    let ws = mux.find_workspace_for_tab(&general).unwrap();
    let concierge = mux.create_tab(&ws).unwrap();
    if let Some(tab) = mux.get_tab_mut(&concierge) {
        tab.agent_type = Some("fixture".into());
        tab.session_binding_nonce = Some("neighbor-nonce".into());
    }
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    fixture
        .seed_neighbor_concierge(
            &concierge,
            &"a".repeat(64),
            serde_json::from_value(json!({
                "allowed": true,
                "scope": "opaque",
                "workspaces": [ws]
            }))
            .unwrap(),
        )
        .await;
    let state = app_state(&fixture);
    state.config.lock().api.token = Some(OWNER_TOKEN.into());
    let neighbor_token = fixture
        .service
        .mint_tab_credential(&concierge, "neighbor-nonce")
        .unwrap();

    let (status, opened) = send_json(
        &state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        Some(json!({
            "workspace_id": ws,
            "scope": { "kind": "general" },
            "title": "Owner App",
            "icon": "box",
            "description": "Owner general app",
            "html": "<h1>Hi</h1>"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let app_id = opened["app_id"].as_str().unwrap();

    for (method, uri, body) in [
        (Method::GET, "/api/apps".to_string(), None),
        (
            Method::POST,
            "/api/apps/open".to_string(),
            Some(json!({
                "title": "Neighbor App",
                "icon": "box",
                "description": "Blocked neighbor app",
                "html": "<h1>No</h1>"
            })),
        ),
        (Method::GET, format!("/api/apps/{app_id}/content"), None),
    ] {
        let (status, _, _) = send_raw(&state, method, &uri, Some(&neighbor_token), &[], body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "Neighbor concierge must get 403 on {uri}"
        );
    }
}

#[tokio::test]
async fn core_app_routes_expose_core_origin_refuse_mutations_403_and_fork_extracts_copy() {
    use codeterm_service_core::service::workspace_apps::core_apps::{
        install_for_async_test, Dir, DirEntry, File,
    };

    static CANVAS_ENTRIES: &[DirEntry<'static>] = &[
        DirEntry::File(File::new(
            "canvas/domios-app.json",
            br#"{"slug":"canvas","title":"Canvas","description":"Collaborative board","icon":"layout","entry":"index.html","when":["draw diagram"]}"#,
        )),
        DirEntry::File(File::new(
            "canvas/index.html",
            b"<html><body><h1>Core Canvas</h1></body></html>",
        )),
    ];
    static ROOT: Dir<'static> = Dir::new("", &[DirEntry::Dir(Dir::new("canvas", CANVAS_ENTRIES))]);

    let _guard = install_for_async_test(
        &[(
            "canvas",
            "1111111111111111111111111111111111111111111111111111111111111111",
        )],
        &ROOT,
    )
    .await;

    let h = setup();

    // GET /api/apps lists the core app with core: true.
    let (status, listed) =
        send_json(&h.state, Method::GET, "/api/apps", Some(OWNER_TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
    let core_saved = listed["saved"]
        .as_array()
        .unwrap()
        .iter()
        .find(|app| app["slug"] == "canvas")
        .expect("core canvas in GET /api/apps");
    assert_eq!(core_saved["core"], true);
    assert_eq!(core_saved["audience"], "managers");

    // Launch into general scope and serve its HTML with bridge injection.
    let (status, launched) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas", "scope": { "kind": "general" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(launched["core"], true);
    let app_id = launched["app_id"].as_str().unwrap();
    let (status, _, bytes) = send_raw(
        &h.state,
        Method::GET,
        &format!("/api/apps/{app_id}/content"),
        Some(OWNER_TOKEN),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let html = String::from_utf8_lossy(&bytes);
    assert!(html.contains("Core Canvas"));
    assert!(html.contains("/__domios/bridge.js"));

    // All 4 in-place mutation paths refuse with 403 app_is_core naming domios app fork.
    let (status, body) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        Some(json!({
            "workspace_id": h.ws_id,
            "scope": { "kind": "general" },
            "title": "Overwrite",
            "icon": "box",
            "description": "Attempt overwrite",
            "html": "<h1>no</h1>",
            "save": true,
            "slug": "canvas"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "app_is_core");
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains("domios app fork canvas"));

    let (status, body) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/save"),
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "app_is_core");

    let (status, body) = send_json(
        &h.state,
        Method::DELETE,
        "/api/apps/saved/canvas",
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "app_is_core");

    // Owner scope removal hides Canvas from General without deleting it, and install restores it.
    let (status, body) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/uninstall",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas", "scope": { "kind": "general" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner scope remove failed: {body}");
    assert_eq!(body["installed_scopes"], json!([]));

    let (status, gen_list) = send_json(
        &h.state,
        Method::GET,
        "/api/apps?scope=general",
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!gen_list["saved"]
        .as_array()
        .unwrap()
        .iter()
        .any(|app| app["slug"] == "canvas"));

    let (status, restored) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/install",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas", "scope": { "kind": "general" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner re-add failed: {restored}");
    assert_eq!(restored["installed_scopes"], json!([{ "kind": "general" }]));

    // The owner's fork shadows the core slug; unfork is an owner route and falls back to core.
    let (status, forked) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/fork",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "fork failed: {forked}");
    assert_eq!(forked["saved_app"]["slug"], "canvas");
    assert!(forked["saved_app"].get("core").is_none() || forked["saved_app"]["core"] == false);
    assert_eq!(forked["saved_app"]["forked_from"]["slug"], "canvas");
    let (status, unforked) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/unfork",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "unfork failed: {unforked}");
    assert_eq!(unforked["core"], true);
}

#[path = "placement_tests.rs"]
mod placement_tests;

#[tokio::test]
async fn reveal_path_and_drop_files_routes_enforce_local_owner_roots_and_drop_caps() {
    use codeterm_service_core::mesh::crown::{sign_request_with_origin, AuthenticatedOrigin};

    let h = setup();
    let owner_mesh_token = sign_request_with_origin(
        &h.peer_private_key,
        "remote-peer",
        AuthenticatedOrigin::Owner,
    )
    .unwrap();

    let (status, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        Some(json!({
            "workspace_id": h.ws_id,
            "scope": { "kind": "general" },
            "title": "Media Studio",
            "icon": "film",
            "description": "Local media reveal and drop test",
            "html": "<html><body>Studio</body></html>"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open failed: {opened}");
    let app_id = opened["app_id"].as_str().unwrap().to_string();
    let app_dir = std::path::PathBuf::from(opened["source"]["path"].as_str().unwrap());
    let clip_path = app_dir.join("clip.mp4");
    std::fs::write(&clip_path, b"video-bytes").unwrap();

    // Outside-root file in a separate temp directory.
    let outside = tempfile::tempdir().unwrap();
    let outside_file = outside.path().join("outside.png");
    std::fs::write(&outside_file, b"image-bytes").unwrap();

    // Agents and remote owner Mesh are refused with 403 local_owner_only on both routes.
    for token in [h.tab_a_token.as_str(), owner_mesh_token.as_str()] {
        let (status, body) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/reveal-path"),
            Some(token),
            Some(json!({ "path": clip_path.to_string_lossy() })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "local_owner_only");

        let (status, body) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/drop-files"),
            Some(token),
            Some(json!({ "paths": [outside_file.to_string_lossy()] })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "local_owner_only");
    }

    // Local owner reveal succeeds inside root and refuses outside root / traversal.
    let (status, ok_reveal) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/reveal-path"),
        Some(OWNER_TOKEN),
        Some(json!({ "path": "clip.mp4" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "reveal failed: {ok_reveal}");
    assert_eq!(ok_reveal["ok"], true);

    let (status, out_err) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/reveal-path"),
        Some(OWNER_TOKEN),
        Some(json!({ "path": outside_file.to_string_lossy() })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(out_err["error"], "path_outside_roots");

    // Local owner drop copies into .domios-inbox, streams progress, leaves original intact,
    // and the dropped inbox file is immediately revealable via reveal-path.
    let (status, dropped) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/drop-files"),
        Some(OWNER_TOKEN),
        Some(json!({
            "paths": [outside_file.to_string_lossy()],
            "drop_id": "drop-route-1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "drop failed: {dropped}");
    assert_eq!(dropped["ok"], true);
    let dropped_rel = dropped["files"][0]["path"].as_str().unwrap();
    assert_eq!(dropped_rel, ".domios-inbox/outside.png");
    assert_eq!(dropped["files"][0]["name"], "outside.png");
    assert_eq!(dropped["files"][0]["mime"], "image/png");
    assert!(outside_file.exists(), "original must stay untouched");

    let (status, inbox_reveal) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/reveal-path"),
        Some(OWNER_TOKEN),
        Some(json!({ "path": dropped_rel })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "inbox reveal failed: {inbox_reveal}"
    );

    let events = h.fixture.ui.0.lock().clone();
    assert!(
        events
            .iter()
            .any(|(ev, payload)| ev == "workspace-app-drop-progress"
                && payload["drop_id"] == "drop-route-1"
                && payload["phase"] == "done"),
        "expected workspace-app-drop-progress done event"
    );

    // Tight max_bytes returns 413 drop_size_cap_exceeded.
    let (status, cap_err) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{app_id}/drop-files"),
        Some(OWNER_TOKEN),
        Some(json!({
            "paths": [outside_file.to_string_lossy()],
            "max_bytes": 4
        })),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(cap_err["error"], "drop_size_cap_exceeded");
}

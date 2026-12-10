use std::fs;
use std::net::SocketAddr;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use base64::Engine as _;
use codeterm_service_core::{
    mesh::crown::{sign_request_with_origin, AuthenticatedOrigin},
    mesh::types::{AccessLevel, PairedPeer},
    multiplexer::state::MultiplexerState,
    service::{
        team_template_start::{ConsentActor, ConsentLedger},
        test_fixture::ServiceFixture,
    },
};
use codeterm_types::plan::{ExecutionIntent, ExecutionSandboxPolicy};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-dompl-token";

struct Harness {
    _ws_dir: tempfile::TempDir,
    fixture: ServiceFixture,
    state: AppState,
    tab_a_id: String,
    tab_a_token: String,
    confined_tab_token: String,
    peer_private_key: String,
    peer_readonly_private_key: String,
}

fn setup() -> Harness {
    let ws_dir = tempfile::tempdir().unwrap();
    let mut mux = MultiplexerState::empty();
    let general = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&general.id, true);
    let ws = mux.create_workspace(
        "Studio".into(),
        Some(ws_dir.path().to_string_lossy().into_owned()),
    );
    let tab_a = mux.create_tab(&ws.id).expect("tab a");
    if let Some(tab) = mux.get_tab_mut(&tab_a) {
        tab.title = "AgentA".into();
        tab.session_binding_nonce = Some("nonce-a".into());
    }
    let confined_tab = mux.create_tab(&ws.id).expect("confined tab");
    if let Some(tab) = mux.get_tab_mut(&confined_tab) {
        tab.title = "Confined".into();
        tab.session_binding_nonce = Some("nonce-confined".into());
        tab.restorable_launch.execution_sandbox = Some(ExecutionSandboxPolicy {
            intent: ExecutionIntent::ReadOnly,
            cwd: ws_dir.path().to_string_lossy().into_owned(),
            launch_args: Vec::new(),
            runtime_mode: None,
            writable_roots: Vec::new(),
            environment: Default::default(),
        });
    }
    let fixture = ServiceFixture::new(mux);
    let mut state = app_state(&fixture);
    state.api_port = 8125;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());
    state.config.lock().mesh.enabled = true;

    let tab_a_token = fixture
        .service
        .mint_tab_credential(&tab_a, "nonce-a")
        .expect("mint tab token");
    let confined_tab_token = fixture
        .service
        .mint_tab_credential(&confined_tab, "nonce-confined")
        .expect("mint confined tab token");

    let (peer_private_key, public_key) =
        codeterm_service_core::mesh::crown::generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: "peer-owner".into(),
        instance_name: "peer-owner".into(),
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

    let (peer_readonly_private_key, ro_public_key) =
        codeterm_service_core::mesh::crown::generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: "peer-readonly".into(),
        instance_name: "peer-readonly".into(),
        addresses: vec![],
        api_port: 7685,
        public_key: ro_public_key,
        paired_at: "now".into(),
        last_seen: None,
        online: true,
        is_primary: false,
        access_level: AccessLevel::ReadOnly,
        domios_version: None,
        domios_build: None,
        web_ui: None,
        relay_protocol_version: codeterm_service_core::mesh::types::RELAY_PROTOCOL_VERSION,
        consecutive_misses: 0,
        last_active_ms: None,
    });

    Harness {
        _ws_dir: ws_dir,
        fixture,
        state,
        tab_a_id: tab_a,
        tab_a_token,
        confined_tab_token,
        peer_private_key,
        peer_readonly_private_key,
    }
}

async fn send_request(
    state: &AppState,
    method: Method,
    uri: &str,
    token: &str,
    content_type: Option<&str>,
    body: Vec<u8>,
) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let app = create_router(state.clone());
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"));
    if let Some(ct) = content_type {
        builder = builder.header(header::CONTENT_TYPE, ct);
    }
    let mut req = builder.body(Body::from(body)).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 49152))));
    let resp = app.oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    (status, headers, bytes)
}

#[tokio::test]
async fn rest_dompl_export_preview_agent_refusal_and_mesh_owner_consent_round_trip() {
    let h = setup();
    let plugin_dir = h.fixture.temp.path().join("plugins").join("rest-demo");
    fs::create_dir_all(&plugin_dir).unwrap();
    fs::write(
        plugin_dir.join("plugin.json"),
        r#"{
          "id": "rest-demo",
          "version": "0.2.0",
          "displayName": "REST Demo Plugin",
          "description": "Exported over REST",
          "hostApi": 2,
          "hostIoJobs": true,
          "capabilities": { "agentProvider": false },
          "permissions": { "agent_commands": true, "network": { "allow": ["api.example.com"] } },
          "agentVerbs": ["echo"],
          "entry": "plugin.js"
        }"#,
    )
    .unwrap();
    fs::write(
        plugin_dir.join("plugin.js"),
        r#"module.exports.default = { onAgentCommand() { return { result: "ok" }; } };"#,
    )
    .unwrap();
    fs::write(
        plugin_dir.join("SKILL.md"),
        format!(
            "# REST Demo\nEcho helper ({}).\n",
            uuid::Uuid::new_v4().simple()
        ),
    )
    .unwrap();

    // 1. Download binary .dompl via GET /api/plugins/{id}/export
    let (status, headers, archive_bytes) = send_request(
        &h.state,
        Method::GET,
        "/api/plugins/rest-demo/export",
        OWNER_TOKEN,
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&archive_bytes)
    );
    assert_eq!(
        headers
            .get(header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok()),
        Some("attachment; filename=\"rest-demo.dompl\"")
    );
    assert!(headers.contains_key("x-domios-content-hash"));
    assert!(headers.contains_key("x-domios-file-hash"));

    // Remove installed copy before testing import.
    fs::remove_dir_all(&plugin_dir).unwrap();

    // 2. Tampered / non-zip bytes -> 422 invalid_package
    let (status, _, err_body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import/preview",
        OWNER_TOKEN,
        Some("application/octet-stream"),
        b"not-a-dompl".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let err_json: Value = serde_json::from_slice(&err_body).unwrap();
    assert_eq!(err_json["error"], "invalid_package");

    let encoded = base64::engine::general_purpose::STANDARD.encode(&archive_bytes);

    // 3. Unconfined local agent preview issues decision_id; without decision_id refuses 403
    //    consent_required; with decision_id succeeds and records agent tab as consent actor.
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import/preview",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let agent_preview: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(agent_preview["id"], "rest-demo");
    assert_eq!(agent_preview["consent"]["required"], true);
    let agent_decision_id = agent_preview["consent"]["decision_id"]
        .as_str()
        .expect("unconfined local agent decision_id")
        .to_string();
    let content_hash = agent_preview["content_hash"]
        .as_str()
        .expect("content_hash")
        .to_string();
    let consent_id = format!("dompl:{content_hash}");

    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let err: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err["error"], "consent_required");

    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({
            "archive_base64": encoded,
            "decision_id": agent_decision_id,
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert!(plugin_dir.join("plugin.json").is_file());
    let isolated_ledger =
        ConsentLedger::persistent(h.fixture.service.data_dir().join("team-template-consent"));
    assert_eq!(
        isolated_ledger.accepted_actor(&consent_id),
        Some(ConsentActor::AgentTab {
            tab_id: h.tab_a_id.clone(),
        })
    );
    fs::remove_dir_all(&plugin_dir).unwrap();

    // 4. Confined local tab gets no decision_id and is refused 403 forbidden; non-Full mesh peer is refused 403.
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import/preview",
        &h.confined_tab_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let confined_preview: Value = serde_json::from_slice(&body).unwrap();
    assert!(confined_preview["consent"]["decision_id"].is_null());

    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import",
        &h.confined_tab_token,
        Some("application/json"),
        serde_json::to_vec(&json!({
            "archive_base64": encoded,
            "decision_id": agent_decision_id,
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let err: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err["error"], "forbidden");
    assert!(err["message"].as_str().unwrap_or("").contains("confined"));

    let ro_mesh_token = sign_request_with_origin(
        &h.peer_readonly_private_key,
        "peer-readonly",
        AuthenticatedOrigin::Owner,
    )
    .unwrap();
    let (status, _, _) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import",
        &ro_mesh_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 5. Signed Full-access Owner Mesh peer preview -> refuse without decision_id -> confirm with decision_id.
    let mesh_token = sign_request_with_origin(
        &h.peer_private_key,
        "peer-owner",
        AuthenticatedOrigin::Owner,
    )
    .unwrap();
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import/preview",
        &mesh_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let mesh_preview: Value = serde_json::from_slice(&body).unwrap();
    let decision_id = mesh_preview["consent"]["decision_id"]
        .as_str()
        .expect("mesh owner decision_id");

    // Owner without decision_id refuses once.
    let (status, _, _) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import",
        &mesh_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner with decision_id installs cleanly and records Owner actor.
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/plugins/import",
        &mesh_token,
        Some("application/json"),
        serde_json::to_vec(&json!({
            "archive_base64": encoded,
            "decision_id": decision_id,
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let imported: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(imported["id"], "rest-demo");
    assert_eq!(imported["version"], "0.2.0");
    assert!(plugin_dir.join("plugin.json").is_file());
    assert_eq!(
        isolated_ledger.accepted_actor(&consent_id),
        Some(ConsentActor::Owner)
    );
}

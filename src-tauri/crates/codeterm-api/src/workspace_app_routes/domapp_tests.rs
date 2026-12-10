use std::collections::BTreeMap;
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
    service::team_template_start::{ConsentActor, ConsentLedger},
    service::test_fixture::ServiceFixture,
    service::workspace_apps::{
        domapp::format::pack_domapp, AppBackendSpec, AppScope, DomappManifest,
        OpenWorkspaceAppRequest, DOMAPP_FORMAT_VERSION, WORKSPACE_APP_PROTOCOL_VERSION,
    },
};
use codeterm_types::plan::{ExecutionIntent, ExecutionSandboxPolicy};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-domapp-token";

struct Harness {
    _ws_dir: tempfile::TempDir,
    fixture: ServiceFixture,
    state: AppState,
    ws_id: String,
    tab_a_id: String,
    tab_a_token: String,
    confined_tab_token: String,
    peer_private_key: String,
    peer_readonly_private_key: String,
}

fn setup() -> Harness {
    let ws_dir = tempfile::tempdir().unwrap();
    let mut mux = MultiplexerState::empty();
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
    fixture.install_seeded_storage_desk();
    let mut state = app_state(&fixture);
    state.api_port = 8124;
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
        ws_id: ws.id,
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
async fn rest_export_download_multipart_preview_and_consent_gated_import_round_trip() {
    let h = setup();
    let app_dir = tempfile::tempdir().unwrap();
    fs::write(app_dir.path().join("index.html"), b"<h1>REST App</h1>").unwrap();
    fs::write(app_dir.path().join("SKILL.md"), b"# Rest App").unwrap();
    fs::write(app_dir.path().join(".env"), b"API_KEY=leaked").unwrap();

    h.fixture
        .service
        .workspace_apps()
        .open(
            &h.fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(h.ws_id.clone()),
                scope: Some(AppScope::General),
                title: Some("REST App".into()),
                description: Some("Exported over REST".into()),
                icon: Some("box".into()),
                dir: Some(app_dir.path().to_string_lossy().into_owned()),
                save: true,
                slug: Some("rest-app".into()),
                ..Default::default()
            },
            0,
        )
        .expect("create saved app");

    // 1. Download .domapp via GET /api/apps/saved/{slug}/export
    let (status, headers, archive_bytes) = send_request(
        &h.state,
        Method::GET,
        "/api/apps/saved/rest-app/export",
        OWNER_TOKEN,
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok()),
        Some("attachment; filename=\"rest-app.domapp\"")
    );
    assert!(headers.contains_key("x-domios-content-hash"));
    assert!(headers.contains_key("x-domios-file-hash"));

    // 2. Preview via multipart/form-data upload
    let boundary = "domapp-test-boundary";
    let mut mp_body = Vec::new();
    mp_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"rest-app.domapp\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    mp_body.extend_from_slice(&archive_bytes);
    mp_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import/preview",
        OWNER_TOKEN,
        Some(&format!("multipart/form-data; boundary={boundary}")),
        mp_body,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let preview: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(preview["slug"], "rest-app");
    assert_eq!(preview["resolved_slug"], "rest-app-2");
    assert_eq!(preview["slug_collision"], true);
    assert_eq!(preview["has_skill_md"], true);
    assert_eq!(preview["skill_md_preview"], "# Rest App");
    assert_eq!(preview["consent"]["required"], false);

    // 3. Invalid bytes -> 422 invalid_package
    let (status, _, err_body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import/preview",
        OWNER_TOKEN,
        Some("application/octet-stream"),
        b"not-a-zip".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let err_json: Value = serde_json::from_slice(&err_body).unwrap();
    assert_eq!(err_json["error"], "invalid_package");

    // 4. Executable .domapp (has backend command) allows local unconfined agent + owner
    //    confirmation while refusing confined tabs and non-Full mesh peers.
    let (exec_pkg, exec_bytes) = pack_domapp(
        DomappManifest {
            format: DOMAPP_FORMAT_VERSION.into(),
            slug: "exec-rest-app".into(),
            title: "Exec App".into(),
            icon: "cpu".into(),
            description: "Runs a backend".into(),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            entry: "index.html".into(),
            open_handles: Vec::new(),
            opens: Vec::new(),
            embeds: Vec::new(),
            backend: Some(AppBackendSpec {
                command: "node".into(),
                args: vec!["server.mjs".into()],
                cwd: Some(".".into()),
                env: BTreeMap::new(),
                mount: "/api".into(),
                health_path: None,
                startup_timeout_ms: None,
            }),
            setup: None,
            secrets: Vec::new(),
            when: Vec::new(),
            cli: None,
            skill: None,
            audience: None,
            forked_from: None,
            content_hash: String::new(),
            exported_by: "1.24.0".into(),
        },
        vec![(
            "index.html".into(),
            format!("<h1>Exec {}</h1>", uuid::Uuid::new_v4().simple()).into_bytes(),
        )],
        None,
    )
    .unwrap();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&exec_bytes);
    let exec_consent_id = format!("domapp:{}", exec_pkg.manifest.content_hash);

    // Local agent import without decision_id -> 403 consent_required
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let err: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err["error"], "consent_required");
    assert_eq!(err["reasons"], json!(["new_grants"]));

    // Local unconfined agent preview + confirm -> 200 OK and records agent tab actor
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import/preview",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let agent_preview: Value = serde_json::from_slice(&body).unwrap();
    let agent_decision_id = agent_preview["consent"]["decision_id"]
        .as_str()
        .expect("unconfined local agent decision_id")
        .to_string();

    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({
            "archive_base64": encoded,
            "slug": "exec-agent-app",
            "decision_id": agent_decision_id,
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let agent_imported: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(agent_imported["slug"], "exec-agent-app");
    let isolated_ledger =
        ConsentLedger::persistent(h.fixture.service.data_dir().join("team-template-consent"));
    assert_eq!(
        isolated_ledger.accepted_actor(&exec_consent_id),
        Some(ConsentActor::AgentTab {
            tab_id: h.tab_a_id.clone(),
        })
    );

    // Confined local tab gets no decision_id and is refused 403 forbidden
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import/preview",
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
        "/api/apps/import",
        &h.confined_tab_token,
        Some("application/json"),
        serde_json::to_vec(&json!({
            "archive_base64": encoded,
            "slug": "exec-confined-app",
            "decision_id": agent_decision_id,
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let err: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(err["error"], "forbidden");
    assert!(err["message"].as_str().unwrap_or("").contains("confined"));

    // Non-Full mesh peer is refused 403
    let ro_mesh_token = sign_request_with_origin(
        &h.peer_readonly_private_key,
        "peer-readonly",
        AuthenticatedOrigin::Owner,
    )
    .unwrap();
    let (status, _, _) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import",
        &ro_mesh_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "archive_base64": encoded })).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner Mesh preview + confirm -> 200 OK and records Owner actor
    let mesh_token = sign_request_with_origin(
        &h.peer_private_key,
        "peer-owner",
        AuthenticatedOrigin::Owner,
    )
    .unwrap();
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import/preview",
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

    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/import",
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
    assert_eq!(imported["slug"], "exec-rest-app");
    assert!(imported["saved_app"]["imported_from"]["file_hash"].is_string());
    assert_eq!(
        imported["saved_app"]["imported_from"]["exported_by"],
        "1.24.0"
    );
    assert_eq!(
        isolated_ledger.accepted_actor(&exec_consent_id),
        Some(ConsentActor::Owner)
    );

    // 5. GET /api/apps/saved/{slug}/docs (from COD-3377) serves SKILL.md when present and 404s with a one-sentence error when absent.
    let (status, _, body) = send_request(
        &h.state,
        Method::GET,
        "/api/apps/saved/rest-app/docs",
        OWNER_TOKEN,
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let docs_present: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(docs_present["slug"], "rest-app");
    assert_eq!(docs_present["content"], "# Rest App");

    let (status, _, body) = send_request(
        &h.state,
        Method::GET,
        "/api/apps/saved/exec-rest-app/docs",
        OWNER_TOKEN,
        None,
        Vec::new(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let docs_missing: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(docs_missing["error"], "not_found");
    assert!(docs_missing["message"]
        .as_str()
        .unwrap()
        .contains("SKILL.md"));
}

#[tokio::test]
async fn open_with_save_or_backend_and_save_route_refuse_confined_and_non_full_tabs() {
    use codeterm_types::pty::RemoteOwnership;

    let h = setup();
    let isolated_tab = {
        let mut mux = h.fixture.service.mux.write();
        let id = mux.create_tab(&h.ws_id).expect("isolated tab");
        if let Some(tab) = mux.get_tab_mut(&id) {
            tab.title = "Isolated".into();
            tab.session_binding_nonce = Some("nonce-iso".into());
            tab.ownership = Some(RemoteOwnership {
                controller_title: "Remote".into(),
                controller_tab_id: Some("remote-tab".into()),
                peer_id: "peer-readonly".into(),
                peer_name: "peer-readonly".into(),
                team: None,
            });
            tab.remote_origin_peer_id = Some("peer-readonly".into());
        }
        id
    };
    let isolated_token = h
        .fixture
        .service
        .mint_tab_credential(&isolated_tab, "nonce-iso")
        .expect("mint isolated tab token");

    // Ephemeral open (save=false, backend=None) succeeds, then POST /api/apps/{id}/save is refused 403.
    let mut ephemeral_apps = Vec::new();
    for (token, expected) in [
        (&h.confined_tab_token, "confined"),
        (&isolated_token, "Full access"),
    ] {
        let (status, _, body) = send_request(
            &h.state,
            Method::POST,
            "/api/apps/open",
            token,
            Some("application/json"),
            serde_json::to_vec(&json!({
                "title": "Ephemeral",
                "icon": "box",
                "description": "Ephemeral static view",
                "html": "<html><body>Hi</body></html>"
            }))
            .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let opened: Value = serde_json::from_slice(&body).unwrap();
        let app_id = opened["app_id"].as_str().unwrap().to_string();
        ephemeral_apps.push(app_id.clone());

        // POST /api/apps/open with save: true -> 403 forbidden.
        let (status, _, body) = send_request(
            &h.state,
            Method::POST,
            "/api/apps/open",
            token,
            Some("application/json"),
            serde_json::to_vec(&json!({
                "title": "SavedAttempt",
                "icon": "box",
                "description": "Blocked save",
                "html": "<html><body>No</body></html>",
                "save": true,
                "slug": "blocked-save"
            }))
            .unwrap(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{}",
            String::from_utf8_lossy(&body)
        );
        let err: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(err["error"], "forbidden");
        assert!(
            err["message"].as_str().unwrap_or("").contains(expected),
            "{err}"
        );

        // POST /api/apps/open with backend -> 403 forbidden.
        let (status, _, body) = send_request(
            &h.state,
            Method::POST,
            "/api/apps/open",
            token,
            Some("application/json"),
            serde_json::to_vec(&json!({
                "title": "BackendAttempt",
                "icon": "box",
                "description": "Blocked backend",
                "html": "<html><body>No</body></html>",
                "backend": { "command": "node", "args": ["server.mjs"], "mount": "/api" }
            }))
            .unwrap(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{}",
            String::from_utf8_lossy(&body)
        );
        let err: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(err["error"], "forbidden");
        assert!(
            err["message"].as_str().unwrap_or("").contains(expected),
            "{err}"
        );

        // POST /api/apps/{id}/save -> 403 forbidden.
        let (status, _, body) = send_request(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/save"),
            token,
            Some("application/json"),
            serde_json::to_vec(&json!({ "slug": "blocked-save-later" })).unwrap(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{}",
            String::from_utf8_lossy(&body)
        );
        let err: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(err["error"], "forbidden");
        assert!(
            err["message"].as_str().unwrap_or("").contains(expected),
            "{err}"
        );
    }

    // Even after self-releasing ownership, the non-Full-origin tab remains refused on save.
    h.fixture
        .service
        .release_remote_ownership(&isolated_tab, Some(&isolated_tab))
        .expect("self-release");
    let isolated_app_id = &ephemeral_apps[1];
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        &format!("/api/apps/{isolated_app_id}/save"),
        &isolated_token,
        Some("application/json"),
        serde_json::to_vec(&json!({ "slug": "blocked-after-release" })).unwrap(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{}",
        String::from_utf8_lossy(&body)
    );

    // Unconfined local agent tab still succeeds on open(save=true) and save.
    let (status, _, body) = send_request(
        &h.state,
        Method::POST,
        "/api/apps/open",
        &h.tab_a_token,
        Some("application/json"),
        serde_json::to_vec(&json!({
            "title": "AllowedSave",
            "icon": "box",
            "description": "Local agent saved app",
            "html": "<html><body>Ok</body></html>",
            "save": true,
            "slug": "allowed-agent-save"
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
}

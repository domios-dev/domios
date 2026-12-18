use std::fs;
use std::net::SocketAddr;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
};
use codeterm_service_core::{
    mesh::{
        crown::{sign_request_with_origin, AuthenticatedOrigin},
        types::{AccessLevel, PairedPeer},
    },
    multiplexer::state::MultiplexerState,
    service::{test_fixture::ServiceFixture, workspace_apps::store},
};
use codeterm_types::agent::role_kind::builtins::GENERAL_AGENT;
use codeterm_types::team::Team;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-secret-token";

struct ScopedHarness {
    state: AppState,
    ws_project: String,
    team_a: String,
    team_b: String,
    tab_gen_token: String,
    tab_a1_token: String,
    tab_a2_token: String,
    tab_b1_token: String,
    tab_solo_token: String,
    owner_mesh_token: String,
    // Dropped after state, which holds files open under data_dir.
    _fixture: ServiceFixture,
    data_dir: tempfile::TempDir,
}

fn setup_scoped() -> ScopedHarness {
    let mut mux = MultiplexerState::empty();
    let ws_general = mux.create_workspace("General".into(), None);
    mux.set_workspace_protected(&ws_general.id, true);
    let ws_project = mux.create_workspace("Project".into(), None);

    let team_a_obj = Team::new(&ws_project.id, 10);
    let team_a = team_a_obj.id.clone();
    mux.upsert_team(team_a_obj);

    let team_b_obj = Team::new(&ws_project.id, 20);
    let team_b = team_b_obj.id.clone();
    mux.upsert_team(team_b_obj);

    let tab_gen = mux.create_tab(&ws_general.id).expect("general tab");
    let tab_a1 = mux.create_tab(&ws_project.id).expect("a1");
    let tab_a2 = mux.create_tab(&ws_project.id).expect("a2");
    let tab_b1 = mux.create_tab(&ws_project.id).expect("b1");
    let tab_solo = mux.create_tab(&ws_project.id).expect("solo");

    for (id, title, nonce, team, role_profile) in [
        (&tab_gen, "General", "n-gen", None, Some(GENERAL_AGENT)),
        (&tab_a1, "AlphaLead", "n-a1", Some(team_a.as_str()), None),
        (&tab_a2, "AlphaWorker", "n-a2", Some(team_a.as_str()), None),
        (&tab_b1, "BetaLead", "n-b1", Some(team_b.as_str()), None),
        (&tab_solo, "Solo", "n-solo", None, None),
    ] {
        if let Some(tab) = mux.get_tab_mut(id) {
            tab.title = title.into();
            tab.session_binding_nonce = Some(nonce.into());
            tab.team_id = team.map(str::to_owned);
            tab.role_profile = role_profile.map(str::to_owned);
        }
    }

    let data_dir = tempfile::tempdir().unwrap();
    let fixture = ServiceFixture::new_at(mux, data_dir.path());
    let mut state = app_state(&fixture);
    state.api_port = 8123;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());
    state.config.lock().mesh.enabled = true;

    let tab_gen_token = fixture
        .service
        .mint_tab_credential(&tab_gen, "n-gen")
        .unwrap();
    let tab_a1_token = fixture
        .service
        .mint_tab_credential(&tab_a1, "n-a1")
        .unwrap();
    let tab_a2_token = fixture
        .service
        .mint_tab_credential(&tab_a2, "n-a2")
        .unwrap();
    let tab_b1_token = fixture
        .service
        .mint_tab_credential(&tab_b1, "n-b1")
        .unwrap();
    let tab_solo_token = fixture
        .service
        .mint_tab_credential(&tab_solo, "n-solo")
        .unwrap();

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
    let owner_mesh_token =
        sign_request_with_origin(&private_key, "remote-peer", AuthenticatedOrigin::Owner).unwrap();

    ScopedHarness {
        _fixture: fixture,
        data_dir,
        state,
        ws_project: ws_project.id,
        team_a,
        team_b,
        tab_gen_token,
        tab_a1_token,
        tab_a2_token,
        tab_b1_token,
        tab_solo_token,
        owner_mesh_token,
    }
}

async fn send_json(
    state: &AppState,
    method: Method,
    uri: &str,
    token: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let router = create_router(state.clone());
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"));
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
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).to_string() }));
    (status, parsed)
}

#[tokio::test]
async fn routes_reject_missing_icon_description_and_bare_workspace_open() {
    let h = setup_scoped();

    // Missing icon -> 400.
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        &h.tab_a1_token,
        Some(json!({
            "title": "No Icon",
            "description": "Has description",
            "url": "http://127.0.0.1:4101"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Blank description -> 400.
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        &h.tab_a1_token,
        Some(json!({
            "title": "Blank Desc",
            "icon": "box",
            "description": "   ",
            "url": "http://127.0.0.1:4101"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Owner open without scope (bare workspace-scoped) -> 400.
    let (status, body) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        OWNER_TOKEN,
        Some(json!({
            "workspace_id": h.ws_project,
            "title": "Bare WS",
            "icon": "box",
            "description": "No scope provided",
            "url": "http://127.0.0.1:4101"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains("workspace-scoped apps are not supported"));
}

#[tokio::test]
async fn routes_enforce_team_and_general_scope_control_and_open_handles() {
    let h = setup_scoped();

    let (status, team_app) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        &h.tab_a1_token,
        Some(json!({
            "title": "Team Office",
            "icon": "monitor",
            "description": "Live team office view",
            "scope": { "kind": "team", "team_id": h.team_a },
            "open_handles": ["checkin"],
            "url": "http://127.0.0.1:4201"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open team app: {team_app}");
    let team_app_id = team_app["app_id"].as_str().unwrap().to_string();
    assert_eq!(
        team_app["scope"],
        json!({ "kind": "team", "team_id": h.team_a })
    );

    // Any member of Team A can post, state, reload, save, close.
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{team_app_id}/post"),
        &h.tab_a2_token,
        Some(json!({ "payload": { "msg": "hi team" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{team_app_id}/reload"),
        &h.tab_a2_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Non-member in Team B is refused direct post/reload, but allowed on declared open handle.
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{team_app_id}/post"),
        &h.tab_b1_token,
        Some(json!({ "payload": { "x": 1 } })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{team_app_id}/post"),
        &h.tab_b1_token,
        Some(json!({ "handle": "checkin", "payload": { "ok": true } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // General-scoped app controllable by General tab, refused to non-General tab.
    let (status, gen_app) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        OWNER_TOKEN,
        Some(json!({
            "title": "Host Telemetry",
            "icon": "cpu",
            "description": "General system telemetry",
            "scope": { "kind": "general" },
            "url": "http://127.0.0.1:4202"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open general app: {gen_app}");
    let gen_app_id = gen_app["app_id"].as_str().unwrap().to_string();

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{gen_app_id}/post"),
        &h.tab_gen_token,
        Some(json!({ "payload": { "refresh": true } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{gen_app_id}/reload"),
        &h.tab_solo_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn routes_bundled_delete_403_install_uninstall_global_list_and_owner_mesh() {
    let h = setup_scoped();

    // Seed legacy workspace saved app on disk.
    let legacy_dir =
        store::legacy_saved_app_dir(h.data_dir.path(), &h.ws_project, "pc-monitor").unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::write(legacy_dir.join("index.html"), "<h1>PC Monitor</h1>").unwrap();
    fs::write(
        legacy_dir.join(store::MANIFEST_FILE),
        serde_json::to_vec_pretty(&json!({
            "id": "app_legacy99",
            "slug": "pc-monitor",
            "workspace_id": h.ws_project,
            "title": "PC Monitor",
            "description": null,
            "icon": null,
            "source": {
                "kind": "dir",
                "path": legacy_dir.to_string_lossy(),
                "entry": "index.html"
            },
            "protocol_version": 1,
            "created_at": 10,
            "updated_at": 10
        }))
        .unwrap(),
    )
    .unwrap();

    // Open and save a bundled app for Team A.
    let (status, bundled) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        &h.tab_a1_token,
        Some(json!({
            "title": "Agent Office 3D",
            "icon": "rocket",
            "description": "3D office bundled with Team A",
            "scope": { "kind": "team", "team_id": h.team_a },
            "bundled_by_team": h.team_a,
            "url": "http://127.0.0.1:4301"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open bundled: {bundled}");
    let bundled_id = bundled["app_id"].as_str().unwrap();

    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{bundled_id}/save"),
        &h.tab_a1_token,
        Some(json!({ "slug": "agent-office-3d" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Open and save a standalone General app.
    let (status, standalone) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        OWNER_TOKEN,
        Some(json!({
            "title": "Scratch Pad",
            "icon": "palette",
            "description": "Standalone scratch tool",
            "scope": { "kind": "general" },
            "url": "http://127.0.0.1:4302"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let standalone_id = standalone["app_id"].as_str().unwrap();
    let (status, _) = send_json(
        &h.state,
        Method::POST,
        &format!("/api/apps/{standalone_id}/save"),
        OWNER_TOKEN,
        Some(json!({ "slug": "scratch-pad" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Owner Mesh installs agent-office-3d into Team B.
    let (status, installed) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/install",
        &h.owner_mesh_token,
        Some(json!({
            "slug": "agent-office-3d",
            "scope": { "kind": "team", "team_id": h.team_b }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "mesh install: {installed}");
    assert_eq!(installed["installed_scopes"].as_array().unwrap().len(), 2);

    // Both Team A and Team B see agent-office-3d via GET /api/apps?team_id=...
    for team_id in [&h.team_a, &h.team_b] {
        let (status, list) = send_json(
            &h.state,
            Method::GET,
            &format!("/api/apps?team_id={team_id}"),
            OWNER_TOKEN,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(list["saved"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["slug"] == "agent-office-3d"));
    }

    // Global GET /api/apps (no filter) returns all apps including legacy pc-monitor.
    let (status, global) = send_json(&h.state, Method::GET, "/api/apps", OWNER_TOKEN, None).await;
    assert_eq!(status, StatusCode::OK);
    let saved_slugs: Vec<&str> = global["saved"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["slug"].as_str())
        .collect();
    assert!(saved_slugs.contains(&"agent-office-3d"));
    assert!(saved_slugs.contains(&"scratch-pad"));
    assert!(saved_slugs.contains(&"pc-monitor"));

    // Deleting bundled app via both DELETE /api/apps/saved/{slug} and DELETE /api/workspaces/{ws}/apps/{slug} returns 403 app_bundled_with_team.
    for uri in [
        "/api/apps/saved/agent-office-3d".to_string(),
        format!("/api/workspaces/{}/apps/agent-office-3d", h.ws_project),
    ] {
        let (status, err) = send_json(&h.state, Method::DELETE, &uri, OWNER_TOKEN, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "uri={uri} body={err}");
        assert_eq!(err["error"], "app_bundled_with_team");
        assert_eq!(err["bundled_by_team"], h.team_a);
    }

    // Uninstalling bundled team's own scope returns 403 app_bundled_with_team.
    let (status, err) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/uninstall",
        OWNER_TOKEN,
        Some(json!({
            "slug": "agent-office-3d",
            "scope": { "kind": "team", "team_id": h.team_a }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["error"], "app_bundled_with_team");

    // Owner Mesh uninstalls Team B's secondary install cleanly.
    let (status, uninstalled) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/uninstall",
        &h.owner_mesh_token,
        Some(json!({
            "slug": "agent-office-3d",
            "scope": { "kind": "team", "team_id": h.team_b }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "mesh uninstall: {uninstalled}");
    assert_eq!(uninstalled["installed_scopes"].as_array().unwrap().len(), 1);

    let (status, _) = send_json(
        &h.state,
        Method::DELETE,
        "/api/apps/saved/scratch-pad",
        &h.tab_a1_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner Mesh deletes a saved app and stops its running instance.
    let (status, deleted) = send_json(
        &h.state,
        Method::DELETE,
        "/api/apps/saved/scratch-pad",
        &h.owner_mesh_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "mesh delete standalone: {deleted}");
    let (_, apps) = send_json(&h.state, Method::GET, "/api/apps", OWNER_TOKEN, None).await;
    assert!(apps["active"]
        .as_array()
        .unwrap()
        .iter()
        .all(|app| app["app_id"].as_str() != Some(standalone_id)));
    assert!(apps["saved"]
        .as_array()
        .unwrap()
        .iter()
        .all(|app| app["slug"].as_str() != Some("scratch-pad")));
}

#[tokio::test]
async fn api_backend_logs_enforces_workspace_and_owner_mesh_access() {
    let h = setup_scoped();

    let (status, opened) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        &h.tab_a1_token,
        Some(json!({
            "title": "Team Monitor",
            "icon": "monitor",
            "description": "Team telemetry app",
            "scope": { "kind": "team", "team_id": h.team_a },
            "html": "<h1>ok</h1>"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open: {opened}");
    let app_id = opened["app_id"].as_str().unwrap();
    let logs_uri = format!("/api/apps/{app_id}/backend-logs?tail=50");

    // Local owner, team member, and Full-access Owner Mesh may read backend logs.
    for (label, token) in [
        ("owner", OWNER_TOKEN),
        ("team_a2", h.tab_a2_token.as_str()),
        ("owner_mesh", h.owner_mesh_token.as_str()),
    ] {
        let (st, body) = send_json(&h.state, Method::GET, &logs_uri, token, None).await;
        assert_eq!(st, StatusCode::OK, "{label} backend-logs failed: {body}");
        assert_eq!(body["app_id"], app_id);
        assert!(body["lines"].is_array());
    }

    // Foreign-workspace tab (General workspace) cannot inspect project app backend logs.
    let (st, err) = send_json(&h.state, Method::GET, &logs_uri, &h.tab_gen_token, None).await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "foreign tab should be forbidden: {err}"
    );

    // Unknown app returns 404.
    let (st, _) = send_json(
        &h.state,
        Method::GET,
        "/api/apps/app_missing0/backend-logs",
        OWNER_TOKEN,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

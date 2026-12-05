use std::net::SocketAddr;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use codeterm_service_core::{
    multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
    service::workspace_apps::{
        canvas_boards::{storage, CANVAS_FILE_FORMAT, CANVAS_OLD_FORMAT_MESSAGE},
        AppScope,
    },
};
use codeterm_types::team::Team;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-canvas-token";

struct Harness {
    fixture: ServiceFixture,
    state: AppState,
    team_id: String,
    tab_a: String,
    tab_a_token: String,
    tab_b_token: String,
    tab_foreign_token: String,
}

fn setup() -> Harness {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Studio".into(), None);
    let team = Team::new(&ws.id, 1);
    let team_id = team.id.clone();
    mux.upsert_team(team);
    let tab_a = mux.create_tab(&ws.id).expect("tab a");
    let tab_b = mux.create_tab(&ws.id).expect("tab b");
    if let Some(t) = mux.get_tab_mut(&tab_a) {
        t.title = "Milo".into();
        t.team_id = Some(team_id.clone());
        t.session_binding_nonce = Some("nonce-a".into());
    }
    if let Some(t) = mux.get_tab_mut(&tab_b) {
        t.title = "Sora".into();
        t.team_id = Some(team_id.clone());
        t.session_binding_nonce = Some("nonce-b".into());
    }

    let ws_other = mux.create_workspace("Other".into(), None);
    let team_other = Team::new(&ws_other.id, 2);
    let team_other_id = team_other.id.clone();
    mux.upsert_team(team_other);
    let tab_foreign = mux.create_tab(&ws_other.id).expect("tab foreign");
    if let Some(t) = mux.get_tab_mut(&tab_foreign) {
        t.title = "Foreign".into();
        t.team_id = Some(team_other_id);
        t.session_binding_nonce = Some("nonce-f".into());
    }

    let fixture = ServiceFixture::new(mux);
    let mut state = app_state(&fixture);
    state.api_port = 8124;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());

    let tab_a_token = fixture
        .service
        .mint_tab_credential(&tab_a, "nonce-a")
        .unwrap();
    let tab_b_token = fixture
        .service
        .mint_tab_credential(&tab_b, "nonce-b")
        .unwrap();
    let tab_foreign_token = fixture
        .service
        .mint_tab_credential(&tab_foreign, "nonce-f")
        .unwrap();

    Harness {
        fixture,
        state,
        team_id,
        tab_a,
        tab_a_token,
        tab_b_token,
        tab_foreign_token,
    }
}

async fn send(
    state: &AppState,
    method: Method,
    uri: &str,
    token: &str,
    if_match: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(tag) = if_match {
        builder = builder.header(header::IF_MATCH, tag);
    }
    let payload = body
        .map(|v| Body::from(serde_json::to_vec(&v).unwrap()))
        .unwrap_or_else(Body::empty);
    let mut req = builder.body(payload).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 55555))));
    let resp = create_router(state.clone()).oneshot(req).await.unwrap();
    let status = resp.status();
    let raw = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let json = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    (status, json)
}

#[tokio::test]
async fn canvas_board_routes_enforce_revision_conflicts_ownership_scope_and_v2_export() {
    let h = setup();

    // Create board in team scope as Tab A (Milo).
    let (status, created) = send(
        &h.state,
        Method::POST,
        "/api/canvas/boards",
        &h.tab_a_token,
        None,
        Some(json!({
            "id": "design",
            "title": "Design",
            "scope": { "kind": "team", "team_id": h.team_id }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["revision"], json!(0));
    assert_eq!(created["board"]["format"], json!(CANVAS_FILE_FORMAT));

    // List boards visible to Tab A sees it; foreign tab does not.
    let (status, list_a) = send(
        &h.state,
        Method::GET,
        "/api/canvas/boards",
        &h.tab_a_token,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list_a["boards"].as_array().unwrap().len(), 1);

    let (status, list_f) = send(
        &h.state,
        Method::GET,
        "/api/canvas/boards",
        &h.tab_foreign_token,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list_f["boards"].as_array().unwrap().len(), 0);

    // Foreign tab direct read gets 403 Forbidden.
    let (status, _) = send(
        &h.state,
        Method::GET,
        "/api/canvas/boards/design",
        &h.tab_foreign_token,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Tab A claims region & adds item via If-Match header; spoofed author ignored.
    let (status, claimed) = send(
        &h.state,
        Method::POST,
        "/api/canvas/boards/design/regions/claim",
        &h.tab_a_token,
        Some("\"0\""),
        Some(json!({ "name": "UI" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(claimed["revision"], json!(1));
    assert_eq!(claimed["region"]["owner_tab_id"], json!(h.tab_a));
    assert_eq!(claimed["region"]["owner_label"], json!("Milo"));

    let (status, added) = send(
        &h.state,
        Method::POST,
        "/api/canvas/boards/design/ops",
        &h.tab_a_token,
        Some("\"1\""),
        Some(json!({
            "ops": [{
                "op": "add_item",
                "item": {
                    "id": "card-1",
                    "kind": "note",
                    "markdown": "Draft",
                    "author": { "label": "Spoofed" }
                }
            }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(added["revision"], json!(2));
    assert_eq!(added["board"]["items"][0]["author"]["label"], json!("Milo"));
    assert_eq!(
        added["board"]["items"][0]["author"]["tab_id"],
        json!(h.tab_a)
    );

    // Stale expected_revision returns 409 Conflict with current_revision and board.
    let (status, conflict) = send(
        &h.state,
        Method::POST,
        "/api/canvas/boards/design/ops",
        &h.tab_a_token,
        None,
        Some(json!({
            "expected_revision": 1,
            "ops": [{ "op": "set_title", "title": "Stale" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["error"], json!("revision_conflict"));
    assert_eq!(conflict["current_revision"], json!(2));
    assert_eq!(conflict["board"]["revision"], json!(2));

    // Tab B (Sora) attempting to edit Milo's item returns 403 region_owned_by_another_tab.
    let (status, denied) = send(
        &h.state,
        Method::POST,
        "/api/canvas/boards/design/ops",
        &h.tab_b_token,
        None,
        Some(json!({
            "expected_revision": 2,
            "ops": [{ "op": "remove_item", "id": "card-1" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(denied["error"], json!("region_owned_by_another_tab"));
    assert!(denied["message"].as_str().unwrap().contains("Milo"));

    // Owner UI overrides cleanly.
    let (status, owner_res) = send(
        &h.state,
        Method::POST,
        "/api/canvas/boards/design/ops",
        OWNER_TOKEN,
        None,
        Some(json!({
            "expected_revision": 2,
            "ops": [{ "op": "update_item", "id": "card-1", "markdown": "Approved" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(owner_res["revision"], json!(3));

    // Export returns standalone domios.canvas/2 JSON with "format" first.
    let mut req = Request::builder()
        .method(Method::GET)
        .uri("/api/canvas/boards/design/export")
        .header(header::AUTHORIZATION, format!("Bearer {OWNER_TOKEN}"))
        .body(Body::empty())
        .unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 55555))));
    let resp = create_router(h.state.clone()).oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let exported = String::from_utf8(
        to_bytes(resp.into_body(), 256 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(
        exported
            .trim_start()
            .starts_with("{\n  \"format\": \"domios.canvas/2\"")
            || exported
                .trim_start()
                .starts_with("{\"format\":\"domios.canvas/2\"")
    );

    // Legacy v1 file written on disk is refused calmly with 422 and exact message.
    let dir = storage::scope_storage_dir(h.fixture.temp.path(), &AppScope::General).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("legacy.canvas.json"),
        r#"{"format":"domios.canvas/1","items":[{"kind":"note","markdown":"old"}]}"#,
    )
    .unwrap();
    let (status, old_err) = send(
        &h.state,
        Method::GET,
        "/api/canvas/boards/legacy",
        OWNER_TOKEN,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(old_err["error"], json!("old_format"));
    assert_eq!(old_err["message"], json!(CANVAS_OLD_FORMAT_MESSAGE));
}

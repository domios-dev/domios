use std::fs;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
};
use codeterm_plugin::bundled_apps::{BundledAppRegistryHandle, PluginBundledAppDescriptor};
use codeterm_service_core::{
    multiplexer::state::MultiplexerState, secrets::mock::MockStore,
    service::test_fixture::ServiceFixture,
};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::routes::{create_router, AppState};
use crate::test_support::app_state;

const OWNER_TOKEN: &str = "owner-secret-token";

async fn setup_secrets_harness() -> (ServiceFixture, AppState, tempfile::TempDir, String, String) {
    let tmp = tempfile::tempdir().unwrap();
    let bw_dir = tmp.path().join("bitwarden").join("app");
    let plain_dir = tmp.path().join("plain").join("app");
    let user_dir = tmp.path().join("user-app");
    fs::create_dir_all(&bw_dir).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();
    fs::create_dir_all(&user_dir).unwrap();
    fs::write(
        bw_dir.join("index.html"),
        "<!doctype html><h1>Bitwarden</h1>",
    )
    .unwrap();
    fs::write(
        plain_dir.join("index.html"),
        "<!doctype html><h1>Plain</h1>",
    )
    .unwrap();
    fs::write(user_dir.join("index.html"), "<!doctype html><h1>User</h1>").unwrap();

    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("General".into(), Some(tmp.path().to_string_lossy().into()));
    if let Some(w) = mux.get_workspace_mut(&ws.id) {
        w.protected = true;
    }

    let fixture = ServiceFixture::new(mux);
    let mut state = app_state(&fixture);
    state.api_port = 8124;
    state.config.lock().api.token = Some(OWNER_TOKEN.into());

    // Wire a mock unlocked secret store so CRUD & reveal work deterministically in tests.
    {
        let mut guard = fixture.service.secrets.write().await;
        *guard = Arc::new(MockStore::new());
    }

    let bundled = fixture.service.ext::<BundledAppRegistryHandle>();
    bundled.register(
        "bitwarden",
        Arc::new(vec![PluginBundledAppDescriptor {
            plugin_id: "bitwarden".into(),
            plugin_display_name: "Bitwarden".into(),
            slug: "bitwarden".into(),
            title: "Bitwarden".into(),
            description: "Vault manager".into(),
            icon: "shield".into(),
            dir: bw_dir.canonicalize().unwrap(),
            entry: "index.html".into(),
            open_handles: vec![],
            backend: None,
            secrets_proxy_allowed: true,
        }]),
    );
    bundled.register(
        "plain-plugin",
        Arc::new(vec![PluginBundledAppDescriptor {
            plugin_id: "plain-plugin".into(),
            plugin_display_name: "Plain Plugin".into(),
            slug: "plain-app".into(),
            title: "Plain".into(),
            description: "No secretBackend cap".into(),
            icon: "box".into(),
            dir: plain_dir.canonicalize().unwrap(),
            entry: "index.html".into(),
            open_handles: vec![],
            backend: None,
            secrets_proxy_allowed: false,
        }]),
    );

    let user_dir_str = user_dir
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    (fixture, state, tmp, ws.id, user_dir_str)
}

async fn api_request(
    state: &AppState,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let router = create_router(state.clone());
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {OWNER_TOKEN}"));
    let req_body = match body {
        Some(val) => {
            builder = builder.header("content-type", "application/json");
            Body::from(val.to_string())
        }
        None => Body::empty(),
    };
    let mut req = builder.body(req_body).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 45678))));
    let resp = router.oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, parsed)
}

#[tokio::test]
async fn secrets_proxy_allows_secret_backend_plugin_app_and_refuses_others() {
    let (_fixture, state, _tmp, ws_id, user_dir) = setup_secrets_harness().await;

    // 1. Launch Bitwarden (secretBackend + permissions.secrets)
    let (status, bw_inst) = api_request(
        &state,
        Method::POST,
        "/api/apps/launch",
        Some(json!({ "slug": "bitwarden" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "launch bitwarden: {bw_inst}");
    let bw_app_id = bw_inst["app_id"].as_str().unwrap().to_string();
    let bw_serve_url = bw_inst["serve_url"].as_str().unwrap().to_string();
    assert_eq!(bw_inst["bundled_by_plugin"], "bitwarden");
    assert_eq!(bw_inst["scope"]["kind"], "general");

    // 2. Launch non-secretBackend plugin app + ordinary user app
    let (status, plain_inst) = api_request(
        &state,
        Method::POST,
        "/api/apps/launch",
        Some(json!({ "slug": "plain-app" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let plain_app_id = plain_inst["app_id"].as_str().unwrap().to_string();
    let plain_serve_url = plain_inst["serve_url"].as_str().unwrap().to_string();

    let (status, user_inst) = api_request(
        &state,
        Method::POST,
        "/api/apps/open",
        Some(json!({
            "workspace_id": ws_id,
            "scope": { "kind": "general" },
            "title": "User Tool",
            "description": "Ordinary app",
            "icon": "wrench",
            "dir": user_dir,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open user app: {user_inst}");
    let user_app_id = user_inst["app_id"].as_str().unwrap().to_string();
    let user_serve_url = user_inst["serve_url"].as_str().unwrap().to_string();

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let bw_base = bw_serve_url.trim_end_matches("index.html");
    let plain_base = plain_serve_url.trim_end_matches("index.html");
    let user_base = user_serve_url.trim_end_matches("index.html");

    // 3. Loopback ./api/secrets/* works for Bitwarden WITHOUT any auth token!
    let status_resp = client
        .get(format!("{bw_base}api/secrets/status"))
        .send()
        .await
        .unwrap();
    assert_eq!(status_resp.status(), reqwest::StatusCode::OK);
    let status_json: Value = status_resp.json().await.unwrap();
    assert_eq!(status_json["backend"], "mock");

    // Save, list, reveal (with spaces in item name!), and delete via loopback proxy.
    let save_resp = client
        .post(format!("{bw_base}api/secrets/items"))
        .json(&json!({
            "name": "My Vault Item",
            "value": "s3cr3t-value",
            "notes": "prod note",
            "overwrite": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_resp.status(), reqwest::StatusCode::OK);

    let list_resp = client
        .get(format!("{bw_base}api/secrets/items"))
        .send()
        .await
        .unwrap();
    assert_eq!(list_resp.status(), reqwest::StatusCode::OK);
    let list_json: Value = list_resp.json().await.unwrap();
    assert_eq!(list_json["items"][0]["name"], "My Vault Item");

    let reveal_resp = client
        .post(format!(
            "{bw_base}api/secrets/items/My%20Vault%20Item/value"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(reveal_resp.status(), reqwest::StatusCode::OK);
    let reveal_json: Value = reveal_resp.json().await.unwrap();
    assert_eq!(reveal_json["value"], "s3cr3t-value");

    // 4. Owner Mesh content route /api/apps/<id>/content/api/secrets/* also works for Bitwarden.
    let (mesh_status, mesh_body) = api_request(
        &state,
        Method::GET,
        &format!("/api/apps/{bw_app_id}/content/api/secrets/status"),
        None,
    )
    .await;
    assert_eq!(mesh_status, StatusCode::OK);
    assert_eq!(mesh_body["backend"], "mock");

    let (del_item_status, _) = api_request(
        &state,
        Method::DELETE,
        &format!("/api/apps/{bw_app_id}/content/api/secrets/items/My%20Vault%20Item"),
        None,
    )
    .await;
    assert_eq!(del_item_status, StatusCode::OK);

    // 5. Ordinary user app and non-secretBackend plugin app MUST get 403 Forbidden on both routes!
    for base in [plain_base, user_base] {
        let forbidden = client
            .get(format!("{base}api/secrets/status"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            forbidden.status(),
            reqwest::StatusCode::FORBIDDEN,
            "expected 403 on loopback secrets proxy for {base}"
        );
    }
    for app_id in [&plain_app_id, &user_app_id] {
        let (st, body) = api_request(
            &state,
            Method::GET,
            &format!("/api/apps/{app_id}/content/api/secrets/status"),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "expected 403 on content route: {body}"
        );
    }

    // 6. DELETE /api/apps/saved/bitwarden returns 403 app_bundled_with_plugin.
    let (del_saved_status, del_saved_body) =
        api_request(&state, Method::DELETE, "/api/apps/saved/bitwarden", None).await;
    assert_eq!(del_saved_status, StatusCode::FORBIDDEN);
    assert_eq!(del_saved_body["error"], "app_bundled_with_plugin");
    assert_eq!(del_saved_body["bundled_by_plugin"], "bitwarden");
}

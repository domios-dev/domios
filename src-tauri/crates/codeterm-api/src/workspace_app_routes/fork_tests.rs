use super::*;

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
    let (status, _, _) = send_raw(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/{app_id}"),
        Some(OWNER_TOKEN),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, launched_fork) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/open",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas", "scope": { "kind": "general" },
            "save": true, "title": "Canvas", "description": "Collaborative board",
            "icon": "layout", "html": "<html>Fork Canvas</html>" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "open fork: {launched_fork}");
    assert_eq!(launched_fork["forked_from"]["slug"], "canvas");
    let opened_id = launched_fork["app_id"].as_str().unwrap();
    let (status, boards) = send_json(
        &h.state,
        Method::GET,
        &format!("/api/apps/{opened_id}/content/api/boards"),
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        boards["boards"].is_array(),
        "opened fork must serve Canvas API: {boards}"
    );
    let (status, _, _) = send_raw(
        &h.state,
        Method::DELETE,
        &format!("/api/apps/{opened_id}"),
        Some(OWNER_TOKEN),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, launched_fork) = send_json(
        &h.state,
        Method::POST,
        "/api/apps/launch",
        Some(OWNER_TOKEN),
        Some(json!({ "slug": "canvas", "workspace_id": h.ws_id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(launched_fork["forked_from"]["slug"], "canvas");
    let serve_url = codeterm_service_core::service::workspace_apps::app_server::loopback_equivalent(
        launched_fork["serve_url"].as_str().unwrap(),
    );
    let boards_url = format!(
        "{}api/boards",
        serve_url.strip_suffix("index.html").unwrap()
    );
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(&boards_url)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("application/json"));
    let listener_boards: serde_json::Value = response.json().await.unwrap();
    assert!(
        listener_boards["boards"].is_array(),
        "isolated server must route to Canvas: {listener_boards}"
    );
    let fork_id = launched_fork["app_id"].as_str().unwrap();
    let (status, boards) = send_json(
        &h.state,
        Method::GET,
        &format!("/api/apps/{fork_id}/content/api/boards"),
        Some(OWNER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        boards["boards"].is_array(),
        "fork must serve Canvas API: {boards}"
    );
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

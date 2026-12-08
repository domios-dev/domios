use std::fs;

use serde_json::json;

use super::app_server::{content_type_for_path, inject_bridge_script};
use super::store;
use super::types::{
    AppScope, BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter,
    OpenWorkspaceAppRequest, SaveWorkspaceAppRequest, SetWorkspaceAppOpenHandlesRequest,
    WorkspaceAppError, WorkspaceAppSource,
};
use super::validation::{
    resolve_safe_file, validate_local_url, validate_open_handles, validate_slug, PathResolveError,
};
use crate::multiplexer::state::MultiplexerState;
use crate::service::agent_pad::AgentPadRole;
use crate::service::test_fixture::ServiceFixture;

fn fixture_with_two_tabs(ws_cwd: Option<String>) -> (ServiceFixture, String, String, String) {
    let mut mux = MultiplexerState::empty();
    let ws = mux.create_workspace("Main".into(), ws_cwd);
    let tab_a = mux.create_tab(&ws.id).expect("tab a");
    let tab_b = mux.create_tab(&ws.id).expect("tab b");
    if let Some(tab) = mux.get_tab_mut(&tab_a) {
        tab.title = "Alpha".into();
    }
    if let Some(tab) = mux.get_tab_mut(&tab_b) {
        tab.title = "Beta".into();
    }
    let fixture = ServiceFixture::new(mux);
    (fixture, ws.id, tab_a, tab_b)
}

#[test]
fn slug_validation_enforces_pattern_and_windows_reserved_names() {
    assert!(validate_slug("physics-sandbox-2").is_ok());
    assert!(validate_slug("a").is_ok());
    assert!(validate_slug("0app").is_ok());

    assert!(validate_slug("").is_err());
    assert!(validate_slug("-leading").is_err());
    assert!(validate_slug("UpperCase").is_err());
    assert!(validate_slug("under_score").is_err());
    assert!(validate_slug("has.dot").is_err());
    assert!(validate_slug(&"a".repeat(65)).is_err());
    for reserved in ["con", "prn", "aux", "nul", "com1", "com9", "lpt1", "lpt9"] {
        assert!(
            validate_slug(reserved).is_err(),
            "expected reserved name '{reserved}' to be rejected"
        );
    }
}

#[test]
fn local_url_validation_allows_loopback_and_refuses_remote_or_api_ports() {
    assert!(validate_local_url("http://127.0.0.1:5173/app", &[9000]).is_ok());
    assert!(validate_local_url("http://localhost:3000/?foo=1", &[9000]).is_ok());
    assert!(validate_local_url("http://localhost:80/index.html", &[9000]).is_ok());

    for bad in [
        "https://127.0.0.1:5173",
        "https://localhost:3000",
        "http://example.com:3000",
        "http://0.0.0.0:3000",
        "http://192.0.2.10:3000",
        "http://[::1]:3000",
        "http://localhost",
        "http://127.0.0.1",
        "http://127.0.0.1:0",
        "http://user:pass@127.0.0.1:3000",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "http://127.0.0.1:7685",
        "http://localhost:7686/api/health",
        "http://127.0.0.1:9000/secret",
    ] {
        assert!(
            validate_local_url(bad, &[9000]).is_err(),
            "expected URL '{bad}' to be rejected"
        );
    }
}

#[test]
fn html_bridge_injection_is_idempotent_and_handles_missing_head() {
    let with_head = "<!doctype html><html><head><title>App</title></head><body>Hi</body></html>";
    let injected = inject_bridge_script(with_head);
    assert!(injected.contains("<script src=\"/__domios/bridge.js\"></script></head>"));
    assert_eq!(inject_bridge_script(&injected), injected);

    let without_head = "<div>Bare HTML</div>";
    let injected_bare = inject_bridge_script(without_head);
    assert!(injected_bare.starts_with("<script src=\"/__domios/bridge.js\"></script><div>"));
    assert_eq!(inject_bridge_script(&injected_bare), injected_bare);
}

#[test]
fn content_type_covers_web_media_and_3d_extensions() {
    let cases = [
        ("index.html", "text/html; charset=utf-8"),
        ("app.js", "application/javascript; charset=utf-8"),
        ("mod.mjs", "application/javascript; charset=utf-8"),
        ("style.css", "text/css; charset=utf-8"),
        ("data.json", "application/json; charset=utf-8"),
        ("icon.svg", "image/svg+xml"),
        ("img.png", "image/png"),
        ("pic.jpg", "image/jpeg"),
        ("pic.webp", "image/webp"),
        ("anim.gif", "image/gif"),
        ("core.wasm", "application/wasm"),
        ("scene.glb", "model/gltf-binary"),
        ("scene.gltf", "model/gltf+json"),
        ("sound.wav", "audio/wav"),
        ("track.mp3", "audio/mpeg"),
        ("clip.ogg", "audio/ogg"),
        ("video.mp4", "video/mp4"),
        ("video.webm", "video/webm"),
        ("readme.txt", "text/plain; charset=utf-8"),
        ("table.csv", "text/csv; charset=utf-8"),
        ("favicon.ico", "image/x-icon"),
    ];
    for (file, expected) in cases {
        assert_eq!(content_type_for_path(std::path::Path::new(file)), expected);
    }
}

#[test]
fn safe_file_resolution_rejects_traversal_and_outside_paths() {
    let temp = tempfile::tempdir().unwrap();
    let app_root = temp.path().join("app");
    fs::create_dir_all(&app_root).unwrap();
    fs::write(app_root.join("index.html"), "<h1>ok</h1>").unwrap();
    fs::write(temp.path().join("secret.txt"), "top-secret").unwrap();

    assert!(resolve_safe_file(&app_root, "index.html").is_ok());
    assert_eq!(
        resolve_safe_file(&app_root, "missing.js"),
        Err(PathResolveError::NotFound)
    );
    for bad in [
        "../secret.txt",
        "sub/../../secret.txt",
        "/etc/passwd",
        "foo\\bar",
        "index.html\0.png",
        "con",
        "nul",
    ] {
        assert_eq!(
            resolve_safe_file(&app_root, bad),
            Err(PathResolveError::Forbidden),
            "expected '{bad}' to be forbidden"
        );
    }
}

#[tokio::test]
async fn isolated_server_serves_bridge_injected_html_range_206_and_refuses_traversal() {
    let (fixture, ws_id, _, _) = fixture_with_two_tabs(None);
    let apps = fixture.service.workspace_apps();

    let instance = apps
        .open(
            &fixture.service,
            None,
            OpenWorkspaceAppRequest {
                workspace_id: Some(ws_id),
                scope: Some(AppScope::General),
                title: Some("Media Demo".into()),
                description: Some("Media streaming demo".into()),
                icon: Some("video".into()),
                html: Some(
                    "<html><head><title>Demo</title></head><body>Hello</body></html>".into(),
                ),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral app");

    let port = apps
        .app_site_port(&instance.app_id)
        .expect("the app has its own site");
    assert_ne!(port, 7685);
    assert_ne!(port, 7686);
    let served = url::Url::parse(&instance.serve_url).unwrap();
    assert_eq!(served.port(), Some(port));
    assert_eq!(
        served.path(),
        format!("/apps/{}/index.html", instance.app_id)
    );
    // serve_url is for processes (OS-resolvable); frame_url is the app's own browser site.
    let framed = url::Url::parse(&instance.frame_url).unwrap();
    assert_eq!(framed.port(), Some(port));
    assert_eq!(framed.path(), served.path());
    if cfg!(windows) {
        assert_eq!(served.host_str(), Some("127.0.0.1"));
        let expected = format!(
            "{}.localhost",
            super::app_server::origin::app_host_label(&instance.app_id)
        );
        assert_eq!(framed.host_str(), Some(expected.as_str()));
    } else {
        assert_eq!(instance.frame_url, instance.serve_url);
    }
    let site = served.origin().ascii_serialization();

    let app_dir = match &instance.source {
        WorkspaceAppSource::Dir { path, .. } => std::path::PathBuf::from(path),
        _ => panic!("expected Dir source"),
    };
    let media_bytes = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    fs::write(app_dir.join("clip.mp4"), media_bytes).unwrap();
    fs::write(app_dir.join("scene.glb"), b"glTF-binary-payload").unwrap();

    let client = reqwest::Client::new();

    let bridge_res = client
        .get(format!("{site}/__domios/bridge.js"))
        .send()
        .await
        .unwrap();
    assert_eq!(bridge_res.status(), 200);
    assert_eq!(
        bridge_res.headers().get("cache-control").unwrap(),
        "no-store"
    );
    let bridge_body = bridge_res.text().await.unwrap();
    assert!(bridge_body.contains("window.domios"));
    assert!(bridge_body.contains("domios.app/1"));
    assert!(bridge_body.contains("domios:init"));
    assert!(bridge_body.contains("domios:theme"));
    assert!(bridge_body.contains("domios:message"));
    assert!(bridge_body.contains("domios:ready"));
    assert!(bridge_body.contains("domios:send"));
    assert!(bridge_body.contains("domios:action"));
    assert!(bridge_body.contains("domios:state"));
    assert!(bridge_body.contains("sendToAgent"));
    assert!(bridge_body.contains("setState"));
    assert!(bridge_body.contains("onHandle"));
    assert!(bridge_body.contains("openHandles"));

    let html_res = client.get(&instance.serve_url).send().await.unwrap();
    assert_eq!(html_res.status(), 200);
    assert_eq!(html_res.headers().get("cache-control").unwrap(), "no-store");
    let html_body = html_res.text().await.unwrap();
    assert!(html_body.contains("<script src=\"/__domios/bridge.js\"></script></head>"));

    let entry_res = client
        .get(format!("{site}/apps/{}", instance.app_id))
        .send()
        .await
        .unwrap();
    assert_eq!(entry_res.status(), 200);
    assert!(entry_res
        .text()
        .await
        .unwrap()
        .contains("/__domios/bridge.js"));

    let range_res = client
        .get(format!("{site}/apps/{}/clip.mp4", instance.app_id))
        .header("range", "bytes=10-19")
        .send()
        .await
        .unwrap();
    assert_eq!(range_res.status(), 206);
    assert_eq!(
        range_res.headers().get("content-type").unwrap(),
        "video/mp4"
    );
    assert_eq!(range_res.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(
        range_res.headers().get("content-range").unwrap(),
        "bytes 10-19/36"
    );
    assert_eq!(range_res.bytes().await.unwrap().as_ref(), b"ABCDEFGHIJ");

    let bad_range_res = client
        .get(format!("{site}/apps/{}/clip.mp4", instance.app_id))
        .header("range", "bytes=100-200")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_range_res.status(), 416);

    let traversal_status = raw_http_status(
        &site,
        &format!("/apps/{}/sub/%2e%2e/%2e%2e/secret.txt", instance.app_id),
    )
    .await;
    assert_eq!(traversal_status, 403);
}

async fn raw_http_status(site: &str, raw_path: &str) -> u16 {
    raw_http_status_on(site, site.trim_start_matches("http://"), raw_path).await
}

/// Raw request to `site` (an IP origin) naming `host` in the Host header.
async fn raw_http_status_on(site: &str, host: &str, raw_path: &str) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let authority = site.trim_start_matches("http://");
    let mut stream = tokio::net::TcpStream::connect(authority)
        .await
        .expect("connect to app site");
    let req = format!("GET {raw_path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .await
        .expect("write request");
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).await.expect("read status line");
    let head = std::str::from_utf8(&buf[..n]).expect("utf-8 status line");
    head.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status code")
}

#[test]
fn ephemeral_dir_wiped_on_close_while_project_dir_preserved_and_save_persists() {
    let project_temp = tempfile::tempdir().unwrap();
    let project_app_dir = project_temp.path().join("my-app");
    fs::create_dir_all(&project_app_dir).unwrap();
    fs::write(project_app_dir.join("index.html"), "<h1>Project App</h1>").unwrap();

    let (fixture, ws_id, tab_a, _) =
        fixture_with_two_tabs(Some(project_temp.path().to_string_lossy().into_owned()));
    let apps = fixture.service.workspace_apps();

    let ephemeral = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Ephemeral".into()),
                description: Some("Temp app".into()),
                icon: Some("box".into()),
                html: Some("<h1>Temp</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral");
    let ephemeral_path = match &ephemeral.source {
        WorkspaceAppSource::Dir { path, .. } => std::path::PathBuf::from(path),
        _ => panic!("expected Dir"),
    };
    assert!(ephemeral_path.is_dir());
    assert!(store::is_ephemeral_app_dir(
        &fixture.service.agent_pad_data_dir,
        &ephemeral_path
    ));

    apps.close(&fixture.service, Some(&tab_a), &ephemeral.app_id)
        .expect("close ephemeral");
    assert!(
        !ephemeral_path.exists(),
        "unsaved ephemeral app directory must be wiped on close"
    );

    let project_instance = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Project".into()),
                description: Some("Project dir app".into()),
                icon: Some("folder".into()),
                dir: Some(project_app_dir.to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .expect("open project dir");
    apps.close(&fixture.service, Some(&tab_a), &project_instance.app_id)
        .expect("close project app");
    assert!(
        project_app_dir.join("index.html").is_file(),
        "caller project directory must never be deleted on close"
    );

    let to_save = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Saved Game".into()),
                description: Some("Game preview".into()),
                icon: Some("gamepad".into()),
                html: Some("<h1>Game</h1>".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("open to save");
    let old_ephemeral_path = match &to_save.source {
        WorkspaceAppSource::Dir { path, .. } => std::path::PathBuf::from(path),
        _ => panic!("expected Dir"),
    };
    let saved_resp = apps
        .save(
            &fixture.service,
            Some(&tab_a),
            &to_save.app_id,
            SaveWorkspaceAppRequest {
                slug: "saved-game".into(),
                description: Some("Persistent game".into()),
                icon: Some("gamepad".into()),
                ..Default::default()
            },
        )
        .expect("save app");
    assert!(saved_resp.instance.saved);
    assert_eq!(saved_resp.instance.slug.as_deref(), Some("saved-game"));
    assert!(!old_ephemeral_path.exists());

    let saved_dir =
        store::global_saved_app_dir(&fixture.service.agent_pad_data_dir, "saved-game").unwrap();
    assert!(saved_dir.join("domios-app.json").is_file());
    assert!(saved_dir.join("index.html").is_file());

    apps.close(&fixture.service, Some(&tab_a), &to_save.app_id)
        .expect("close saved app");
    assert!(
        saved_dir.join("domios-app.json").is_file(),
        "saved app directory must survive close"
    );

    let fresh_registry = super::WorkspaceAppsRegistry::new();
    let snapshot = fresh_registry
        .list(
            &fixture.service,
            &ListAppsFilter {
                workspace_id: Some(ws_id),
                ..Default::default()
            },
        )
        .expect("list saved after restart");
    assert_eq!(snapshot.saved.len(), 1);
    assert_eq!(snapshot.saved[0].slug, "saved-game");
}

#[test]
fn agent_cannot_open_directory_outside_workspace_or_agent_pad() {
    let ws_temp = tempfile::tempdir().unwrap();
    let outside_temp = tempfile::tempdir().unwrap();
    fs::write(outside_temp.path().join("index.html"), "<h1>Outside</h1>").unwrap();

    let (fixture, _, tab_a, _) =
        fixture_with_two_tabs(Some(ws_temp.path().to_string_lossy().into_owned()));
    let apps = fixture.service.workspace_apps();

    let err = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Escape".into()),
                description: Some("Escape test".into()),
                icon: Some("shield".into()),
                dir: Some(outside_temp.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
            7686,
        )
        .unwrap_err();
    assert!(matches!(err, WorkspaceAppError::Forbidden(_)));

    let pad = crate::service::agent_pad::AgentPad::create(
        &fixture.service.agent_pad_data_dir,
        &tab_a,
        AgentPadRole::Worker,
    )
    .unwrap();
    let pad_app = pad.path().join("mini-app");
    fs::create_dir_all(&pad_app).unwrap();
    fs::write(pad_app.join("index.html"), "<h1>Pad App</h1>").unwrap();

    let ok = apps.open(
        &fixture.service,
        Some(&tab_a),
        OpenWorkspaceAppRequest {
            title: Some("Pad".into()),
            description: Some("Pad mini app".into()),
            icon: Some("box".into()),
            dir: Some(pad_app.to_string_lossy().into_owned()),
            ..Default::default()
        },
        7686,
    );
    assert!(ok.is_ok());
}

#[test]
fn exclusive_control_singleton_launch_bind_and_events() {
    let (fixture, ws_id, tab_a, tab_b) = fixture_with_two_tabs(None);
    let apps = fixture.service.workspace_apps();

    let opened = apps
        .open(
            &fixture.service,
            Some(&tab_a),
            OpenWorkspaceAppRequest {
                title: Some("Board".into()),
                description: Some("Shared board".into()),
                icon: Some("layout".into()),
                url: Some("http://127.0.0.1:4123".into()),
                ..Default::default()
            },
            7686,
        )
        .expect("tab a opens app");
    assert_eq!(opened.controller_tab_id.as_deref(), Some(tab_a.as_str()));
    assert_eq!(opened.controller_tab_title.as_deref(), Some("Alpha"));

    let err = apps
        .post_message(
            &fixture.service,
            Some(&tab_b),
            &opened.app_id,
            None,
            json!({"x": 1}),
        )
        .unwrap_err();
    assert!(matches!(
        err,
        WorkspaceAppError::ControlledByAnotherTab {
            controller_tab_id: Some(ref id),
            controller_tab_title: Some(ref title)
        } if id == &tab_a && title == "Alpha"
    ));
    assert!(matches!(
        apps.reload(&fixture.service, Some(&tab_b), &opened.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.close(&fixture.service, Some(&tab_b), &opened.app_id),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.bind(
            &fixture.service,
            Some(&tab_a),
            &opened.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(tab_b.clone()),
                scope: None,
            }
        ),
        Err(WorkspaceAppError::OwnerOnly(_))
    ));

    apps.save(
        &fixture.service,
        Some(&tab_a),
        &opened.app_id,
        SaveWorkspaceAppRequest {
            slug: "board".into(),
            ..Default::default()
        },
    )
    .expect("save board");

    let second = apps
        .launch(
            &fixture.service,
            Some(&tab_b),
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: None,
                slug: "board".into(),
                url: None,
            },
            7686,
        )
        .expect("second tab can launch its own independent instance of the same saved app");
    assert_ne!(second.app_id, opened.app_id);
    assert_eq!(second.slug.as_deref(), Some("board"));
    assert_eq!(second.controller_tab_id.as_deref(), Some(tab_b.as_str()));
    assert_eq!(second.controller_tab_title.as_deref(), Some("Beta"));

    let alpha_second = apps
        .launch(
            &fixture.service,
            Some(&tab_a),
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                scope: None,
                slug: "board".into(),
                url: None,
            },
            7686,
        )
        .expect("reopening a saved app reuses the tab's existing instance");
    assert_eq!(alpha_second.app_id, opened.app_id);
    assert_ne!(alpha_second.app_id, second.app_id);
    assert_eq!(
        alpha_second.controller_tab_id.as_deref(),
        Some(tab_a.as_str())
    );

    let rebound = apps
        .bind(
            &fixture.service,
            None,
            &opened.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(tab_b.clone()),
                scope: None,
            },
        )
        .expect("owner transfers control to tab b");
    assert_eq!(rebound.controller_tab_id.as_deref(), Some(tab_b.as_str()));
    assert_eq!(rebound.controller_tab_title.as_deref(), Some("Beta"));

    apps.post_message(
        &fixture.service,
        Some(&tab_b),
        &opened.app_id,
        None,
        json!({"cmd": "ping"}),
    )
    .expect("tab b can now post");

    let state_res = apps
        .update_state(
            &fixture.service,
            Some(&tab_b),
            &opened.app_id,
            Some(json!({"score": 42})),
        )
        .expect("tab b updates state");
    assert_eq!(state_res.state, Some(json!({"score": 42})));

    let recorded = fixture.ui.0.lock().clone();
    assert!(recorded
        .iter()
        .any(|(ev, _)| ev == "workspace-apps-changed"));
    assert!(recorded.iter().any(|(ev, payload)| {
        ev == "workspace-app-message" && payload["payload"] == json!({"cmd": "ping"})
    }));
    assert!(recorded.iter().any(|(ev, payload)| {
        ev == "workspace-app-state" && payload["state"] == json!({"score": 42})
    }));

    assert!(matches!(
        apps.delete_saved(&fixture.service, Some(&tab_b), Some(&ws_id), "board"),
        Err(WorkspaceAppError::OwnerOnly(_))
    ));
    apps.delete_saved(&fixture.service, None, Some(&ws_id), "board")
        .expect("owner deletes saved app");
    let after = apps
        .list(
            &fixture.service,
            &ListAppsFilter {
                workspace_id: Some(ws_id),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(after.active.is_empty());
    assert!(after.saved.is_empty());
}

#[tokio::test]
async fn mesh_apps_isolated_proxy_streams_range_206_with_owner_signature_and_blocks_traversal() {
    use axum::{
        extract::{Path as AxumPath, Request},
        http::{header, HeaderValue, StatusCode},
        response::IntoResponse,
        routing::get,
        Router,
    };
    use std::collections::HashMap;
    use std::sync::Arc;

    let (fixture, _, _, _) = fixture_with_two_tabs(None);
    let mesh = fixture
        .service
        .try_ext::<crate::MeshStateHandle>()
        .expect("fixture mesh handle")
        .clone();
    let (viewer_id, viewer_pubkey) = {
        let guard = mesh.lock();
        let (id, priv_key) = guard
            .signing_credentials()
            .expect("viewer signing credentials");
        let pub_key = crate::mesh::crown::public_key_from_private(&priv_key).expect("pubkey");
        (id, pub_key)
    };

    let known_keys = Arc::new(HashMap::from([(viewer_id.clone(), viewer_pubkey)]));
    let keys_for_route = Arc::clone(&known_keys);
    let fake_peer_router = Router::new().route(
        "/api/apps/{app_id}/content/{*rel_path}",
        get(
            move |AxumPath((app_id, rel_path)): AxumPath<(String, String)>, req: Request| {
                let keys = Arc::clone(&keys_for_route);
                async move {
                    let auth = req
                        .headers()
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix("Bearer "))
                        .unwrap_or("");
                    let claims = crate::mesh::crown::verify_request_claims(auth, &keys)
                        .expect("owner mesh signature must verify");
                    assert_eq!(
                        claims.origin,
                        crate::mesh::crown::AuthenticatedOrigin::Owner
                    );
                    assert!(claims.agent.is_none());
                    assert_eq!(app_id, "app_remote");
                    assert_eq!(rel_path, "model.glb");
                    let range = req
                        .headers()
                        .get(header::RANGE)
                        .and_then(|v| v.to_str().ok());
                    // Local tooling fetches the whole file; the browser asks for a range.
                    let Some(range) = range else {
                        let mut full = (StatusCode::OK, "0123456789").into_response();
                        full.headers_mut().insert(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("model/gltf-binary"),
                        );
                        return full;
                    };
                    assert_eq!(range, "bytes=2-5");
                    let mut resp = (StatusCode::PARTIAL_CONTENT, "2345").into_response();
                    let headers = resp.headers_mut();
                    headers.insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("model/gltf-binary"),
                    );
                    headers.insert(
                        header::CONTENT_RANGE,
                        HeaderValue::from_static("bytes 2-5/10"),
                    );
                    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                    headers.insert(
                        header::SET_COOKIE,
                        HeaderValue::from_static("session=must-strip"),
                    );
                    resp
                }
            },
        ),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let peer_addr = listener.local_addr().unwrap();
    let peer_server = tokio::spawn(async move {
        axum::serve(listener, fake_peer_router).await.unwrap();
    });

    let (_, peer_pubkey) = crate::mesh::crown::generate_peer_keypair();
    mesh.lock()
        .insert_account_peer_for_test(crate::mesh::types::PairedPeer {
            instance_id: "peer-blackstar".into(),
            instance_name: "BLACKSTAR".into(),
            addresses: vec![crate::mesh::types::PeerAddress::from_ip("127.0.0.1")],
            api_port: peer_addr.port(),
            public_key: peer_pubkey,
            paired_at: "now".into(),
            last_seen: None,
            online: true,
            is_primary: false,
            access_level: crate::mesh::types::AccessLevel::Full,
            domios_version: None,
            domios_build: None,
            web_ui: None,
            relay_protocol_version: crate::mesh::types::RELAY_PROTOCOL_VERSION,
            consecutive_misses: 0,
            last_active_ms: None,
        });

    let apps = fixture.service.workspace_apps();
    let mesh_origin = apps
        .ensure_mesh_app_origin(
            &fixture.service,
            Some(mesh.clone()),
            "peer-blackstar",
            "app_remote",
            None,
        )
        .expect("isolated origin");
    let mesh_port = apps
        .mesh_app_site_port("peer-blackstar", "app_remote")
        .expect("the remote app has its own site");
    assert!(mesh_origin.ends_with(&format!(":{mesh_port}")));
    if cfg!(windows) {
        let host = super::app_server::origin::localhost_site_host(
            &super::app_server::origin::SiteKey::MeshApp {
                peer: "peer-blackstar".into(),
                app: "app_remote".into(),
            },
        );
        assert_eq!(mesh_origin, format!("http://{host}:{mesh_port}"));
    }
    // The OS resolver may not resolve `*.localhost`, so connect by IP and name the site in Host.
    // Local tooling (an agent's curl) reaches a remote app through the loopback IP as well.
    let site_host = mesh_origin.trim_start_matches("http://").to_string();
    let origin = if cfg!(windows) {
        format!("http://127.0.0.1:{mesh_port}")
    } else {
        mesh_origin.clone()
    };
    if cfg!(windows) {
        let tooling = reqwest::Client::new()
            .get(format!(
                "{origin}/mesh-apps/peer-blackstar/app_remote/model.glb"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(tooling.status(), 200, "local tooling reaches remote apps");
        assert_eq!(tooling.text().await.unwrap(), "0123456789");
    } else if cfg!(target_os = "linux") {
        assert!(
            site_host.starts_with("127.0.") && !site_host.starts_with("127.0.0.1:"),
            "a dedicated Linux site is addressed by its own loopback IP: {site_host}"
        );
    } else {
        assert_eq!(
            mesh_origin,
            format!("http://127.0.0.1:{mesh_port}"),
            "a dedicated macOS site is addressed by its own port"
        );
    }

    let client = reqwest::Client::new();
    let resp = client
        .get(format!(
            "{origin}/mesh-apps/peer-blackstar/app_remote/model.glb"
        ))
        .header("host", &site_host)
        .header("range", "bytes=2-5")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(
        resp.headers().get("content-type").unwrap(),
        "model/gltf-binary"
    );
    assert_eq!(resp.headers().get("content-range").unwrap(), "bytes 2-5/10");
    assert_eq!(resp.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
    assert!(resp.headers().get("set-cookie").is_none());
    assert_eq!(resp.bytes().await.unwrap().as_ref(), b"2345");

    let traversal_status = raw_http_status_on(
        &origin,
        &site_host,
        "/mesh-apps/peer-blackstar/app_remote/%2e%2e/secret.txt",
    )
    .await;
    assert_eq!(traversal_status, 403);

    let unknown_peer = client
        .get(format!(
            "{origin}/mesh-apps/unknown-peer/app_remote/index.html"
        ))
        .header("host", &site_host)
        .send()
        .await
        .unwrap();
    assert_eq!(
        unknown_peer.status(),
        421,
        "another remote app's path is never served on this site"
    );

    let bridge_res = client
        .get(format!("{origin}/__domios/bridge.js"))
        .header("host", &site_host)
        .send()
        .await
        .unwrap();
    assert_eq!(bridge_res.status(), 200);
    assert!(bridge_res.text().await.unwrap().contains("mesh-apps"));

    peer_server.abort();
}

#[tokio::test]
async fn proxy_local_url_content_forwards_range_and_strips_hop_by_hop_headers() {
    use axum::{
        http::{header, HeaderMap, HeaderValue, Method, StatusCode},
        response::IntoResponse,
        routing::get,
        Router,
    };

    let upstream_router = Router::new().route(
        "/assets/data.bin",
        get(|headers: HeaderMap| async move {
            assert_eq!(
                headers.get(header::RANGE).and_then(|v| v.to_str().ok()),
                Some("bytes=0-3")
            );
            let mut resp = (StatusCode::PARTIAL_CONTENT, "ABCD").into_response();
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            resp.headers_mut().insert(
                header::CONTENT_RANGE,
                HeaderValue::from_static("bytes 0-3/8"),
            );
            resp.headers_mut()
                .insert(header::SET_COOKIE, HeaderValue::from_static("secret=1"));
            resp
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        axum::serve(listener, upstream_router).await.unwrap();
    });

    let mut req_headers = HeaderMap::new();
    req_headers.insert(header::RANGE, HeaderValue::from_static("bytes=0-3"));
    let resp = super::app_server::proxy_local_url_content(
        &format!("http://127.0.0.1:{port}/index.html"),
        Some("assets/data.bin"),
        None,
        &[7685, 7686],
        Method::GET,
        req_headers,
    )
    .await;
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resp.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/octet-stream"
    );
    assert_eq!(
        resp.headers().get(header::CONTENT_RANGE).unwrap(),
        "bytes 0-3/8"
    );
    assert_eq!(
        resp.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
    assert!(resp.headers().get(header::SET_COOKIE).is_none());
    let body = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
    assert_eq!(body.as_ref(), b"ABCD");

    let bad = super::app_server::proxy_local_url_content(
        &format!("http://127.0.0.1:{port}/index.html"),
        Some("../secret"),
        None,
        &[7685, 7686],
        Method::GET,
        HeaderMap::new(),
    )
    .await;
    assert_eq!(bad.status(), StatusCode::FORBIDDEN);

    server.abort();
}

#[test]
fn open_handles_validation_deduplicates_normalizes_and_enforces_limits() {
    let valid = validate_open_handles(&[
        " CheckIn ".into(),
        "todo_done".into(),
        "checkin".into(),
        "v1.ping-2".into(),
        "*".into(),
    ])
    .expect("valid open handles");
    assert_eq!(valid, vec!["checkin", "todo_done", "v1.ping-2", "*"]);

    let max_ok: Vec<String> = (0..32).map(|i| format!("h_{i}")).collect();
    assert_eq!(validate_open_handles(&max_ok).unwrap().len(), 32);

    let too_many: Vec<String> = (0..33).map(|i| format!("h_{i}")).collect();
    assert!(matches!(
        validate_open_handles(&too_many),
        Err(WorkspaceAppError::BadRequest(_))
    ));

    for bad in [
        "",
        "   ",
        "-leading",
        "_leading",
        ".leading",
        "bad name",
        "bad/slash",
        "**",
        &"a".repeat(65),
    ] {
        assert!(
            matches!(
                validate_open_handles(&[bad.to_string()]),
                Err(WorkspaceAppError::BadRequest(_))
            ),
            "expected handle '{bad}' to be rejected"
        );
    }
}

#[test]
fn open_handles_authorize_same_workspace_non_controllers_block_foreign_workspace_and_persist() {
    let mut mux = MultiplexerState::empty();
    let ws_a = mux.create_workspace("Main".into(), None);
    let ws_b = mux.create_workspace("Other".into(), None);
    let tab_controller = mux.create_tab(&ws_a.id).expect("controller tab");
    let tab_peer = mux.create_tab(&ws_a.id).expect("same-workspace peer tab");
    let tab_foreign = mux.create_tab(&ws_b.id).expect("foreign-workspace tab");
    if let Some(tab) = mux.get_tab_mut(&tab_controller) {
        tab.title = "Lead".into();
    }
    if let Some(tab) = mux.get_tab_mut(&tab_peer) {
        tab.title = "Scout".into();
    }
    if let Some(tab) = mux.get_tab_mut(&tab_foreign) {
        tab.title = "Outsider".into();
    }
    let fixture = ServiceFixture::new(mux);
    let apps = fixture.service.workspace_apps();

    let opened = apps
        .open(
            &fixture.service,
            Some(&tab_controller),
            OpenWorkspaceAppRequest {
                title: Some("Standup Board".into()),
                description: Some("Daily standup board".into()),
                icon: Some("users".into()),
                url: Some("http://127.0.0.1:4199".into()),
                open_handles: Some(vec![
                    " CheckIn ".into(),
                    "todo_done".into(),
                    "checkin".into(),
                ]),
                ..Default::default()
            },
            7686,
        )
        .expect("open app with handles");
    assert_eq!(opened.open_handles, vec!["checkin", "todo_done"]);

    apps.post_message(
        &fixture.service,
        Some(&tab_peer),
        &opened.app_id,
        Some("checkin"),
        json!({ "status": "ready", "sender_tab_id": "spoofed" }),
    )
    .expect("same-workspace peer succeeds on declared open handle");

    let events = fixture.ui.0.lock().clone();
    let stamped = events
        .iter()
        .rev()
        .find(|(ev, _)| ev == "workspace-app-message")
        .expect("workspace-app-message emitted");
    assert_eq!(stamped.1["app_id"], opened.app_id);
    assert_eq!(stamped.1["workspace_id"], ws_a.id);
    assert_eq!(stamped.1["handle"], "checkin");
    assert_eq!(stamped.1["sender_tab_id"], tab_peer);
    assert_eq!(stamped.1["sender_tab_title"], "Scout");
    assert_eq!(
        stamped.1["payload"],
        json!({ "status": "ready", "sender_tab_id": "spoofed" })
    );

    assert!(matches!(
        apps.post_message(
            &fixture.service,
            Some(&tab_peer),
            &opened.app_id,
            Some("undeclared"),
            json!({"x": 1}),
        ),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.post_message(
            &fixture.service,
            Some(&tab_peer),
            &opened.app_id,
            None,
            json!({"x": 1}),
        ),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.set_handles(
            &fixture.service,
            Some(&tab_peer),
            &opened.app_id,
            SetWorkspaceAppOpenHandlesRequest {
                open_handles: vec!["*".into()],
            },
        ),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.post_message(
            &fixture.service,
            Some(&tab_foreign),
            &opened.app_id,
            Some("checkin"),
            json!({"x": 1}),
        ),
        Err(WorkspaceAppError::Forbidden(_))
    ));

    let wild = apps
        .set_handles(
            &fixture.service,
            Some(&tab_controller),
            &opened.app_id,
            SetWorkspaceAppOpenHandlesRequest {
                open_handles: vec!["*".into()],
            },
        )
        .expect("controller updates open_handles live");
    assert_eq!(wild.open_handles, vec!["*"]);

    apps.post_message(
        &fixture.service,
        Some(&tab_peer),
        &opened.app_id,
        Some("any_event"),
        json!({"ok": true}),
    )
    .expect("wildcard open handle allows any concrete handle from same-workspace peer");
    assert!(matches!(
        apps.post_message(
            &fixture.service,
            Some(&tab_peer),
            &opened.app_id,
            None,
            json!({"ok": true}),
        ),
        Err(WorkspaceAppError::ControlledByAnotherTab { .. })
    ));
    assert!(matches!(
        apps.post_message(
            &fixture.service,
            Some(&tab_foreign),
            &opened.app_id,
            Some("any_event"),
            json!({"ok": true}),
        ),
        Err(WorkspaceAppError::Forbidden(_))
    ));

    let saved = apps
        .save(
            &fixture.service,
            Some(&tab_controller),
            &opened.app_id,
            SaveWorkspaceAppRequest {
                slug: "standup-board".into(),
                open_handles: Some(vec!["checkin".into(), "status.update".into()]),
                ..Default::default()
            },
        )
        .expect("save app with open_handles");
    assert_eq!(
        saved.instance.open_handles,
        vec!["checkin", "status.update"]
    );
    assert_eq!(
        saved.saved_app.open_handles,
        vec!["checkin", "status.update"]
    );

    let relaunched = apps
        .launch(
            &fixture.service,
            Some(&tab_controller),
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_a.id),
                scope: None,
                slug: "standup-board".into(),
                url: None,
            },
            7686,
        )
        .expect("launch saved app");
    assert_eq!(relaunched.open_handles, vec!["checkin", "status.update"]);
}

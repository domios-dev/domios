use std::fs;

use serde_json::json;

use super::app_server::{content_type_for_path, inject_bridge_script};
use super::store;
use super::types::{
    BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest,
    SaveWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource,
};
use super::validation::{resolve_safe_file, validate_local_url, validate_slug, PathResolveError};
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
        "http://192.168.1.10:3000",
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
                title: Some("Media Demo".into()),
                html: Some(
                    "<html><head><title>Demo</title></head><body>Hello</body></html>".into(),
                ),
                ..Default::default()
            },
            7686,
        )
        .expect("open ephemeral app");

    let port = apps.server_port().expect("isolated server started");
    assert_ne!(port, 7685);
    assert_ne!(port, 7686);
    assert_eq!(
        instance.serve_url,
        format!(
            "http://127.0.0.1:{port}/apps/{}/index.html",
            instance.app_id
        )
    );

    let app_dir = match &instance.source {
        WorkspaceAppSource::Dir { path, .. } => std::path::PathBuf::from(path),
        _ => panic!("expected Dir source"),
    };
    let media_bytes = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    fs::write(app_dir.join("clip.mp4"), media_bytes).unwrap();
    fs::write(app_dir.join("scene.glb"), b"glTF-binary-payload").unwrap();

    let client = reqwest::Client::new();

    let bridge_res = client
        .get(format!("http://127.0.0.1:{port}/__domios/bridge.js"))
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

    let html_res = client.get(&instance.serve_url).send().await.unwrap();
    assert_eq!(html_res.status(), 200);
    assert_eq!(html_res.headers().get("cache-control").unwrap(), "no-store");
    let html_body = html_res.text().await.unwrap();
    assert!(html_body.contains("<script src=\"/__domios/bridge.js\"></script></head>"));

    let entry_res = client
        .get(format!("http://127.0.0.1:{port}/apps/{}", instance.app_id))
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
        .get(format!(
            "http://127.0.0.1:{port}/apps/{}/clip.mp4",
            instance.app_id
        ))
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
        .get(format!(
            "http://127.0.0.1:{port}/apps/{}/clip.mp4",
            instance.app_id
        ))
        .header("range", "bytes=100-200")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_range_res.status(), 416);

    let traversal_res = client
        .get(format!(
            "http://127.0.0.1:{port}/apps/{}/sub/%2e%2e/%2e%2e/secret.txt",
            instance.app_id
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(traversal_res.status(), 403);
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
                title: None,
                description: Some("Persistent game".into()),
                icon: Some("gamepad".into()),
            },
        )
        .expect("save app");
    assert!(saved_resp.instance.saved);
    assert_eq!(saved_resp.instance.slug.as_deref(), Some("saved-game"));
    assert!(!old_ephemeral_path.exists());

    let saved_dir =
        store::saved_app_dir(&fixture.service.agent_pad_data_dir, &ws_id, "saved-game").unwrap();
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
        .list(&fixture.service, None, Some(&ws_id))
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
            title: None,
            description: None,
            icon: None,
        },
    )
    .expect("save board");

    let conflict = apps
        .launch(
            &fixture.service,
            Some(&tab_b),
            LaunchWorkspaceAppRequest {
                workspace_id: Some(ws_id.clone()),
                slug: "board".into(),
            },
            7686,
        )
        .unwrap_err();
    assert!(matches!(
        conflict,
        WorkspaceAppError::AppAlreadyRunning {
            ref app_id,
            controller_tab_id: Some(ref id),
            controller_tab_title: Some(ref title)
        } if app_id == &opened.app_id && id == &tab_a && title == "Alpha"
    ));

    let rebound = apps
        .bind(
            &fixture.service,
            None,
            &opened.app_id,
            BindWorkspaceAppRequest {
                controller_tab_id: Some(tab_b.clone()),
            },
        )
        .expect("owner transfers control to tab b");
    assert_eq!(rebound.controller_tab_id.as_deref(), Some(tab_b.as_str()));
    assert_eq!(rebound.controller_tab_title.as_deref(), Some("Beta"));

    apps.post_message(
        &fixture.service,
        Some(&tab_b),
        &opened.app_id,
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
        apps.delete_saved(&fixture.service, Some(&tab_b), &ws_id, "board"),
        Err(WorkspaceAppError::OwnerOnly(_))
    ));
    apps.delete_saved(&fixture.service, None, &ws_id, "board")
        .expect("owner deletes saved app");
    let after = apps.list(&fixture.service, None, Some(&ws_id)).unwrap();
    assert!(after.active.is_empty());
    assert!(after.saved.is_empty());
}

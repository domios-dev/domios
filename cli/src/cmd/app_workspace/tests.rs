use std::path::Path;

use clap::Parser;
use serde_json::json;

use super::*;
use crate::cmd::error_contract::{classify, ErrorCode};
use crate::local_admission::{operation_for, Operation};
use crate::transport::{transport_for, ApiVerdict, Local};
use crate::{Cli, Commands};

fn parse_action(args: &[&str]) -> AppAction {
    let cli = Cli::try_parse_from(args).expect("parse domios app command");
    match cli.command {
        Commands::App { action } => action,
        _ => panic!("expected Commands::App"),
    }
}

#[test]
fn open_request_resolves_relative_dir_and_defaults_entry() {
    let action = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Scene Editor",
        "--dir",
        "apps/editor",
        "--description",
        "3D viewer",
        "--icon",
        "box",
        "--save",
        "--slug",
        "scene-editor",
        "--workspace",
        "ws_1",
    ]);
    let cwd = Path::new(if cfg!(windows) {
        r"C:\work\proj"
    } else {
        "/work/proj"
    });
    let req = build_request(&action, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/open");
    let body = req.body.unwrap();
    assert_eq!(body["workspace_id"], "ws_1");
    assert_eq!(body["title"], "Scene Editor");
    assert_eq!(body["description"], "3D viewer");
    assert_eq!(body["icon"], "box");
    assert_eq!(
        body["dir"],
        cwd.join("apps/editor").to_string_lossy().as_ref()
    );
    assert!(body["url"].is_null());
    assert_eq!(body["entry"], "index.html");
    assert_eq!(body["save"], true);
    assert_eq!(body["slug"], "scene-editor");
}

#[test]
fn open_request_with_url_omits_dir_and_entry_and_rejects_conflicting_dir() {
    let action = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Vite Dev",
        "--url",
        "http://127.0.0.1:5173",
    ]);
    let req = build_request(&action, Path::new(".")).unwrap();
    let body = req.body.unwrap();
    assert!(body["dir"].is_null());
    assert_eq!(body["url"], "http://127.0.0.1:5173");
    assert!(body["entry"].is_null());

    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Conflict",
        "--dir",
        "./dist",
        "--url",
        "http://127.0.0.1:5173",
    ])
    .is_err());
}

#[test]
fn list_launch_save_state_reload_close_build_exact_rest_requests() {
    let list_all =
        build_request(&parse_action(&["domios", "app", "list"]), Path::new(".")).unwrap();
    assert_eq!(list_all.method, "GET");
    assert_eq!(list_all.path, "/api/apps");

    let list_ws = build_request(
        &parse_action(&["domios", "app", "list", "--workspace", "ws 1/a"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(list_ws.path, "/api/apps?workspace_id=ws%201%2Fa");

    let launch = build_request(
        &parse_action(&["domios", "app", "launch", "beat-pad", "--workspace", "ws_1"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(launch.method, "POST");
    assert_eq!(launch.path, "/api/apps/launch");
    assert_eq!(
        launch.body.unwrap(),
        json!({ "workspace_id": "ws_1", "slug": "beat-pad" })
    );

    let save = build_request(
        &parse_action(&[
            "domios",
            "app",
            "save",
            "app_1a2b3c4d",
            "--slug",
            "beat-pad",
            "--title",
            "Beat Pad",
            "--description",
            "Synth",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(save.method, "POST");
    assert_eq!(save.path, "/api/apps/app_1a2b3c4d/save");
    assert_eq!(
        save.body.unwrap(),
        json!({ "slug": "beat-pad", "title": "Beat Pad", "description": "Synth" })
    );

    let state = build_request(
        &parse_action(&["domios", "app", "state", "app_1a2b3c4d"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(state.method, "GET");
    assert_eq!(state.path, "/api/apps/app_1a2b3c4d/state");

    let reload = build_request(
        &parse_action(&["domios", "app", "reload", "app_1a2b3c4d"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(reload.method, "POST");
    assert_eq!(reload.path, "/api/apps/app_1a2b3c4d/reload");

    let close = build_request(
        &parse_action(&["domios", "app", "close", "app_1a2b3c4d"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(close.method, "DELETE");
    assert_eq!(close.path, "/api/apps/app_1a2b3c4d");
}

#[test]
fn post_validates_json_before_sending_and_allows_negative_number_payloads() {
    let valid = parse_action(&[
        "domios",
        "app",
        "post",
        "app_1a2b3c4d",
        r#"{"cmd":"play","bpm":128}"#,
    ]);
    let req = build_request(&valid, Path::new(".")).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/app_1a2b3c4d/post");
    assert_eq!(
        req.body.unwrap(),
        json!({ "payload": { "cmd": "play", "bpm": 128 } })
    );

    let negative = parse_action(&["domios", "app", "post", "app_1a2b3c4d", "-42"]);
    assert_eq!(
        build_request(&negative, Path::new("."))
            .unwrap()
            .body
            .unwrap(),
        json!({ "payload": -42 })
    );

    let invalid = parse_action(&["domios", "app", "post", "app_1a2b3c4d", "{not-json"]);
    let err = build_request(&invalid, Path::new(".")).unwrap_err();
    assert_eq!(
        classify(&err.message, err.code, err.data.as_ref()),
        ErrorCode::InvalidArgument
    );
}

#[test]
fn launch_conflict_409_and_controller_forbidden_403_format_cleanly() {
    let launch = parse_action(&["domios", "app", "launch", "synth"]);
    let conflict = format_http_error(
        &launch,
        409,
        r#"{"error":"app_already_running","app_id":"app_deadbeef","controller_tab_id":"tab_42","controller_tab_title":"Main"}"#,
    );
    assert_eq!(
        conflict.message,
        "App 'synth' is already running (app_deadbeef, bound to Main tab_42)"
    );
    assert_eq!(
        classify(&conflict.message, conflict.code, conflict.data.as_ref()),
        ErrorCode::Conflict
    );

    let owner_conflict = format_http_error(
        &launch,
        409,
        r#"{"error":"app_already_running","app_id":"app_deadbeef","controller_tab_id":null,"controller_tab_title":null}"#,
    );
    assert_eq!(
        owner_conflict.message,
        "App 'synth' is already running (app_deadbeef, Owner-only)"
    );

    let post = parse_action(&["domios", "app", "post", "app_deadbeef", "{}"]);
    let forbidden = format_http_error(
        &post,
        403,
        r#"{"error":"app_controlled_by_another_tab","controller_tab_id":"tab_99","controller_tab_title":"Builder"}"#,
    );
    assert_eq!(
        forbidden.message,
        "App 'app_deadbeef' cannot be controlled by this tab (bound to Builder tab_99)"
    );
    assert_eq!(
        classify(&forbidden.message, forbidden.code, forbidden.data.as_ref()),
        ErrorCode::Refused
    );
}

#[test]
fn human_rendering_includes_required_fields_for_list_open_and_state() {
    let list_val = json!({
        "active": [
            {
                "app_id": "app_11112222",
                "slug": "synth",
                "workspace_id": "ws_1",
                "title": "Synth",
                "saved": true,
                "serve_url": "http://127.0.0.1:51234/apps/app_11112222/index.html",
                "controller_tab_id": "tab_7",
                "controller_tab_title": "Main"
            },
            {
                "app_id": "app_33334444",
                "slug": null,
                "workspace_id": "ws_1",
                "title": "Scratch",
                "saved": false,
                "serve_url": "http://127.0.0.1:51234/apps/app_33334444/index.html",
                "controller_tab_id": null,
                "controller_tab_title": null
            }
        ],
        "saved": [
            {
                "slug": "synth",
                "workspace_id": "ws_1",
                "title": "Synth",
                "description": "WebAudio pad"
            },
            {
                "slug": "viewer",
                "workspace_id": "ws_1",
                "title": "Viewer",
                "description": null
            }
        ]
    });
    let list_out = human_lines(&parse_action(&["domios", "app", "list"]), &list_val).join("\n");
    assert!(list_out.contains("Active apps (2)"));
    assert!(list_out.contains("app_11112222"));
    assert!(list_out.contains("saved:synth"));
    assert!(list_out.contains("bound to Main tab_7"));
    assert!(list_out.contains("ephemeral"));
    assert!(list_out.contains("Owner-only"));
    assert!(list_out.contains("Saved workspace apps (2)"));
    assert!(list_out.contains("running (app_11112222)"));
    assert!(list_out.contains("stopped"));

    let open_val = json!({
        "app_id": "app_abcd1234",
        "title": "Scratch",
        "saved": false,
        "serve_url": "http://127.0.0.1:51234/apps/app_abcd1234/index.html",
        "controller_tab_id": "tab_7",
        "controller_tab_title": "Main",
        "source": {
            "kind": "dir",
            "path": "/home/me/.domios/runtime/apps/app_abcd1234",
            "entry": "index.html"
        }
    });
    let open_out = human_lines(
        &parse_action(&["domios", "app", "open", "--title", "Scratch"]),
        &open_val,
    )
    .join("\n");
    for needle in [
        "app_id: app_abcd1234",
        "serve_url: http://127.0.0.1:51234/apps/app_abcd1234/index.html",
        "controller_tab_id: tab_7 (Main)",
        "saved: false",
        "dir: /home/me/.domios/runtime/apps/app_abcd1234",
    ] {
        assert!(
            open_out.contains(needle),
            "missing {needle} in:\n{open_out}"
        );
    }

    let state_val = json!({
        "app_id": "app_abcd1234",
        "revision": 3,
        "controller_tab_id": "tab_7",
        "controller_tab_title": "Main",
        "state": { "playing": true }
    });
    let state_out = human_lines(
        &parse_action(&["domios", "app", "state", "app_abcd1234"]),
        &state_val,
    )
    .join("\n");
    assert!(state_out.contains("revision: 3"));
    assert!(state_out.contains("\"playing\": true"));
}

#[test]
fn workspace_app_actions_are_local_socket_and_agent_accessible_while_quit_stays_pre_socket() {
    let quit = Cli::try_parse_from(["domios", "app", "quit", "--exact"]).unwrap();
    assert_eq!(transport_for(&quit.command).local, Local::PreSocket);
    assert_eq!(
        operation_for(&quit.command, true),
        Some(Operation::Maintenance)
    );

    for argv in [
        vec!["domios", "app", "list"],
        vec!["domios", "app", "open", "--title", "Demo"],
        vec!["domios", "app", "launch", "demo"],
        vec!["domios", "app", "save", "app_12345678"],
        vec![
            "domios",
            "app",
            "handles",
            "app_12345678",
            "--open-handle",
            "checkin",
        ],
        vec!["domios", "app", "post", "app_12345678", "{}"],
        vec!["domios", "app", "state", "app_12345678"],
        vec!["domios", "app", "reload", "app_12345678"],
        vec!["domios", "app", "close", "app_12345678"],
    ] {
        let cli = Cli::try_parse_from(&argv).unwrap();
        let transport = transport_for(&cli.command);
        assert_eq!(transport.local, Local::Socket, "{argv:?}");
        assert!(
            matches!(transport.api_verdict, ApiVerdict::Unsupported(reason) if reason.contains("local-only")),
            "{argv:?}"
        );
        assert_eq!(
            operation_for(&cli.command, true),
            None,
            "agent tabs must be able to invoke {argv:?} without maintenance admission"
        );
    }
}

#[test]
fn open_save_post_and_handles_flags_build_exact_requests_and_render_open_handles() {
    let open = build_request(
        &parse_action(&[
            "domios",
            "app",
            "open",
            "--title",
            "Standup",
            "--open-handle",
            "checkin",
            "--open-handle",
            "todo_done",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(
        open.body.unwrap()["open_handles"],
        json!(["checkin", "todo_done"])
    );

    let save = build_request(
        &parse_action(&[
            "domios",
            "app",
            "save",
            "app_1a2b3c4d",
            "--slug",
            "standup",
            "--open-handle",
            "checkin",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(save.path, "/api/apps/app_1a2b3c4d/save");
    assert_eq!(save.body.unwrap()["open_handles"], json!(["checkin"]));

    let post = build_request(
        &parse_action(&[
            "domios",
            "app",
            "post",
            "app_1a2b3c4d",
            "--handle",
            "checkin",
            r#"{"status":"ready"}"#,
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(post.path, "/api/apps/app_1a2b3c4d/post");
    assert_eq!(
        post.body.unwrap(),
        json!({ "handle": "checkin", "payload": { "status": "ready" } })
    );

    let handles = build_request(
        &parse_action(&[
            "domios",
            "app",
            "handles",
            "app_1a2b3c4d",
            "--open-handle",
            "checkin",
            "--open-handle",
            "*",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(handles.method, "POST");
    assert_eq!(handles.path, "/api/apps/app_1a2b3c4d/handles");
    assert_eq!(
        handles.body.unwrap(),
        json!({ "open_handles": ["checkin", "*"] })
    );

    let cleared = build_request(
        &parse_action(&["domios", "app", "handles", "app_1a2b3c4d", "--clear"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(cleared.path, "/api/apps/app_1a2b3c4d/handles");
    assert_eq!(cleared.body.unwrap(), json!({ "open_handles": [] }));

    let bare_err = build_request(
        &parse_action(&["domios", "app", "handles", "app_1a2b3c4d"]),
        Path::new("."),
    )
    .unwrap_err();
    assert_eq!(
        classify(&bare_err.message, bare_err.code, bare_err.data.as_ref()),
        ErrorCode::InvalidArgument
    );

    let instance_val = json!({
        "app_id": "app_1a2b3c4d",
        "title": "Standup",
        "saved": false,
        "serve_url": "http://127.0.0.1:51234/apps/app_1a2b3c4d/index.html",
        "controller_tab_id": "tab_7",
        "controller_tab_title": "Main",
        "open_handles": ["checkin", "todo_done"]
    });
    let handles_out = human_lines(
        &parse_action(&[
            "domios",
            "app",
            "handles",
            "app_1a2b3c4d",
            "--open-handle",
            "checkin",
        ]),
        &instance_val,
    )
    .join("\n");
    assert!(handles_out.contains("open_handles: checkin, todo_done"));

    let list_val = json!({
        "active": [instance_val],
        "saved": [{
            "slug": "standup",
            "workspace_id": "ws_1",
            "title": "Standup",
            "open_handles": ["checkin"]
        }]
    });
    let list_out = human_lines(&parse_action(&["domios", "app", "list"]), &list_val).join("\n");
    assert!(list_out.contains("open_handles:[checkin, todo_done]"));
    assert!(list_out.contains("open_handles:[checkin]"));
}

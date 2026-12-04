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
        "--icon",
        "monitor",
        "--description",
        "Local Vite dev server",
        "--url",
        "http://127.0.0.1:5173",
    ]);
    let req = build_request(&action, Path::new(".")).unwrap();
    let body = req.body.unwrap();
    assert!(body["dir"].is_null());
    assert_eq!(body["url"], "http://127.0.0.1:5173");
    assert!(body["entry"].is_null());
    assert!(body.get("watch_path").is_none());

    let watched_action = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Vite Watched",
        "--icon",
        "monitor",
        "--description",
        "Local Vite dev server",
        "--url",
        "http://127.0.0.1:5173",
        "--watch-path",
        "src",
    ]);
    let cwd = Path::new(if cfg!(windows) {
        r"C:\work\proj"
    } else {
        "/work/proj"
    });
    let watched_req = build_request(&watched_action, cwd).unwrap();
    let watched_body = watched_req.body.unwrap();
    assert_eq!(
        watched_body["watch_path"],
        cwd.join("src").to_string_lossy().as_ref()
    );

    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Watch Without Url",
        "--icon",
        "box",
        "--description",
        "Missing --url",
        "--watch-path",
        "./src",
    ])
    .is_err());

    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Conflict",
        "--icon",
        "box",
        "--description",
        "Conflict test",
        "--dir",
        "./dist",
        "--url",
        "http://127.0.0.1:5173",
    ])
    .is_err());

    // Missing required --icon or --description fails clap parsing.
    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Missing Icon",
        "--description",
        "Has description",
    ])
    .is_err());
    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Missing Desc",
        "--icon",
        "box",
    ])
    .is_err());

    // Blank --icon or --description fails request building with InvalidArgument.
    let blank_icon = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Blank Icon",
        "--icon",
        "   ",
        "--description",
        "Valid description",
    ]);
    let err = build_request(&blank_icon, Path::new(".")).unwrap_err();
    assert_eq!(
        classify(&err.message, err.code, err.data.as_ref()),
        ErrorCode::InvalidArgument
    );

    let blank_desc = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Blank Desc",
        "--icon",
        "box",
        "--description",
        "   ",
    ]);
    let err = build_request(&blank_desc, Path::new(".")).unwrap_err();
    assert_eq!(
        classify(&err.message, err.code, err.data.as_ref()),
        ErrorCode::InvalidArgument
    );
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
        "scope": { "kind": "tab", "tab_id": "tab_7" },
        "icon": "sparkles",
        "description": "Quick scratch pad",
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
        &parse_action(&[
            "domios",
            "app",
            "open",
            "--title",
            "Scratch",
            "--icon",
            "sparkles",
            "--description",
            "Quick scratch pad",
        ]),
        &open_val,
    )
    .join("\n");
    for needle in [
        "app_id: app_abcd1234",
        "scope: tab:tab_7",
        "icon: sparkles",
        "description: Quick scratch pad",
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
        vec![
            "domios",
            "app",
            "open",
            "--title",
            "Demo",
            "--icon",
            "box",
            "--description",
            "Demo app",
        ],
        vec!["domios", "app", "launch", "demo"],
        vec!["domios", "app", "install", "demo", "--scope", "general"],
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
            "--icon",
            "users",
            "--description",
            "Standup tracker",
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

#[test]
fn scoped_open_launch_install_list_and_bundled_errors_build_exact_wire_contracts() {
    let open_team = build_request(
        &parse_action(&[
            "domios",
            "app",
            "open",
            "--title",
            "Office 3D",
            "--icon",
            "rocket",
            "--description",
            "3D office view",
            "--scope",
            "team",
            "--team",
            "team_alpha",
            "--bundled-by-team",
            "team_alpha",
        ]),
        Path::new("."),
    )
    .unwrap();
    let body = open_team.body.unwrap();
    assert_eq!(
        body["scope"],
        json!({ "kind": "team", "team_id": "team_alpha" })
    );
    assert_eq!(body["bundled_by_team"], "team_alpha");
    assert_eq!(body["icon"], "rocket");
    assert_eq!(body["description"], "3D office view");

    // --scope team without --team sends empty team_id for daemon caller-team resolution.
    let open_default_team = build_request(
        &parse_action(&[
            "domios",
            "app",
            "open",
            "--title",
            "Team Board",
            "--icon",
            "users",
            "--description",
            "Board for caller team",
            "--scope",
            "team",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(
        open_default_team.body.unwrap()["scope"],
        json!({ "kind": "team", "team_id": "" })
    );

    let launch_team = build_request(
        &parse_action(&[
            "domios",
            "app",
            "launch",
            "agent-office-3d",
            "--scope",
            "team",
            "--team",
            "team_beta",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(launch_team.path, "/api/apps/launch");
    assert_eq!(
        launch_team.body.unwrap(),
        json!({
            "workspace_id": null,
            "slug": "agent-office-3d",
            "scope": { "kind": "team", "team_id": "team_beta" }
        })
    );

    let install = build_request(
        &parse_action(&[
            "domios",
            "app",
            "install",
            "agent-office-3d",
            "--scope",
            "team",
            "--team",
            "team_beta",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(install.method, "POST");
    assert_eq!(install.path, "/api/apps/install");
    assert_eq!(
        install.body.unwrap(),
        json!({
            "slug": "agent-office-3d",
            "scope": { "kind": "team", "team_id": "team_beta" }
        })
    );

    let list_filtered = build_request(
        &parse_action(&[
            "domios",
            "app",
            "list",
            "--scope",
            "team",
            "--team",
            "team_beta",
        ]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(list_filtered.path, "/api/apps?scope=team&team_id=team_beta");

    let list_all = build_request(
        &parse_action(&["domios", "app", "list", "--all"]),
        Path::new("."),
    )
    .unwrap();
    assert_eq!(list_all.path, "/api/apps");

    assert!(Cli::try_parse_from(["domios", "app", "list", "--all", "--team", "team_a"]).is_err());

    let bundled_list_val = json!({
        "active": [{
            "app_id": "app_99990000",
            "slug": "agent-office-3d",
            "title": "Agent Office 3D",
            "icon": "rocket",
            "description": "3D office",
            "scope": { "kind": "team", "team_id": "team_alpha" },
            "bundled_by_team": "team_alpha",
            "saved": true,
            "serve_url": "http://127.0.0.1:51234/apps/app_99990000/index.html"
        }],
        "saved": [{
            "slug": "agent-office-3d",
            "title": "Agent Office 3D",
            "icon": "rocket",
            "description": "3D office",
            "scope": { "kind": "team", "team_id": "team_alpha" },
            "bundled_by_team": "team_alpha",
            "installed_scopes": [
                { "kind": "team", "team_id": "team_alpha" },
                { "kind": "team", "team_id": "team_beta" }
            ]
        }]
    });
    let rendered =
        human_lines(&parse_action(&["domios", "app", "list"]), &bundled_list_val).join("\n");
    for needle in [
        "[rocket]",
        "scope:team:team_alpha",
        "bundled_by_team:team_alpha",
        "3D office",
    ] {
        assert!(
            rendered.contains(needle),
            "missing {needle} in:\n{rendered}"
        );
    }

    let install_rendered = human_lines(
        &parse_action(&[
            "domios",
            "app",
            "install",
            "agent-office-3d",
            "--scope",
            "team",
            "--team",
            "team_beta",
        ]),
        &bundled_list_val["saved"][0],
    )
    .join("\n");
    assert!(install_rendered.contains("installed_scopes: team:team_alpha, team:team_beta"));
    assert!(install_rendered.contains("bundled_by_team: team_alpha"));

    let bundled_err = format_http_error(
        &parse_action(&[
            "domios",
            "app",
            "install",
            "agent-office-3d",
            "--scope",
            "general",
        ]),
        403,
        r#"{"error":"app_bundled_with_team","bundled_by_team":"team_alpha","message":"Cannot delete an app bundled with an installed team"}"#,
    );
    assert_eq!(
        bundled_err.message,
        "Cannot delete an app bundled with an installed team"
    );
    assert_eq!(
        classify(
            &bundled_err.message,
            bundled_err.code,
            bundled_err.data.as_ref()
        ),
        ErrorCode::Refused
    );
}

#[test]
fn open_with_managed_backend_flags_and_logs_subcommand() {
    let cwd = Path::new(if cfg!(windows) {
        r"C:\work\proj"
    } else {
        "/work/proj"
    });

    // Static dir + managed backend flags (including hyphenated --backend-arg).
    let with_dir = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "PC Monitor",
        "--icon",
        "monitor",
        "--description",
        "Live host telemetry",
        "--dir",
        "apps/pc-mon",
        "--backend-cmd",
        "node",
        "--backend-arg",
        "server.mjs",
        "--backend-arg",
        "--verbose",
        "--backend-mount",
        "/api",
        "--backend-health",
        "/api/health",
    ]);
    let req = build_request(&with_dir, cwd).expect("build dir+backend request");
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/open");
    let body = req.body.unwrap();
    assert_eq!(
        body["dir"],
        cwd.join("apps/pc-mon").to_string_lossy().as_ref()
    );
    assert_eq!(body["entry"], "index.html");
    assert!(body.get("source").is_none());
    assert_eq!(body["backend"]["command"], "node");
    assert_eq!(body["backend"]["args"], json!(["server.mjs", "--verbose"]));
    assert_eq!(body["backend"]["mount"], "/api");
    assert_eq!(body["backend"]["health_path"], "/api/health");

    // Standalone pure backend mode (no --dir, no --url).
    let pure_backend = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Py Tool",
        "--icon",
        "cpu",
        "--description",
        "Backend-rendered app",
        "--backend-cmd",
        "python3",
        "--backend-arg",
        "server.py",
    ]);
    let pure_req = build_request(&pure_backend, cwd).expect("build pure backend request");
    let pure_body = pure_req.body.unwrap();
    assert_eq!(pure_body["source"], json!({ "kind": "backend" }));
    assert!(pure_body["dir"].is_null());
    assert!(pure_body["entry"].is_null());
    assert_eq!(pure_body["backend"]["command"], "python3");
    assert_eq!(pure_body["backend"]["args"], json!(["server.py"]));
    assert_eq!(pure_body["backend"]["mount"], "/api");

    // --backend-cmd conflicts with --url, and --backend-arg requires --backend-cmd.
    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Bad",
        "--icon",
        "box",
        "--description",
        "Bad combo",
        "--url",
        "http://127.0.0.1:3000",
        "--backend-cmd",
        "node",
    ])
    .is_err());
    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "open",
        "--title",
        "Bad",
        "--icon",
        "box",
        "--description",
        "Missing cmd",
        "--backend-arg",
        "server.mjs",
    ])
    .is_err());

    // `domios app logs <APP_ID> --tail N`
    let logs_action = parse_action(&["domios", "app", "logs", "app_12345678", "--tail", "40"]);
    let logs_req = build_request(&logs_action, cwd).expect("build logs request");
    assert_eq!(logs_req.method, "GET");
    assert_eq!(logs_req.path, "/api/apps/app_12345678/backend-logs?tail=40");
    assert!(logs_req.body.is_none());

    assert_eq!(
        human_lines(
            &logs_action,
            &json!({ "app_id": "app_12345678", "lines": ["ready", "[stderr] warn"] })
        ),
        vec!["ready", "[stderr] warn"]
    );
    assert_eq!(
        human_lines(
            &logs_action,
            &json!({ "app_id": "app_12345678", "lines": [] })
        ),
        vec!["(no backend logs)"]
    );

    let cli_logs = Cli::try_parse_from(["domios", "app", "logs", "app_12345678"]).unwrap();
    assert!(matches!(
        transport_for(&cli_logs.command).local,
        Local::Socket
    ));
    assert!(matches!(
        transport_for(&cli_logs.command).api_verdict,
        ApiVerdict::Unsupported(_)
    ));
}

#[test]
fn open_and_save_discovery_flags_serialize_when_cli_and_skill() {
    let cwd = Path::new(".");
    let open_action = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Media Bench",
        "--icon",
        "film",
        "--description",
        "Timeline video editor",
        "--when",
        "make a short video",
        "--when",
        "edit video timeline",
        "--cli",
        "vs",
        "--cli-help",
        "vs --help",
        "--skill",
        "video-studio",
        "--save",
        "--slug",
        "media-bench",
    ]);
    let open_req = build_request(&open_action, cwd).unwrap();
    let open_body = open_req.body.unwrap();
    assert_eq!(
        open_body["when"],
        json!(["make a short video", "edit video timeline"])
    );
    assert_eq!(
        open_body["cli"],
        json!({ "command": "vs", "help": "vs --help" })
    );
    assert_eq!(open_body["skill"], "video-studio");

    let save_action = parse_action(&[
        "domios",
        "app",
        "save",
        "app_ba80dfe3",
        "--slug",
        "video-studio",
        "--when",
        "make a short video",
        "--cli",
        "vs",
        "--cli-help",
        "vs --help",
        "--skill",
        "video-studio",
    ]);
    let save_req = build_request(&save_action, cwd).unwrap();
    assert_eq!(save_req.path, "/api/apps/app_ba80dfe3/save");
    let save_body = save_req.body.unwrap();
    assert_eq!(save_body["slug"], "video-studio");
    assert_eq!(save_body["when"], json!(["make a short video"]));
    assert_eq!(
        save_body["cli"],
        json!({ "command": "vs", "help": "vs --help" })
    );
    assert_eq!(save_body["skill"], "video-studio");

    // Omitting discovery flags omits keys so hot-upgrade/re-save preserves existing metadata.
    let save_minimal = parse_action(&["domios", "app", "save", "app_ba80dfe3"]);
    let minimal_body = build_request(&save_minimal, cwd).unwrap().body.unwrap();
    assert!(minimal_body.get("when").is_none());
    assert!(minimal_body.get("cli").is_none());
    assert!(minimal_body.get("skill").is_none());

    // --cli-help without --cli is rejected by clap.
    assert!(Cli::try_parse_from([
        "domios",
        "app",
        "save",
        "app_ba80dfe3",
        "--cli-help",
        "vs --help",
    ])
    .is_err());

    let lines = human_lines(
        &save_action,
        &json!({
            "app_id": "app_ba80dfe3",
            "title": "Video Studio",
            "scope": { "kind": "team", "team_id": "team_1" },
            "icon": "film",
            "description": "Multi-track video editor",
            "serve_url": "http://127.0.0.1:5000/apps/app_ba80dfe3/index.html",
            "saved": true,
            "slug": "video-studio",
            "when": ["make a short video", "edit video"],
            "cli": { "command": "vs", "help": "vs --help" },
            "skill": "video-studio"
        }),
    );
    assert!(lines
        .iter()
        .any(|line| line == "when: make a short video | edit video"));
    assert!(lines.iter().any(|line| line == "cli: vs (help: vs --help)"));
    assert!(lines.iter().any(|line| line == "skill: video-studio"));
}

#[test]
fn fork_command_builds_request_and_formats_summary_and_bundled_refusals() {
    let cwd = Path::new(if cfg!(windows) {
        r"C:\work\proj"
    } else {
        "/work/proj"
    });
    let action = parse_action(&[
        "domios",
        "app",
        "fork",
        "video-studio",
        "--slug",
        "video-studio-custom",
        "--dir",
        "apps/video-studio-custom",
        "--title",
        "Custom Studio",
        "--scope",
        "team",
        "--team",
        "team_1",
        "--launch",
    ]);
    let req = build_request(&action, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/fork");
    let body = req.body.unwrap();
    assert_eq!(body["slug"], "video-studio");
    assert_eq!(body["new_slug"], "video-studio-custom");
    assert_eq!(
        body["dir"],
        cwd.join("apps/video-studio-custom")
            .to_string_lossy()
            .as_ref()
    );
    assert_eq!(body["title"], "Custom Studio");
    assert_eq!(
        body["scope"],
        json!({ "kind": "team", "team_id": "team_1" })
    );
    assert_eq!(body["launch"], true);

    let lines = human_lines(
        &action,
        &json!({
            "saved_app": {
                "slug": "video-studio-custom",
                "title": "Custom Studio",
                "scope": { "kind": "team", "team_id": "team_1" },
                "forked_from": { "slug": "video-studio", "revision": 2 }
            },
            "dir": "/work/proj/apps/video-studio-custom",
            "instance": {
                "app_id": "app_99999999",
                "serve_url": "http://127.0.0.1:5000/apps/app_99999999/index.html"
            }
        }),
    );
    assert!(lines.iter().any(|l| l == "slug: video-studio-custom"));
    assert!(lines.iter().any(|l| l == "forked_from: video-studio@r2"));
    assert!(lines.iter().any(|l| l == "app_id: app_99999999"));

    let plugin_err = format_http_error(
        &action,
        403,
        r#"{"error":"app_bundled_with_plugin","bundled_by_plugin":"demo","message":"App 'demo' is bundled with plugin 'Demo' and is read-only; fork it first with `domios app fork demo`."}"#,
    );
    assert!(plugin_err.message.contains("domios app fork demo"));

    let core_err = format_http_error(
        &action,
        403,
        r#"{"error":"app_is_core","slug":"canvas","message":"Cannot delete core app 'canvas'; fork it first with `domios app fork canvas`."}"#,
    );
    assert!(core_err.message.contains("domios app fork canvas"));

    let listed = list_lines(&json!({
        "active": [],
        "saved": [{ "slug": "canvas", "title": "Canvas", "icon": "layout", "core": true, "scope": { "kind": "general" }, "description": "Visual board" }]
    }));
    assert!(listed
        .iter()
        .any(|l| l.contains("canvas") && l.contains("[core]")));
}

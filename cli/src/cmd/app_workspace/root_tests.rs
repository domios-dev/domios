use std::path::Path;

use clap::Parser;
use serde_json::json;

use crate::args::app::AppAction;
use crate::args::cli::{Cli, Commands};

use super::format_http_error;
use super::human::human_lines;
use super::requests::build_request;

fn parse_action(args: &[&str]) -> AppAction {
    let cli = Cli::try_parse_from(args).expect("parse cli args");
    match cli.command {
        Commands::App { action } => action,
        _ => panic!("expected Commands::App"),
    }
}

#[test]
fn app_root_show_builds_get_request_and_formats_human_lines() {
    let action = parse_action(&["domios", "app", "root", "show"]);
    let req = build_request(&action, Path::new("/work")).unwrap();
    assert_eq!(req.method, "GET");
    assert_eq!(req.path, "/api/apps/root");
    assert_eq!(req.body, None);

    let out = human_lines(
        &action,
        &json!({
            "root": "/mnt/fast/domios-apps",
            "default_root": "/home/me/.domios",
            "is_default": false,
            "saved_dir": "/mnt/fast/domios-apps/apps",
            "data_dir": "/mnt/fast/domios-apps/apps-data",
            "runtime_dir": "/mnt/fast/domios-apps/runtime/apps",
            "previous_root": "/home/me/.domios",
            "origin_port": {
                "preferred": 17685,
                "strategy": "localhost_subdomain",
                "stable_across_restarts": false,
                "shared_port": 51234,
                "fallback": { "preferred": 17685, "reason": "address in use" }
            }
        }),
    )
    .join("\n");
    assert!(out.contains("origin_port: 17685 (listening on 51234)"));
    assert!(out.contains("origin_port_warning: 17685 unavailable (address in use)"));
    assert!(out.contains(
        "origin_strategy: localhost_subdomain (app origins and storage change on restart)"
    ));
    assert!(out.contains("root: /mnt/fast/domios-apps (custom)"));
    assert!(out.contains("saved_dir: /mnt/fast/domios-apps/apps"));
    assert!(out.contains("data_dir: /mnt/fast/domios-apps/apps-data"));
    assert!(out.contains("previous_root: /home/me/.domios"));
}

#[test]
fn app_root_set_builds_post_request_for_path_tilde_and_default() {
    let cwd = if cfg!(windows) {
        Path::new(r"C:\work")
    } else {
        Path::new("/work")
    };
    let abs_target = if cfg!(windows) {
        r"C:\mnt\fast\domios-apps"
    } else {
        "/mnt/fast/domios-apps"
    };
    let abs = parse_action(&["domios", "app", "root", "set", abs_target]);
    let req = build_request(&abs, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/root");
    assert_eq!(req.body, Some(json!({ "path": abs_target })));

    let rel = parse_action(&["domios", "app", "root", "set", "my-apps"]);
    let rel_req = build_request(&rel, cwd).unwrap();
    assert_eq!(
        rel_req.body,
        Some(json!({ "path": cwd.join("my-apps").to_string_lossy().into_owned() }))
    );

    let tilde = parse_action(&["domios", "app", "root", "set", "~/DomiosApps"]);
    let tilde_req = build_request(&tilde, cwd).unwrap();
    assert_eq!(tilde_req.body, Some(json!({ "path": "~/DomiosApps" })));

    let reset = parse_action(&["domios", "app", "root", "set", "--default"]);
    let reset_req = build_request(&reset, cwd).unwrap();
    assert_eq!(reset_req.method, "POST");
    assert_eq!(reset_req.path, "/api/apps/root");
    assert_eq!(reset_req.body, Some(json!({ "path": null })));

    let moved_out = human_lines(
        &abs,
        &json!({
            "changed": true,
            "root": "/mnt/fast/domios-apps",
            "files_copied": 7,
            "bytes_copied": 4096,
            "backends_restarted": 2,
            "previous_root": "/home/me/.domios"
        }),
    )
    .join("\n");
    assert!(moved_out.contains("Moved apps folder to /mnt/fast/domios-apps"));
    assert!(moved_out.contains("files_copied: 7 (4096 bytes, verified)"));
    assert!(moved_out.contains("backends_restarted: 2"));
    assert!(moved_out.contains("old_folder_kept: /home/me/.domios"));
}

#[test]
fn app_root_typed_refusals_surface_clean_error_message() {
    let action = parse_action(&["domios", "app", "root", "set", "/tmp/nonempty"]);
    let err = format_http_error(
        &action,
        409,
        r#"{"error":"target_not_empty","message":"Target folder '/tmp/nonempty' is not empty"}"#,
    );
    assert_eq!(err.message, "Target folder '/tmp/nonempty' is not empty");
    assert_eq!(
        err.data
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|v| v.as_str()),
        Some("target_not_empty")
    );
}

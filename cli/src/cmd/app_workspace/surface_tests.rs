use std::path::Path;

use clap::Parser;
use serde_json::json;

use super::*;
use crate::cmd::error_contract::{classify, ErrorCode};
use crate::{Cli, Commands};

fn parse_action(args: &[&str]) -> AppAction {
    let cli = Cli::try_parse_from(args).expect("parse domios app command");
    match cli.command {
        Commands::App { action } => action,
        _ => panic!("expected Commands::App"),
    }
}

#[test]
fn open_by_slug_dispatches_to_launch_with_optional_url() {
    let action = parse_action(&[
        "domios",
        "app",
        "open",
        "browser",
        "--url",
        "https://example.com",
    ]);
    let req = build_request(&action, Path::new(".")).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/launch");
    let body = req.body.unwrap();
    assert_eq!(body["slug"], "browser");
    assert_eq!(body["reveal"], true);
    assert_eq!(body["url"], "https://example.com");

    let bare = parse_action(&["domios", "app", "open", "browser"]);
    let bare_req = build_request(&bare, Path::new(".")).unwrap();
    assert_eq!(bare_req.method, "POST");
    assert_eq!(bare_req.path, "/api/apps/launch");
    let bare_body = bare_req.body.unwrap();
    assert_eq!(bare_body["slug"], "browser");
    assert!(bare_body.get("url").is_none());
}

#[test]
fn launch_supports_url_and_rejects_blank_url() {
    let action = parse_action(&[
        "domios",
        "app",
        "launch",
        "browser",
        "--url",
        "https://example.com/docs",
        "--workspace",
        "ws_1",
    ]);
    let req = build_request(&action, Path::new(".")).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/launch");
    let body = req.body.unwrap();
    assert_eq!(body["slug"], "browser");
    assert!(body.get("reveal").is_none());
    assert_eq!(body["url"], "https://example.com/docs");
    assert_eq!(body["workspace_id"], "ws_1");

    let blank = parse_action(&["domios", "app", "launch", "browser", "--url", "   "]);
    let err = build_request(&blank, Path::new(".")).unwrap_err();
    assert_eq!(
        classify(&err.message, err.code, err.data.as_ref()),
        ErrorCode::InvalidArgument
    );
}

#[test]
fn open_by_slug_refuses_custom_app_creation_flags() {
    for argv in [
        vec!["domios", "app", "open", "browser", "--title", "Custom"],
        vec!["domios", "app", "open", "browser", "--dir", "./app"],
        vec!["domios", "app", "open", "browser", "--icon", "globe"],
        vec!["domios", "app", "open", "browser", "--description", "Desc"],
        vec!["domios", "app", "open", "browser", "--save"],
        vec!["domios", "app", "open", "browser", "--backend-cmd", "node"],
    ] {
        assert!(
            Cli::try_parse_from(&argv).is_err(),
            "expected clap conflict for {argv:?}"
        );
    }
}

#[test]
fn surface_summary_and_list_lines_render_surface_metadata() {
    let instance = json!({
        "app_id": "surface:tab_9",
        "slug": "browser",
        "title": "Browser",
        "icon": "globe",
        "description": "Live Chromium browser",
        "scope": { "kind": "general" },
        "saved": true,
        "serve_url": "",
        "source": {
            "kind": "surface",
            "plugin_id": "browser",
            "surface_id": "browser",
            "tab_id": "tab_9"
        },
        "state": {
            "kind": "surface",
            "url": "https://example.com/"
        }
    });
    let summary = instance_summary_lines(&instance);
    assert!(summary.iter().any(|l| l == "surface: browser:browser"));
    assert!(summary.iter().any(|l| l == "tab_id: tab_9"));
    assert!(summary.iter().any(|l| l == "url: https://example.com/"));

    let list_payload = json!({
        "active": [instance],
        "saved": [{
            "id": "surface:browser:browser",
            "slug": "browser",
            "title": "Browser",
            "icon": "globe",
            "description": "Live Chromium browser",
            "scope": { "kind": "general" },
            "source": {
                "kind": "surface",
                "plugin_id": "browser",
                "surface_id": "browser"
            }
        }]
    });
    let lines = list_lines(&list_payload);
    assert!(lines
        .iter()
        .any(|l| l.contains("surface:tab_9") && l.contains("[surface]")));
    assert!(lines
        .iter()
        .any(|l| l.contains("browser") && l.contains("[surface]")));
}

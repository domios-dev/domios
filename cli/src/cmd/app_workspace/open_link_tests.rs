use std::path::Path;

use clap::Parser;
use serde_json::json;

use super::*;
use crate::cmd::error_contract::{classify, ErrorCode};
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
fn open_link_request_builds_expected_payload_and_scope() {
    let action = parse_action(&[
        "domios",
        "app",
        "open-link",
        "audio-studio",
        "--object",
        "clip-42",
        "--payload",
        r#"{"timeSec":12.5}"#,
        "--handle",
        "inspect",
        "--scope",
        "team",
        "--team",
        "team_alpha",
        "--workspace",
        "ws_1",
    ]);
    let req = build_request(&action, Path::new(".")).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/open-link");
    assert_eq!(
        req.body.unwrap(),
        json!({
            "slug": "audio-studio",
            "object": "clip-42",
            "payload": { "timeSec": 12.5 },
            "handle": "inspect",
            "scope": { "kind": "team", "team_id": "team_alpha" },
            "workspace_id": "ws_1"
        })
    );

    let transport = transport_for(&Commands::App { action });
    assert_eq!(transport.local, Local::Socket);
    assert!(matches!(transport.api_verdict, ApiVerdict::Unsupported(_)));
}

#[test]
fn open_link_rejects_blank_object_and_invalid_json_payload() {
    let blank_object = parse_action(&[
        "domios",
        "app",
        "open-link",
        "audio-studio",
        "--object",
        "   ",
    ]);
    let err = build_request(&blank_object, Path::new(".")).unwrap_err();
    assert_eq!(
        classify(&err.message, err.code, err.data.as_ref()),
        ErrorCode::InvalidArgument
    );

    let bad_json = parse_action(&[
        "domios",
        "app",
        "open-link",
        "audio-studio",
        "--object",
        "clip-1",
        "--payload",
        "{not-json",
    ]);
    let err = build_request(&bad_json, Path::new(".")).unwrap_err();
    assert_eq!(
        classify(&err.message, err.code, err.data.as_ref()),
        ErrorCode::InvalidArgument
    );
}

#[test]
fn open_and_save_attach_repeatable_opens_kinds() {
    let open = parse_action(&[
        "domios",
        "app",
        "open",
        "--title",
        "Audio Studio",
        "--icon",
        "music",
        "--description",
        "Audio editor",
        "--opens",
        "audio-project",
        "--opens",
        "stem",
    ]);
    let body = build_request(&open, Path::new(".")).unwrap().body.unwrap();
    assert_eq!(body["opens"], json!(["audio-project", "stem"]));

    let save = parse_action(&[
        "domios",
        "app",
        "save",
        "app_1a2b3c4d",
        "--slug",
        "audio-studio",
        "--opens",
        "audio-project",
    ]);
    let save_body = build_request(&save, Path::new(".")).unwrap().body.unwrap();
    assert_eq!(save_body["opens"], json!(["audio-project"]));
}

#[test]
fn open_link_formats_app_not_available_with_install_hint_and_human_summary() {
    let action = parse_action(&[
        "domios",
        "app",
        "open-link",
        "audio-studio",
        "--object",
        "clip-9",
    ]);
    let err = format_http_error(
        &action,
        404,
        &json!({
            "ok": false,
            "error": "app_not_available",
            "slug": "audio-studio",
            "install_hint": "domios app install audio-studio --scope team --team team_alpha",
            "message": "App 'audio-studio' is not available in this scope"
        })
        .to_string(),
    );
    assert!(err.message.contains("app_not_available") || err.message.contains("not available"));
    assert!(err
        .message
        .contains("domios app install audio-studio --scope team --team team_alpha"));

    let lines = human_lines(
        &action,
        &json!({
            "app_id": "app_deadbeef",
            "slug": "audio-studio",
            "object": "clip-9",
            "handle": "open",
            "reused": true,
            "instance": {
                "app_id": "app_deadbeef",
                "title": "Audio Studio",
                "slug": "audio-studio",
                "scope": { "kind": "team", "team_id": "team_alpha" },
                "serve_url": "http://127.0.0.1:41234",
                "opens": ["audio-project"]
            }
        }),
    );
    assert!(lines.iter().any(|line| line == "reused: true"));
    assert!(lines.iter().any(|line| line == "slug: audio-studio"));
    assert!(lines.iter().any(|line| line == "object: clip-9"));
    assert!(lines
        .iter()
        .any(|line| line.contains("opens: audio-project")));
}

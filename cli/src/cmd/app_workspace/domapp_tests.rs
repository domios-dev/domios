use std::path::Path;

use clap::Parser;
use serde_json::json;

use super::*;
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
fn export_request_defaults_out_to_cwd_and_respects_explicit_out() {
    let cwd = Path::new(if cfg!(windows) {
        r"C:\work\proj"
    } else {
        "/work/proj"
    });

    let action = parse_action(&["domios", "app", "export", "sprint-board"]);
    let req = build_request(&action, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/export");
    let body = req.body.unwrap();
    assert_eq!(body["slug"], "sprint-board");
    assert_eq!(
        body["out"],
        cwd.join("sprint-board.domapp").to_string_lossy().as_ref()
    );

    let custom = parse_action(&[
        "domios",
        "app",
        "export",
        "canvas",
        "--out",
        "dist/my-canvas.domapp",
    ]);
    let req = build_request(&custom, cwd).unwrap();
    assert_eq!(
        req.body.unwrap()["out"],
        cwd.join("dist/my-canvas.domapp").to_string_lossy().as_ref()
    );
}

#[test]
fn import_defaults_to_preview_and_supports_slug_scope_launch_and_yes() {
    let cwd = Path::new(if cfg!(windows) {
        r"C:\work\proj"
    } else {
        "/work/proj"
    });

    let preview_action = parse_action(&[
        "domios",
        "app",
        "import",
        "board.domapp",
        "--slug",
        "custom-board",
        "--scope",
        "team",
        "--team",
        "team_1",
    ]);
    let preview_req = build_request(&preview_action, cwd).unwrap();
    assert_eq!(preview_req.method, "POST");
    assert_eq!(preview_req.path, "/api/apps/import/preview");
    let body = preview_req.body.unwrap();
    assert_eq!(
        body["path"],
        cwd.join("board.domapp").to_string_lossy().as_ref()
    );
    assert_eq!(body["slug"], "custom-board");
    assert_eq!(
        body["scope"],
        json!({ "kind": "team", "team_id": "team_1" })
    );

    let confirm_action = parse_action(&[
        "domios",
        "app",
        "import",
        "board.domapp",
        "--scope",
        "general",
        "--launch",
        "--yes",
    ]);
    let confirm_req = build_request(&confirm_action, cwd).unwrap();
    assert_eq!(confirm_req.path, "/api/apps/import");
    let body = confirm_req.body.unwrap();
    assert_eq!(body["scope"], json!({ "kind": "general" }));
    assert_eq!(body["launch"], true);

    let cli = Cli::try_parse_from(["domios", "app", "export", "board"]).unwrap();
    let t = transport_for(&cli.command);
    assert!(matches!(t.local, Local::Socket));
    assert!(matches!(t.api_verdict, ApiVerdict::Unsupported(_)));
}

#[test]
fn human_output_and_http_errors_surface_commands_secrets_and_consent() {
    let preview_action = parse_action(&["domios", "app", "import", "tool.domapp"]);
    let preview_lines = human_lines(
        &preview_action,
        &json!({
            "slug": "tool",
            "resolved_slug": "tool-2",
            "slug_collision": true,
            "title": "Tool",
            "icon": "wrench",
            "description": "Helper",
            "entry": "index.html",
            "file_count": 3,
            "total_bytes": 1024,
            "content_hash": "sha256:abc",
            "exported_by": "1.24.0",
            "has_skill_md": true,
            "setup_command": "npm ci --omit=dev --ignore-scripts",
            "backend_command": "node server.mjs",
            "secrets": [{ "name": "OPENAI_API_KEY", "required": true }],
            "consent": {
                "required": true,
                "accepted": false,
                "reasons": ["new_grants"]
            }
        }),
    );
    let rendered = preview_lines.join("\n");
    assert!(rendered.contains("tool-2; collides with 'tool'"));
    assert!(rendered.contains("setup: npm ci --omit=dev --ignore-scripts"));
    assert!(rendered.contains("backend: node server.mjs"));
    assert!(rendered.contains("secrets: OPENAI_API_KEY"));
    assert!(rendered.contains("consent: confirmation required (new_grants)"));
    assert!(rendered.contains("confined launch profile"));

    let with_decision = human_lines(
        &preview_action,
        &json!({
            "slug": "tool",
            "resolved_slug": "tool",
            "slug_collision": false,
            "title": "Tool",
            "file_count": 1,
            "total_bytes": 64,
            "consent": {
                "required": true,
                "accepted": false,
                "reasons": ["new_grants"],
                "decision_id": "consent_123"
            }
        }),
    )
    .join("\n");
    assert!(with_decision.contains("run again with --yes"));

    let consent_err = format_http_error(
        &preview_action,
        403,
        r#"{"error":"consent_required","reasons":["new_grants"],"message":"Owner consent required"}"#,
    );
    assert_eq!(consent_err.message, "Owner consent required");
    assert_eq!(consent_err.data.unwrap()["error"], "consent_required");

    let invalid_err = format_http_error(
        &preview_action,
        422,
        r#"{"error":"invalid_package","message":"Unsupported .domapp format 'domios.domapp/99'"}"#,
    );
    assert!(invalid_err.message.contains("domios.domapp/99"));

    // Preview with skill_md_preview renders the first lines.
    let preview_with_skill = human_lines(
        &preview_action,
        &json!({
            "slug": "board",
            "resolved_slug": "board",
            "slug_collision": false,
            "title": "Board",
            "file_count": 2,
            "total_bytes": 512,
            "has_skill_md": true,
            "skill_md_preview": "# Board\nVisual planning canvas.",
            "consent": { "required": false, "accepted": true, "reasons": [] }
        }),
    )
    .join("\n");
    assert!(preview_with_skill.contains("skill_doc: SKILL.md"));
    assert!(preview_with_skill.contains("  # Board"));
    assert!(preview_with_skill.contains("  Visual planning canvas."));
}

#[test]
fn app_docs_reuses_shared_docs_route_and_renders_content() {
    let cli = Cli::try_parse_from(["domios", "app", "docs", "scene-viewer"]).expect("parse docs");
    let Commands::App {
        action: AppAction::Docs { slug },
    } = cli.command
    else {
        panic!("expected AppAction::Docs");
    };
    assert_eq!(slug, "scene-viewer");

    let action = AppAction::Docs {
        slug: "scene-viewer".into(),
    };
    let req = build_request(&action, Path::new("/tmp")).expect("docs req");
    assert_eq!(req.method, "GET");
    assert_eq!(req.path, "/api/apps/saved/scene-viewer/docs");
    assert!(req.body.is_none());

    let with_docs = human_lines(
        &action,
        &json!({
            "slug": "scene-viewer",
            "title": "Scene Viewer",
            "content": "# Scene Viewer\nUse `scene-cli`.\n"
        }),
    );
    assert_eq!(with_docs, vec!["# Scene Viewer\nUse `scene-cli`."]);
}

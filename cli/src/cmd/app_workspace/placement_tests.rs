use std::path::Path;

use clap::Parser;
use serde_json::json;

use super::*;
use crate::local_admission::operation_for;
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
fn dock_undock_and_focus_use_local_socket_and_build_expected_requests() {
    let cwd = Path::new("/repo");
    for argv in [
        vec!["domios", "app", "dock", "app_12345678", "--zone", "top"],
        vec!["domios", "app", "dock", "app_12345678", "--zone", "corner"],
        vec![
            "domios",
            "app",
            "undock",
            "app_12345678",
            "--to",
            "floating",
        ],
        vec!["domios", "app", "focus", "app_12345678"],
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

    let dock_corner = parse_action(&["domios", "app", "dock", "app_1", "--zone", "corner"]);
    let req = build_request(&dock_corner, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/app_1/dock");
    assert_eq!(req.body, Some(json!({ "zone": "bottom-right" })));
    assert_eq!(
        human_lines(
            &dock_corner,
            &json!({ "app_id": "app_1", "zone": "bottom-right" }),
        ),
        vec!["Docked app_1 in bottom-right"]
    );

    let undock_float = parse_action(&["domios", "app", "undock", "app_1", "--to", "floating"]);
    let req = build_request(&undock_float, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/app_1/undock");
    assert_eq!(req.body, Some(json!({ "target": "floating" })));
    assert_eq!(
        human_lines(
            &undock_float,
            &json!({ "app_id": "app_1", "target": "floating" }),
        ),
        vec!["Undocked app_1 to floating"]
    );

    let focus = parse_action(&["domios", "app", "focus", "app_1"]);
    let req = build_request(&focus, cwd).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/app_1/focus");
    assert!(req.body.is_none());
    assert_eq!(
        human_lines(&focus, &json!({ "app_id": "app_1" })),
        vec!["Focused app_1"]
    );
    assert_eq!(
        human_lines(
            &focus,
            &json!({ "app_id": "app_1", "zone": "top", "mode": "docked" })
        ),
        vec!["Focused app_1 (docked in top)"]
    );
    assert_eq!(
        human_lines(&focus, &json!({ "app_id": "app_1", "mode": "floating" })),
        vec!["Focused app_1 (floating)"]
    );

    let err = format_http_error(
        &dock_corner,
        403,
        r#"{"error":"app_controlled_by_another_tab","message":"Controlled by another tab"}"#,
    );
    assert!(err.message.contains("app_1"));

    let full_err = format_http_error(
        &dock_corner,
        409,
        r#"{"ok":false,"error":"zone_full","app_id":"app_1","action":"dock","message":"Dock zone 'bottom-right' already holds 2 apps"}"#,
    );
    assert!(full_err.message.contains("bottom-right"));

    let host_err = format_http_error(
        &dock_corner,
        503,
        r#"{"ok":false,"error":"placement_owner_unavailable","app_id":"app_1","action":"dock","message":"Cannot dock app 'app_1': no Domios UI placement host is connected"}"#,
    );
    assert!(host_err.message.contains("placement host"));
}

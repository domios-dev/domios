use super::*;

#[test]
fn window_label_accepts_safe_ids_and_rejects_empty_or_invalid_ids() {
    assert_eq!(
        window_label("app_pc-monitor_123").unwrap(),
        "appwin-app_pc-monitor_123"
    );
    assert_eq!(
        app_id_from_label("appwin-app_pc-monitor_123"),
        Some("app_pc-monitor_123")
    );
    assert_eq!(app_id_from_label("main"), None);
    assert_eq!(app_id_from_label("appwin-"), None);
    assert_eq!(app_id_from_label("appwin-bad/id"), None);
    assert_eq!(app_id_from_label("appwin-bad id"), None);

    for invalid in ["", " ", "bad/id", "../escape", "app?x=1", "app#hash", "a.b"] {
        assert!(
            window_label(invalid).is_err(),
            "expected '{invalid}' to be rejected"
        );
    }
    let oversized = "a".repeat(MAX_APP_ID_LEN + 1);
    assert!(window_label(&oversized).is_err());
}

#[test]
fn build_detached_app_url_preserves_dev_and_prod_paths_and_clears_prior_query_and_fragment() {
    let dev_base = Url::parse("http://localhost:1420/?rootGen=42#old").unwrap();
    let dev_built = build_detached_app_url(&dev_base, "app_42", "ws-alpha").unwrap();
    assert_eq!(
        dev_built.as_str(),
        "http://localhost:1420/?appWindow=app_42&ws=ws-alpha"
    );
    assert!(matches!(
        webview_url_for_detached(&dev_built),
        WebviewUrl::External(_)
    ));

    let prod_base = Url::parse("http://127.0.0.1:7685/bundled/index.html?view=1#section").unwrap();
    let prod_built = build_detached_app_url(&prod_base, "app-99", "ws_2").unwrap();
    assert_eq!(
        prod_built.as_str(),
        "http://127.0.0.1:7685/bundled/index.html?appWindow=app-99&ws=ws_2"
    );
    assert!(matches!(
        webview_url_for_detached(&prod_built),
        WebviewUrl::External(_)
    ));

    let custom_base = Url::parse("tauri://localhost/index.html?old=1").unwrap();
    let custom_built = build_detached_app_url(&custom_base, "app_custom", "ws-1").unwrap();
    assert_eq!(
        custom_built.as_str(),
        "tauri://localhost/index.html?appWindow=app_custom&ws=ws-1"
    );
    assert!(matches!(
        webview_url_for_detached(&custom_built),
        WebviewUrl::CustomProtocol(_)
    ));

    let win_fallback_base = Url::parse("http://tauri.localhost/index.html?old=1").unwrap();
    let win_fallback_built = build_detached_app_url(&win_fallback_base, "app_win", "ws-1").unwrap();
    assert_eq!(
        webview_url_for_detached(&win_fallback_built),
        WebviewUrl::App("index.html?appWindow=app_win&ws=ws-1".into())
    );

    assert!(build_detached_app_url(&dev_base, "bad/id", "ws-1").is_err());
}

#[test]
fn clamp_bounds_to_monitors_enforces_defaults_min_sizes_and_disconnected_monitor_clamping() {
    let primary = MonitorWorkRect {
        x: 0.0,
        y: 0.0,
        width: 1920.0,
        height: 1040.0,
    };
    let secondary = MonitorWorkRect {
        x: 1920.0,
        y: 0.0,
        width: 1440.0,
        height: 900.0,
    };

    // Defaults when omitted or non-finite.
    let defaults = clamp_bounds_to_monitors(None, None, None, None, &[primary]);
    assert_eq!(
        defaults,
        ClampedWindowBounds {
            x: None,
            y: None,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
        }
    );

    // Minimum inner size clamping.
    let tiny = clamp_bounds_to_monitors(
        Some(100.0),
        Some(100.0),
        Some(120.0),
        Some(80.0),
        &[primary],
    );
    assert_eq!(
        tiny,
        ClampedWindowBounds {
            x: Some(100.0),
            y: Some(100.0),
            width: MIN_WIDTH,
            height: MIN_HEIGHT,
        }
    );

    // Window positioned on a now-disconnected monitor to the right (x=3800) clamps back onto primary.
    let disconnected = clamp_bounds_to_monitors(
        Some(3800.0),
        Some(200.0),
        Some(960.0),
        Some(700.0),
        &[primary],
    );
    assert_eq!(disconnected.x, Some(1920.0 - 960.0));
    assert_eq!(disconnected.y, Some(200.0));
    assert_eq!(disconnected.width, 960.0);
    assert_eq!(disconnected.height, 700.0);

    // Window positioned on negative coordinates off-screen clamps onto left/top edge.
    let negative = clamp_bounds_to_monitors(
        Some(-2500.0),
        Some(-400.0),
        Some(800.0),
        Some(600.0),
        &[primary],
    );
    assert_eq!(negative.x, Some(0.0));
    assert_eq!(negative.y, Some(0.0));

    // Multi-monitor placement preserves secondary monitor coordinates cleanly.
    let on_secondary = clamp_bounds_to_monitors(
        Some(2100.0),
        Some(120.0),
        Some(900.0),
        Some(650.0),
        &[primary, secondary],
    );
    assert_eq!(
        on_secondary,
        ClampedWindowBounds {
            x: Some(2100.0),
            y: Some(120.0),
            width: 900.0,
            height: 650.0,
        }
    );

    // Oversized window shrinks to fit smaller monitor work area.
    let small_monitor = MonitorWorkRect {
        x: 0.0,
        y: 0.0,
        width: 800.0,
        height: 600.0,
    };
    let oversized = clamp_bounds_to_monitors(
        Some(100.0),
        Some(100.0),
        Some(1400.0),
        Some(1000.0),
        &[small_monitor],
    );
    assert_eq!(
        oversized,
        ClampedWindowBounds {
            x: Some(0.0),
            y: Some(0.0),
            width: 800.0,
            height: 600.0,
        }
    );
}

#[test]
#[cfg(debug_assertions)]
fn detached_window_capability_authorizes_attached_origin_and_appwin_wildcard_only() {
    use std::collections::BTreeMap;
    use tauri::ipc::{Origin, RuntimeAuthority};
    use tauri::utils::acl::{capability::Capability, manifest::Manifest, resolved::Resolved};

    let manifests: BTreeMap<String, Manifest> =
        serde_json::from_str(include_str!("../../gen/schemas/acl-manifests.json")).unwrap();
    let origin = "http://127.0.0.1:17891";
    let cap: Capability = serde_json::from_str(
        &detached_window_capability_json("detached-test", Some(origin)).unwrap(),
    )
    .unwrap();
    let resolved = Resolved::resolve(
        &manifests,
        BTreeMap::from([(cap.identifier.clone(), cap)]),
        tauri::utils::platform::Target::current(),
    )
    .unwrap();
    let authority = RuntimeAuthority::new(manifests, resolved);
    let attached = Origin::Remote {
        url: Url::parse(origin).unwrap(),
    };
    for cmd in [
        "open_workspace_app_window",
        "focus_workspace_app_window",
        "close_workspace_app_window",
        "list_workspace_app_windows",
    ] {
        assert!(
            authority
                .resolve_access(cmd, "appwin-demo_1", "appwin-demo_1", &attached)
                .is_some(),
            "expected {cmd} to be allowed for detached window on attached origin"
        );
        assert!(
            authority
                .resolve_access(cmd, "starting", "starting", &attached)
                .is_none(),
            "expected {cmd} to be denied for non-appwin window"
        );
        assert!(
            authority
                .resolve_access(
                    cmd,
                    "appwin-demo_1",
                    "appwin-demo_1",
                    &Origin::Remote {
                        url: Url::parse("https://evil.example").unwrap()
                    }
                )
                .is_none(),
            "expected {cmd} to be denied for foreign origin"
        );
    }
}

#[test]
fn detached_window_capability_includes_frameless_window_permissions() {
    let expected = [
        "allow-native-shell",
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "core:event:allow-emit",
        "core:event:allow-emit-to",
        "core:window:allow-close",
        "core:window:allow-show",
        "core:window:allow-set-focus",
        "core:window:allow-start-dragging",
        "core:window:allow-minimize",
        "core:window:allow-unminimize",
        "core:window:allow-toggle-maximize",
        "core:window:allow-internal-toggle-maximize",
        "core:window:allow-is-maximized",
        "core:window:allow-is-focused",
        "core:window:allow-title",
    ];
    for origin in [None, Some("http://127.0.0.1:17891")] {
        let json = detached_window_capability_json("detached-perm-test", origin).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        let permissions: Vec<&str> = value["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry.as_str())
            .collect();
        for permission in expected {
            assert!(
                permissions.contains(&permission),
                "expected permission '{permission}' in detached window capability (origin={origin:?})"
            );
        }
    }
}

#[test]
fn detached_windows_survive_main_close_to_tray_and_close_on_shutdown() {
    assert!(!should_close_detached_windows_on_main_destroyed(false));
    assert!(should_close_detached_windows_on_main_destroyed(true));
}

#[test]
fn project_detached_drag_maps_physical_coords_into_main_logical_viewport() {
    let payload = project_detached_drag_to_main_logical(
        "app-1",
        DetachedDragProjectionInput {
            phase: DetachedAppWindowDragPhase::Move,
            cursor_phys: (2025.0, 525.0),
            detached_phys_pos: (1650.0, 450.0),
            detached_phys_size: (900.0, 600.0),
            main_inner_phys_pos: (150.0, 75.0),
            main_scale: 1.5,
            main_visible: true,
        },
    );
    assert_eq!(payload.app_id, "app-1");
    assert_eq!(payload.phase, DetachedAppWindowDragPhase::Move);
    assert_eq!(payload.cursor_x, 1250.0);
    assert_eq!(payload.cursor_y, 300.0);
    assert_eq!(payload.x, 1000.0);
    assert_eq!(payload.y, 250.0);
    assert_eq!(payload.width, 600.0);
    assert_eq!(payload.height, 400.0);
    assert!(payload.main_visible);

    // Invalid scale safely falls back to 1.0 and enforces minimum size.
    let fallback = project_detached_drag_to_main_logical(
        "app-2",
        DetachedDragProjectionInput {
            phase: DetachedAppWindowDragPhase::End,
            cursor_phys: (100.0, 200.0),
            detached_phys_pos: (50.0, 60.0),
            detached_phys_size: (100.0, 100.0),
            main_inner_phys_pos: (0.0, 0.0),
            main_scale: 0.0,
            main_visible: false,
        },
    );
    assert_eq!(fallback.width, MIN_WIDTH);
    assert_eq!(fallback.height, MIN_HEIGHT);
    assert!(!fallback.main_visible);
}

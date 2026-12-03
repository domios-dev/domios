use super::*;

#[test]
fn window_label_accepts_safe_ids_and_rejects_empty_or_invalid_ids() {
    assert_eq!(
        window_label("app_pc-monitor_123").unwrap(),
        "appwin-app_pc-monitor_123"
    );
    assert_eq!(
        app_id_from_label("appwin-app_pc-monitor_123").as_deref(),
        Some("app_pc-monitor_123")
    );
    assert_eq!(
        window_label("surface:tab-browser_1").unwrap(),
        "appwin-surface__tab-browser_1"
    );
    assert_eq!(
        app_id_from_label("appwin-surface__tab-browser_1").as_deref(),
        Some("surface:tab-browser_1")
    );
    assert_eq!(app_id_from_label("main"), None);
    assert_eq!(app_id_from_label("appwin-"), None);
    assert_eq!(app_id_from_label("appwin-surface__"), None);
    assert_eq!(app_id_from_label("appwin-surface__bad/id"), None);
    assert_eq!(app_id_from_label("appwin-bad/id"), None);
    assert_eq!(app_id_from_label("appwin-bad id"), None);

    for invalid in [
        "",
        " ",
        "bad/id",
        "../escape",
        "app?x=1",
        "app#hash",
        "a.b",
        "surface:",
        "surface:bad/id",
        "other:tab-1",
    ] {
        assert!(
            window_label(invalid).is_err(),
            "expected '{invalid}' to be rejected"
        );
    }
    let oversized = "a".repeat(MAX_APP_ID_LEN + 1);
    assert!(window_label(&oversized).is_err());
    let oversized_surface = format!("surface:{}", "a".repeat(MAX_APP_ID_LEN));
    assert!(window_label(&oversized_surface).is_err());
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

    let surface_built = build_detached_app_url(&dev_base, "surface:tab-1", "ws-1").unwrap();
    assert_eq!(
        surface_built.as_str(),
        "http://localhost:1420/?appWindow=surface%3Atab-1&ws=ws-1"
    );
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

    // Negative multi-monitor main offset at 125% DPI projects accurately into logical coordinates.
    let multi_monitor = project_detached_drag_to_main_logical(
        "app-3",
        DetachedDragProjectionInput {
            phase: DetachedAppWindowDragPhase::Move,
            cursor_phys: (-1600.0, 250.0),
            detached_phys_pos: (-1850.0, 125.0),
            detached_phys_size: (1000.0, 750.0),
            main_inner_phys_pos: (-1920.0, 0.0),
            main_scale: 1.25,
            main_visible: true,
        },
    );
    assert_eq!(multi_monitor.cursor_x, 256.0);
    assert_eq!(multi_monitor.cursor_y, 200.0);
    assert_eq!(multi_monitor.x, 56.0);
    assert_eq!(multi_monitor.y, 100.0);
    assert_eq!(multi_monitor.width, 800.0);
    assert_eq!(multi_monitor.height, 600.0);
}

#[test]
fn resolve_detached_drag_end_phase_distinguishes_escape_cancel_from_drop_and_return_to_origin() {
    // Esc reverts window to start_pos while last_moving_pos was elsewhere -> Cancel.
    assert_eq!(
        resolve_detached_drag_end_phase(Some((100, 200)), Some((420, 310)), Some((100, 200))),
        DetachedAppWindowDragPhase::Cancel
    );
    // Normal release at moved position -> End.
    assert_eq!(
        resolve_detached_drag_end_phase(Some((100, 200)), Some((420, 310)), Some((420, 310))),
        DetachedAppWindowDragPhase::End
    );
    // User explicitly dragged back onto start_pos -> last_moving_pos == start_pos -> End.
    assert_eq!(
        resolve_detached_drag_end_phase(Some((100, 200)), Some((100, 200)), Some((100, 200))),
        DetachedAppWindowDragPhase::End
    );
    // Missing start_pos never falsely reports Cancel.
    assert_eq!(
        resolve_detached_drag_end_phase(None, Some((420, 310)), Some((420, 310))),
        DetachedAppWindowDragPhase::End
    );
}

#[test]
fn resolve_detached_exit_phase_emits_cancel_when_sizing_or_abort_interrupts_active_move() {
    assert_eq!(
        resolve_detached_exit_phase(
            true,
            true,
            Some((100, 200)),
            Some((420, 310)),
            Some((420, 310))
        ),
        Some(DetachedAppWindowDragPhase::End)
    );
    assert_eq!(
        resolve_detached_exit_phase(
            true,
            true,
            Some((100, 200)),
            Some((420, 310)),
            Some((100, 200))
        ),
        Some(DetachedAppWindowDragPhase::Cancel)
    );
    // If WM_SIZING interrupted a move after Move was already emitted, always emit Cancel so overlays clear.
    assert_eq!(
        resolve_detached_exit_phase(
            true,
            false,
            Some((100, 200)),
            Some((420, 310)),
            Some((420, 310))
        ),
        Some(DetachedAppWindowDragPhase::Cancel)
    );
    // Pure resize with no Move emitted produces no drag event.
    assert_eq!(
        resolve_detached_exit_phase(
            false,
            false,
            Some((100, 200)),
            Some((100, 200)),
            Some((100, 200))
        ),
        None
    );
}

#[test]
fn aero_snap_suppression_tracks_main_window_bounds_visibility_and_resize_state() {
    let main_rect = PhysicalRect {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1040,
    };
    // Moving with pointer inside main window or right on its edge suppresses Aero Snap.
    assert!(should_suppress_aero_snap(AeroSnapCheckInput {
        moving: true,
        sizing: false,
        cursor_phys: (1919, 360),
        main_rect_phys: Some(main_rect),
        main_visible: true,
    }));
    assert!(should_suppress_aero_snap(AeroSnapCheckInput {
        moving: true,
        sizing: false,
        cursor_phys: (1920, 0),
        main_rect_phys: Some(main_rect),
        main_visible: true,
    }));
    // Outside main window (e.g. second monitor) keeps normal OS Aero Snap.
    assert!(!should_suppress_aero_snap(AeroSnapCheckInput {
        moving: true,
        sizing: false,
        cursor_phys: (2100, 360),
        main_rect_phys: Some(main_rect),
        main_visible: true,
    }));
    // Hidden/minimized main window keeps normal OS Aero Snap.
    assert!(!should_suppress_aero_snap(AeroSnapCheckInput {
        moving: true,
        sizing: false,
        cursor_phys: (500, 360),
        main_rect_phys: Some(main_rect),
        main_visible: false,
    }));
    // Active resize or non-move never suppresses styles.
    assert!(!should_suppress_aero_snap(AeroSnapCheckInput {
        moving: true,
        sizing: true,
        cursor_phys: (500, 360),
        main_rect_phys: Some(main_rect),
        main_visible: true,
    }));
    assert!(!should_suppress_aero_snap(AeroSnapCheckInput {
        moving: false,
        sizing: false,
        cursor_phys: (500, 360),
        main_rect_phys: Some(main_rect),
        main_visible: true,
    }));
}

#[test]
fn aero_snap_style_transition_strips_and_restores_only_present_style_bits() {
    let base_style: u32 = 0x1000_0000 | AERO_SNAP_STYLE_MASK | 0x0002_0000;
    let entered = compute_aero_snap_style_transition(base_style, 0, true);
    assert!(entered.changed);
    assert_eq!(entered.next_style & AERO_SNAP_STYLE_MASK, 0);
    assert_eq!(entered.next_suppressed, AERO_SNAP_STYLE_MASK);

    // Repeating while suppressed is a no-op and retains remembered bits.
    let steady =
        compute_aero_snap_style_transition(entered.next_style, entered.next_suppressed, true);
    assert!(!steady.changed);
    assert_eq!(steady.next_suppressed, AERO_SNAP_STYLE_MASK);

    // Leaving main window restores the exact original style.
    let left = compute_aero_snap_style_transition(steady.next_style, steady.next_suppressed, false);
    assert!(left.changed);
    assert_eq!(left.next_style, base_style);
    assert_eq!(left.next_suppressed, 0);

    // Window without WS_MAXIMIZEBOX only restores WS_THICKFRAME.
    let thick_only: u32 = 0x1000_0000 | 0x0004_0000;
    let stripped = compute_aero_snap_style_transition(thick_only, 0, true);
    assert_eq!(stripped.next_suppressed, 0x0004_0000);
    let restored =
        compute_aero_snap_style_transition(stripped.next_style, stripped.next_suppressed, false);
    assert_eq!(restored.next_style, thick_only);
}

#[test]
fn window_pos_resize_guard_blocks_snap_resize_over_main_without_blocking_moves_or_dpi_changes() {
    // Half-screen snap resize while suppressed -> blocked.
    assert!(should_block_snap_window_pos_resize(
        true,
        false,
        0,
        (960, 1040),
        Some((640, 480)),
    ));
    // Pure move (SWP_NOSIZE set) -> allowed.
    assert!(!should_block_snap_window_pos_resize(
        true,
        false,
        0x0001,
        (960, 1040),
        Some((640, 480)),
    ));
    // Same size -> allowed.
    assert!(!should_block_snap_window_pos_resize(
        true,
        false,
        0,
        (640, 480),
        Some((640, 480)),
    ));
    // Cross-monitor DPI scale change -> allowed.
    assert!(!should_block_snap_window_pos_resize(
        true,
        true,
        0,
        (800, 600),
        Some((640, 480)),
    ));
    // Outside main window (not suppressed) -> normal OS Aero Snap allowed.
    assert!(!should_block_snap_window_pos_resize(
        false,
        false,
        0,
        (960, 1040),
        Some((640, 480)),
    ));
}

#[cfg(windows)]
#[test]
fn win32_set_window_subclass_rejects_cross_thread_and_succeeds_on_owning_thread() {
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, WS_MAXIMIZEBOX, WS_POPUP, WS_THICKFRAME,
            },
        },
    };

    unsafe extern "system" fn noop_subclass(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        _ref_data: usize,
    ) -> LRESULT {
        if msg == windows_sys::Win32::UI::WindowsAndMessaging::WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, Some(noop_subclass), subclass_id);
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    let class_name: Vec<u16> = "STATIC\0".encode_utf16().collect();
    let title: Vec<u16> = "domios-subclass-test\0".encode_utf16().collect();
    let hwnd = unsafe {
        CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_POPUP | WS_THICKFRAME | WS_MAXIMIZEBOX,
            0,
            0,
            400,
            300,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null(),
        )
    };
    assert!(!hwnd.is_null(), "expected hidden test HWND");
    let raw_addr = hwnd as usize;

    // Cross-thread SetWindowSubclass (what async open_workspace_app_window previously did) fails.
    let cross_thread_installed = std::thread::spawn(move || unsafe {
        SetWindowSubclass(raw_addr as HWND, Some(noop_subclass), 0x4354_9999, 0)
    })
    .join()
    .expect("cross-thread probe panicked");
    assert_eq!(
        cross_thread_installed, 0,
        "Win32 SetWindowSubclass must fail when called off the HWND's owning thread"
    );

    // Owning-thread SetWindowSubclass (dispatched via run_on_main_thread) succeeds.
    let owning_thread_installed =
        unsafe { SetWindowSubclass(hwnd, Some(noop_subclass), 0x4354_9999, 0) };
    assert_ne!(
        owning_thread_installed, 0,
        "Win32 SetWindowSubclass must succeed on the HWND's owning thread"
    );

    unsafe {
        DestroyWindow(hwnd);
    }
}

#[test]
fn resolve_initial_detached_bounds_preserves_edge_overhang_for_tear_off_and_clamps_otherwise() {
    let primary = MonitorWorkRect {
        x: 0.0,
        y: 0.0,
        width: 1920.0,
        height: 1040.0,
    };
    let handoff = TearOffDragHandoff {
        grab_offset_x: 200.0,
        grab_offset_y: 18.0,
    };

    // Without hand-off, a window overhanging the right monitor edge clamps back inside the monitor.
    let normal = resolve_initial_detached_bounds(
        Some(1500.0),
        Some(120.0),
        Some(960.0),
        Some(700.0),
        &[primary],
        None,
    );
    assert_eq!(normal.x, Some(1920.0 - 960.0));

    // With active tear-off hand-off, the overhang position around the live cursor is preserved.
    let tear_off = resolve_initial_detached_bounds(
        Some(1500.0),
        Some(120.0),
        Some(960.0),
        Some(700.0),
        &[primary],
        Some(handoff),
    );
    assert_eq!(
        tear_off,
        ClampedWindowBounds {
            x: Some(1500.0),
            y: Some(120.0),
            width: 960.0,
            height: 700.0,
        }
    );

    // Non-finite tear-off coordinates fall back to centered placement with clamped minimum size.
    let invalid = resolve_initial_detached_bounds(
        Some(f64::NAN),
        Some(100.0),
        Some(100.0),
        Some(100.0),
        &[primary],
        Some(handoff),
    );
    assert_eq!(
        invalid,
        ClampedWindowBounds {
            x: None,
            y: None,
            width: MIN_WIDTH,
            height: MIN_HEIGHT,
        }
    );
}

#[test]
fn tear_off_window_origin_phys_preserves_grab_offset_across_dpi_and_multi_monitor_coords() {
    // 100% DPI: cursor (1400, 220), grab (180, 16) -> origin (1220, 204).
    assert_eq!(
        compute_tear_off_window_origin_phys(
            (1400, 220),
            (640, 480),
            1.0,
            TearOffDragHandoff {
                grab_offset_x: 180.0,
                grab_offset_y: 16.0,
            },
        ),
        (1220, 204)
    );

    // 150% DPI: logical grab (200, 20) -> physical grab (300, 30).
    assert_eq!(
        compute_tear_off_window_origin_phys(
            (2500, 300),
            (960, 720),
            1.5,
            TearOffDragHandoff {
                grab_offset_x: 200.0,
                grab_offset_y: 20.0,
            },
        ),
        (2200, 270)
    );

    // Negative left-monitor coordinates at 125% DPI preserve negative origin accurately.
    assert_eq!(
        compute_tear_off_window_origin_phys(
            (-400, 100),
            (800, 600),
            1.25,
            TearOffDragHandoff {
                grab_offset_x: 160.0,
                grab_offset_y: 16.0,
            },
        ),
        (-600, 80)
    );

    // Out-of-range and non-finite offsets clamp safely within window width and detached header height.
    assert_eq!(
        compute_tear_off_window_origin_phys(
            (500, 300),
            (400, 300),
            1.0,
            TearOffDragHandoff {
                grab_offset_x: 999.0,
                grab_offset_y: 200.0,
            },
        ),
        (500 - 399, 300 - DETACHED_HEADER_HEIGHT as i32)
    );
    assert_eq!(
        compute_tear_off_window_origin_phys(
            (500, 300),
            (400, 300),
            0.0,
            TearOffDragHandoff {
                grab_offset_x: f64::NAN,
                grab_offset_y: f64::INFINITY,
            },
        ),
        (300, 284)
    );
}

#[test]
fn tear_off_handoff_action_skips_when_button_released_or_window_ineligible() {
    let eligible = TearOffHandoffCheckInput {
        primary_button_down: true,
        closing_for_quit: false,
        window_visible: true,
        window_minimized: false,
        already_in_size_move: false,
    };
    assert_eq!(
        resolve_tear_off_handoff_action(eligible),
        TearOffHandoffDecision::BeginNativeMove
    );
    assert_eq!(
        resolve_tear_off_handoff_action(TearOffHandoffCheckInput {
            primary_button_down: false,
            ..eligible
        }),
        TearOffHandoffDecision::Skip
    );
    assert_eq!(
        resolve_tear_off_handoff_action(TearOffHandoffCheckInput {
            closing_for_quit: true,
            ..eligible
        }),
        TearOffHandoffDecision::Skip
    );
    assert_eq!(
        resolve_tear_off_handoff_action(TearOffHandoffCheckInput {
            window_visible: false,
            ..eligible
        }),
        TearOffHandoffDecision::Skip
    );
    assert_eq!(
        resolve_tear_off_handoff_action(TearOffHandoffCheckInput {
            window_minimized: true,
            ..eligible
        }),
        TearOffHandoffDecision::Skip
    );
    assert_eq!(
        resolve_tear_off_handoff_action(TearOffHandoffCheckInput {
            already_in_size_move: true,
            ..eligible
        }),
        TearOffHandoffDecision::Skip
    );
}

#[test]
fn primary_mouse_button_helpers_and_lparam_packing_handle_swapped_and_negative_coords() {
    assert_eq!(primary_mouse_button_vk(false), VK_LBUTTON_CODE);
    assert_eq!(primary_mouse_button_vk(true), VK_RBUTTON_CODE);
    assert!(is_async_key_down(-32768));
    assert!(is_async_key_down(-32767));
    assert!(!is_async_key_down(0));
    assert!(!is_async_key_down(1));

    let packed_pos = pack_screen_point_lparam(1420, 315);
    assert_eq!((packed_pos & 0xFFFF) as i16 as i32, 1420);
    assert_eq!(((packed_pos >> 16) & 0xFFFF) as i16 as i32, 315);

    let packed_neg = pack_screen_point_lparam(-640, -120);
    assert_eq!((packed_neg & 0xFFFF) as i16 as i32, -640);
    assert_eq!(((packed_neg >> 16) & 0xFFFF) as i16 as i32, -120);
}

#[test]
fn window_background_color_and_meta_script_parse_and_escape_safely() {
    assert_eq!(
        parse_window_background_color(Some("#1e2430")),
        tauri::window::Color(0x1e, 0x24, 0x30, 0xff)
    );
    assert_eq!(
        parse_window_background_color(Some("ffffff")),
        tauri::window::Color(0xff, 0xff, 0xff, 0xff)
    );
    assert_eq!(
        parse_window_background_color(Some("not-a-color")),
        tauri::window::Color(0x0d, 0x11, 0x17, 0xff)
    );
    assert_eq!(
        parse_window_background_color(None),
        tauri::window::Color(0x0d, 0x11, 0x17, 0xff)
    );

    let script = detached_window_meta_script("PC </script> \"Monitor\"");
    assert!(script.contains("window.top !== window"));
    assert!(script.contains("window.__CODETERM_DETACHED_APP__"));
    assert!(!script.contains("</script>"));
    assert!(script.contains("\\\"Monitor\\\""));
}

#[cfg(windows)]
#[test]
fn win32_early_release_handoff_never_acquires_mouse_capture() {
    use std::ptr;
    use windows_sys::Win32::UI::{
        Input::KeyboardAndMouse::GetCapture,
        WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_POPUP},
    };

    let class_name: Vec<u16> = "STATIC\0".encode_utf16().collect();
    let title: Vec<u16> = "domios-handoff-guard-test\0".encode_utf16().collect();
    let hwnd = unsafe {
        CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            400,
            300,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null(),
        )
    };
    assert!(!hwnd.is_null(), "expected hidden test HWND");

    // When primary button is up (early release), handoff resolves to Skip and leaves capture untouched.
    let decision = resolve_tear_off_handoff_action(TearOffHandoffCheckInput {
        primary_button_down: false,
        closing_for_quit: false,
        window_visible: true,
        window_minimized: false,
        already_in_size_move: false,
    });
    assert_eq!(decision, TearOffHandoffDecision::Skip);
    assert!(
        unsafe { GetCapture() }.is_null(),
        "skipped tear-off handoff must not leave mouse capture stuck"
    );

    unsafe {
        DestroyWindow(hwnd);
    }
}

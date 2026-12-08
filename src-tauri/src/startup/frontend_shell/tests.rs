use super::*;

#[test]
fn starting_and_main_webviews_share_browser_options_for_the_same_profile() {
    let configured =
        "--disable-features=opaque-feature --remote-debugging-port=9441 --opaque-option=value";
    let config: tauri::utils::config::Config = serde_json::from_value(serde_json::json!({
        "identifier":"opaque.app",
        "app":{"windows":[{"label":"main","additionalBrowserArgs":configured}]}
    }))
    .unwrap();
    let mode = crate::LocalWebviewDiagnosticsMode::RequestedPort(9441);
    let startup = StartupDiagnosticsPreflight::capture(mode, |_| {
        PortPreflight::evaluate(true, true, || Ok(()))
    });
    let mut starting = initial_document::starting_window_config(&config).unwrap();
    let mut main = initial_document::window_config(&config).unwrap();
    for window in [&mut starting, &mut main] {
        window.additional_browser_args =
            window_browser_arguments(window.additional_browser_args.as_deref(), mode, &startup)
                .unwrap();
    }
    assert_eq!(starting.label, "starting");
    assert_eq!(main.label, "main");
    assert_eq!(
        starting.additional_browser_args,
        main.additional_browser_args
    );
    assert_eq!(
        main.additional_browser_args.unwrap(),
        format!("{configured} --remote-debugging-address=127.0.0.1 --remote-debugging-port=9441")
    );
}

#[test]
fn browser_options_preserve_disabled_unavailable_and_unrequested_diagnostics() {
    let configured = "--opaque-option=value";
    let disabled =
        StartupDiagnosticsPreflight::capture(crate::LocalWebviewDiagnosticsMode::Disabled, |_| {
            panic!("unexpected probe")
        });
    assert_eq!(
        window_browser_arguments(
            Some(configured),
            crate::LocalWebviewDiagnosticsMode::Disabled,
            &disabled
        ),
        Ok(Some(configured.into()))
    );
    assert_eq!(
        window_browser_arguments(
            None,
            crate::LocalWebviewDiagnosticsMode::Disabled,
            &disabled
        ),
        Ok(None)
    );
    let mode = crate::LocalWebviewDiagnosticsMode::RequestedPort(9441);
    for (debug, windows) in [(false, true), (true, false), (true, true)] {
        let startup = StartupDiagnosticsPreflight::capture(mode, |_| {
            PortPreflight::evaluate(debug, windows, || {
                Err(std::io::Error::from(std::io::ErrorKind::AddrInUse))
            })
        });
        assert_eq!(
            window_browser_arguments(Some(configured), mode, &startup),
            Ok(Some(configured.into()))
        );
    }
    assert!(window_browser_arguments(Some(configured), mode, &disabled).is_err());
    let startup = StartupDiagnosticsPreflight::capture(mode, |_| {
        PortPreflight::evaluate(true, true, || Ok(()))
    });
    assert!(window_browser_arguments(
        Some(configured),
        crate::LocalWebviewDiagnosticsMode::RequestedPort(9442),
        &startup
    )
    .is_err());
}

#[test]
fn frontend_shell_contract_reopen_wakes_the_existing_supervisor_without_listener_restart() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    initialize(app.handle()).unwrap();
    let supervisor = app.state::<ShellSupervisor>();
    let mut windows = supervisor.windows.subscribe();
    assert!(!windows.borrow_and_update().available);
    window_created(app.handle());
    assert!(windows.has_changed().unwrap());
    let first = *windows.borrow_and_update();
    assert!(first.available);
    window_destroying(app.handle());
    assert!(windows.has_changed().unwrap());
    assert!(!windows.borrow_and_update().available);
    assert!(supervisor.navigation.load(Ordering::Acquire) > 0);
    window_created(app.handle());
    assert!(windows.has_changed().unwrap());
    let reopened = *windows.borrow_and_update();
    assert!(reopened.available);
    assert!(reopened.generation > first.generation);
}

#[test]
fn frontend_shell_contract_confines_navigation_and_remote_capabilities() {
    let origin = "http://127.0.0.1:7686";
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    assert_eq!(external_link(&unavailable, Some(origin), None), None);
    assert_eq!(external_link(&fallback, Some(origin), None), None);
    assert!(navigation_allowed(
        &unavailable,
        Some(origin),
        None,
        &unavailable,
        &fallback
    ));
    assert!(navigation_allowed(
        &fallback,
        Some(origin),
        None,
        &unavailable,
        &fallback
    ));
    assert!(navigation_allowed(
        &Url::parse(&format!("{origin}/bundled/index.html")).unwrap(),
        Some(origin),
        None,
        &unavailable,
        &fallback
    ));
    for target in [
        "http://127.0.0.1:7685",
        "https://foreign.example",
        "data:text/html,other",
        "http://user@127.0.0.1:7686",
    ] {
        assert!(!navigation_allowed(
            &Url::parse(target).unwrap(),
            Some(origin),
            None,
            &unavailable,
            &fallback
        ));
    }
    let capability: serde_json::Value =
        serde_json::from_str(&daemon_capability(origin).unwrap()).unwrap();
    assert_eq!(capability["local"], false);
    assert_eq!(
        capability["remote"]["urls"],
        serde_json::json!(["http://127.0.0.1:7686/*"])
    );
    assert_eq!(capability["webviews"], serde_json::json!(["main"]));
}

#[test]
#[cfg(debug_assertions)]
fn frontend_shell_contract_native_commands_require_attached_origin_and_main_window() {
    use std::collections::BTreeMap;
    use tauri::ipc::{Origin, RuntimeAuthority};
    use tauri::utils::acl::{capability::Capability, manifest::Manifest, resolved::Resolved};

    let manifests: BTreeMap<String, Manifest> =
        serde_json::from_str(include_str!("../../../gen/schemas/acl-manifests.json")).unwrap();
    let origin = "http://127.0.0.1:17891";
    let capability: Capability = serde_json::from_str(&daemon_capability(origin).unwrap()).unwrap();
    let resolved = Resolved::resolve(
        &manifests,
        BTreeMap::from([(capability.identifier.clone(), capability)]),
        tauri::utils::platform::Target::current(),
    )
    .unwrap();
    let authority = RuntimeAuthority::new(manifests, resolved);
    for command in [
        "frontend_view_root_ready",
        "native_webview_diagnostics_snapshot",
        "check_for_update",
        "install_app_update",
        "get_update_status",
    ] {
        let attached = Origin::Remote {
            url: Url::parse(origin).unwrap(),
        };
        assert!(
            authority
                .resolve_access(command, "main", "main", &attached)
                .is_some(),
            "{command}"
        );
        assert!(authority
            .resolve_access(command, "starting", "starting", &attached)
            .is_none());
        assert!(authority
            .resolve_access(command, "main", "main", &Origin::Local)
            .is_none());
        for foreign in ["http://127.0.0.1:7685", "https://foreign.example"] {
            assert!(authority
                .resolve_access(
                    command,
                    "main",
                    "main",
                    &Origin::Remote {
                        url: Url::parse(foreign).unwrap()
                    }
                )
                .is_none());
        }
    }
    assert!(authority
        .resolve_access(
            "undeclared_native_command",
            "main",
            "main",
            &Origin::Remote {
                url: Url::parse(origin).unwrap()
            }
        )
        .is_none());
}

#[test]
fn frontend_shell_contract_binds_root_acknowledgement_to_document_generation() {
    let url = Url::parse("http://127.0.0.1:7686/index.html?keep=1&__codeterm_client_view=old#tab")
        .unwrap();
    let generation = ClientViewGeneration {
        view: 7,
        navigation: 11,
    };
    let prepared = with_root_generation(&url, generation);

    assert_eq!(root_generation_from_url(&prepared), Some(generation));
    assert_eq!(
        prepared
            .query_pairs()
            .filter(|(name, _)| name == CLIENT_VIEW_QUERY)
            .count(),
        1
    );
    assert!(navigation_allowed(
        &prepared,
        Some("http://127.0.0.1:7686"),
        None,
        &unavailable_url().unwrap(),
        &fallback_url().unwrap()
    ));
}

#[test]
fn frontend_shell_contract_keeps_page_initiated_documents_and_never_loops_the_fallback() {
    let daemon = Url::parse("http://127.0.0.1:7686/bundled/index.html").unwrap();
    let fallback = fallback_url().unwrap();
    let generation = ClientViewGeneration {
        view: 1,
        navigation: 17,
    };

    assert_eq!(
        unrendered_root_action(&daemon, &fallback, false),
        UnrenderedRoot::KeepDocument
    );
    assert_eq!(
        unrendered_root_action(&with_root_generation(&daemon, generation), &fallback, true),
        UnrenderedRoot::PackagedFallback
    );
    assert_eq!(
        unrendered_root_action(
            &with_root_generation(&fallback, generation),
            &fallback,
            true
        ),
        UnrenderedRoot::Unavailable
    );
}

#[test]
fn frontend_shell_contract_navigation_diagnostics_omit_query_secrets_and_recovery_html() {
    let secret = "opaque-fixture";
    let url = Url::parse(&format!(
        "http://127.0.0.1:1463/index.html?token={secret}#{secret}"
    ))
    .unwrap();
    assert_eq!(
        navigation_identity(&url),
        "http://127.0.0.1:1463/index.html"
    );
    assert!(!navigation_identity(&unavailable_url().unwrap()).contains("html"));
}

#[test]
fn frontend_shell_contract_limits_native_permissions_to_the_exact_frontend_origin() {
    for origin in ["http://127.0.0.1:7690", "http://127.0.0.1:1463"] {
        let capability: serde_json::Value =
            serde_json::from_str(&daemon_capability(origin).unwrap()).unwrap();
        assert_eq!(capability["local"], false);
        assert_eq!(capability["webviews"], serde_json::json!(["main"]));
        assert_eq!(
            capability["remote"]["urls"],
            serde_json::json!([format!("{origin}/*")])
        );
        let permissions = capability["permissions"].as_array().unwrap();
        assert!(permissions.iter().all(|permission| {
            let permission = permission.as_str().unwrap();
            !permission.ends_with(":default")
                && !permission.starts_with("shell:")
                && !permission.starts_with("notification:")
                && !permission.starts_with("updater:")
        }));
    }
}

#[test]
fn reconnect_surface_data_url_keeps_spaces_and_styles() {
    let url = super::unavailable_url().unwrap();
    assert!(!url.as_str().contains('+'));
    assert!(url.as_str().contains("body%20%7B%20margin%3A%200%3B"));
}

#[test]
fn start_failure_page_carries_its_reason_without_changing_the_permitted_document() {
    let origin = "http://127.0.0.1:7686";
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    let reason = "opaque-cause 17% <b>&\"#";
    let failed = start_failure_url(Some(reason)).unwrap();
    assert!(navigation_allowed(
        &failed,
        Some(origin),
        None,
        &unavailable,
        &fallback
    ));
    let document = start_failure_url(None).unwrap();
    assert!(same_navigation_document(&failed, &document));
    assert!(same_navigation_document(
        &start_failure_url(Some("another-cause")).unwrap(),
        &document
    ));
    let fragment = failed.fragment().unwrap();
    assert!(fragment
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"%*-._".contains(&byte)));
    let query = format!("r={fragment}");
    let decoded = url::form_urlencoded::parse(query.as_bytes())
        .next()
        .unwrap()
        .1;
    assert_eq!(decoded, reason);
    assert_eq!(start_failure_url(None).unwrap().fragment(), None);
}

#[test]
fn unsolicited_history_back_to_starting_or_brand_is_cancelled_once_frontend_is_active() {
    let origin = Some("http://127.0.0.1:7686");
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    let starting = starting_url().unwrap();
    let start_failed = start_failure_url(Some("opaque-cause")).unwrap();
    let frontend = Url::parse("http://127.0.0.1:7686/bundled/index.html").unwrap();
    let external = Url::parse("https://example.com/path").unwrap();
    let decide = |url: &Url, state: ShellNavigationState| {
        shell_navigation_decision(url, origin, None, &unavailable, &fallback, state)
    };
    let active = ShellNavigationState {
        frontend_active: true,
        permit: None,
        app_frame: false,
    };

    let starting_back = decide(&starting, active);
    let reconnecting_back = decide(&unavailable, active);
    let start_failed_back = decide(&start_failed, active);
    assert!(
        !starting_back.allowed
            && !starting_back.open_externally
            && !reconnecting_back.allowed
            && !reconnecting_back.open_externally
            && !start_failed_back.allowed
            && !start_failed_back.open_externally,
        "unsolicited navigation while frontend is active was allowed: starting={starting_back:?} reconnecting={reconnecting_back:?} start_failure={start_failed_back:?}"
    );

    let startup_starting = decide(
        &starting,
        ShellNavigationState {
            frontend_active: false,
            permit: None,
            app_frame: false,
        },
    );
    assert!(startup_starting.allowed && !startup_starting.open_externally);

    for (url, permit) in [
        (&starting, GuardedShellDocument::Starting),
        (&unavailable, GuardedShellDocument::Reconnecting),
        (&start_failed, GuardedShellDocument::StartFailed),
    ] {
        let permitted = decide(
            url,
            ShellNavigationState {
                frontend_active: true,
                permit: Some(permit),
                app_frame: false,
            },
        );
        assert!(
            permitted.allowed && !permitted.open_externally,
            "{permit:?} {permitted:?}"
        );
    }

    for permit in [None, Some(GuardedShellDocument::Starting)] {
        let same_origin = decide(
            &frontend,
            ShellNavigationState {
                frontend_active: true,
                permit,
                app_frame: false,
            },
        );
        assert!(same_origin.allowed && !same_origin.open_externally);
    }

    let opened = decide(&external, active);
    assert!(!opened.allowed && opened.open_externally);
    let packaged = decide(&fallback, active);
    assert!(packaged.allowed && !packaged.open_externally);
}

#[test]
fn start_failure_fragment_update_and_frontend_reuse_deny_unsolicited_failure_navigation() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    initialize(app.handle()).unwrap();
    let starting = starting_url().unwrap();
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    let origin = Some("http://127.0.0.1:7686");
    let frontend = Url::parse("http://127.0.0.1:7686/bundled/index.html").unwrap();
    let external = Url::parse("https://example.com/path").unwrap();
    let window =
        WebviewWindowBuilder::new(app.handle(), "main", WebviewUrl::External(starting.clone()))
            .build()
            .unwrap();
    let supervisor = app.state::<ShellSupervisor>();
    supervisor
        .active_view_generation
        .store(1, Ordering::Release);

    let eval = |url: &Url| {
        evaluate_main_navigation(app.handle(), url, origin, None, &unavailable, &fallback)
    };

    assert!(eval(&starting).allowed);
    navigate_frontend(app.handle(), &window, frontend.clone()).unwrap();
    assert!(supervisor.navigation_guard.is_frontend_active());
    assert_eq!(supervisor.navigation_guard.pending_permit(), None);

    let first_failure = start_failure_url(Some("first-cause")).unwrap();
    surfaces::show_start_failure_recorded(&window, "first-cause");
    assert_eq!(
        supervisor.navigation_guard.pending_permit(),
        Some(GuardedShellDocument::StartFailed)
    );
    let first_decision = eval(&first_failure);
    assert!(first_decision.allowed && !first_decision.open_externally);
    assert_eq!(supervisor.navigation_guard.pending_permit(), None);

    // Same-document fragment update: WebView2 does not fire NavigationStarting,
    // so no new permit may be granted.
    let second_failure = start_failure_url(Some("second-cause")).unwrap();
    surfaces::show_start_failure_recorded(&window, "second-cause");
    assert_eq!(supervisor.navigation_guard.pending_permit(), None);

    // Manual retry reuses the main window and activates the frontend again.
    navigate_frontend(app.handle(), &window, frontend.clone()).unwrap();
    assert!(supervisor.navigation_guard.is_frontend_active());
    assert_eq!(supervisor.navigation_guard.pending_permit(), None);

    for unsolicited in [&second_failure, &first_failure, &starting, &unavailable] {
        let decision = eval(unsolicited);
        assert!(
            !decision.allowed && !decision.open_externally,
            "unsolicited guarded navigation was allowed after recovery: {decision:?}"
        );
    }

    let frontend_decision = eval(&frontend);
    assert!(frontend_decision.allowed && !frontend_decision.open_externally);
    let external_decision = eval(&external);
    assert!(!external_decision.allowed && external_decision.open_externally);
}

#[test]
fn frontend_activation_clears_unconsumed_shell_permit_and_revocation_is_operation_scoped() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    initialize(app.handle()).unwrap();
    let starting = starting_url().unwrap();
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    let origin = Some("http://127.0.0.1:7686");
    let frontend = Url::parse("http://127.0.0.1:7686/bundled/index.html").unwrap();
    let window = WebviewWindowBuilder::new(app.handle(), "main", WebviewUrl::External(starting))
        .build()
        .unwrap();
    let supervisor = app.state::<ShellSupervisor>();
    supervisor
        .active_view_generation
        .store(1, Ordering::Release);

    navigate_frontend(app.handle(), &window, frontend.clone()).unwrap();
    // Grant a StartFailed permit whose NavigationStarting event never fires before retry.
    surfaces::show_start_failure_recorded(&window, "unconsumed-cause");
    assert_eq!(
        supervisor.navigation_guard.pending_permit(),
        Some(GuardedShellDocument::StartFailed)
    );

    navigate_frontend(app.handle(), &window, frontend).unwrap();
    assert_eq!(supervisor.navigation_guard.pending_permit(), None);
    let failure = start_failure_url(Some("unconsumed-cause")).unwrap();
    let decision = evaluate_main_navigation(
        app.handle(),
        &failure,
        origin,
        None,
        &unavailable,
        &fallback,
    );
    assert!(!decision.allowed && !decision.open_externally);

    // Operation-scoped revocation never clears a newer navigation's permit.
    let first_op = supervisor
        .navigation_guard
        .grant_for_navigation(GuardedShellDocument::StartFailed, false)
        .unwrap();
    let second_op = supervisor
        .navigation_guard
        .grant_for_navigation(GuardedShellDocument::Reconnecting, false)
        .unwrap();
    assert_ne!(first_op, second_op);
    supervisor.navigation_guard.revoke_operation(first_op);
    assert_eq!(
        supervisor.navigation_guard.pending_permit(),
        Some(GuardedShellDocument::Reconnecting)
    );
    supervisor.navigation_guard.revoke_operation(second_op);
    assert_eq!(supervisor.navigation_guard.pending_permit(), None);

    // Fragment-only detection distinguishes fragment updates from query or document changes.
    assert!(same_document_without_fragment(
        &start_failure_url(Some("cause-a")).unwrap(),
        &start_failure_url(Some("cause-b")).unwrap(),
    ));
    assert!(same_document_without_fragment(
        &start_failure_url(None).unwrap(),
        &start_failure_url(Some("cause-a")).unwrap(),
    ));
    assert!(!same_document_without_fragment(
        &unavailable,
        &start_failure_url(Some("cause-a")).unwrap(),
    ));
    assert!(!same_document_without_fragment(
        &Url::parse("http://127.0.0.1:7686/bundled/index.html?v=1#a").unwrap(),
        &Url::parse("http://127.0.0.1:7686/bundled/index.html?v=2#a").unwrap(),
    ));
}

#[test]
fn external_link_decision_table() {
    let origin = Some("http://127.0.0.1:7686");
    for (target, expected) in [
        ("http://127.0.0.1:7686/chat?tab=fixture#message", None),
        ("HTTP://127.0.0.1:7686/index.html", None),
        (
            "https://example.com/path?query=fixture#fragment",
            Some("https://example.com/path?query=fixture#fragment"),
        ),
        ("http://example.com/", Some("http://example.com/")),
        (
            "mailto:owner@example.com?subject=fixture",
            Some("mailto:owner@example.com?subject=fixture"),
        ),
        ("HTTPS://EXAMPLE.COM/path", Some("https://example.com/path")),
        ("HTTP://EXAMPLE.COM/", Some("http://example.com/")),
        ("MAILTO:owner@example.com", Some("mailto:owner@example.com")),
        ("javascript:alert(1)", None),
        ("JAVASCRIPT:alert(1)", None),
        ("data:text/html,unavailable", None),
        ("DATA:text/html,unavailable", None),
        ("file:///tmp/index.html", None),
        ("FILE:///tmp/index.html", None),
        ("tauri://localhost/index.html", None),
        ("http://tauri.localhost/index.html", None),
        ("https://tauri.localhost/index.html", None),
        ("about:blank", None),
        ("ftp://example.com/file", None),
        ("https://user@example.com/", None),
        ("https://:password@example.com/", None),
        ("https://user:password@example.com/", None),
        ("http://user@127.0.0.1:7686/", None),
    ] {
        let url = Url::parse(target).unwrap();
        assert_eq!(
            external_link(&url, origin, None).as_ref().map(Url::as_str),
            expected,
            "{target}"
        );
    }
    let external = Url::parse("https://example.com/").unwrap();
    assert_eq!(external_link(&external, None, None), Some(external.clone()));
    assert_eq!(
        external_link(&external, Some("https://example.com"), None),
        None
    );
}

#[test]
fn frontend_shell_contract_own_api_navigation_never_opens_externally() {
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    for api in ["http://127.0.0.1:7685", "http://127.0.0.1:17901/"] {
        for captured in [
            None,
            Some("http://127.0.0.1:1420/"),
            Some("http://localhost:7686"),
        ] {
            for path in ["/", "/bundled/index.html"] {
                let url = Url::parse(api).unwrap().join(path).unwrap();
                let prepared = with_root_generation(
                    &url,
                    ClientViewGeneration {
                        view: 2,
                        navigation: 7,
                    },
                );
                for target in [&url, &prepared, &fallback] {
                    assert!(navigation_allowed(
                        target,
                        captured,
                        Some(api),
                        &unavailable,
                        &fallback,
                    ));
                    assert_eq!(external_link(target, captured, Some(api)), None);
                }
            }
        }
    }
}

#[test]
fn frontend_shell_contract_canonicalizes_frontend_and_loopback_api_origins() {
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    for (target, frontend, api) in [
        (
            "http://127.0.0.1:7685/",
            None,
            Some("HTTP://127.0.0.1:7685/bundled/index.html"),
        ),
        (
            "http://localhost:7685/",
            None,
            Some("HTTP://LOCALHOST:7685/"),
        ),
        ("http://[::1]:7685/", None, Some("http://[::1]:7685/")),
        ("http://127.0.0.1/", None, Some("http://127.0.0.1:80/")),
        (
            "http://127.0.0.1:1420/",
            Some("HTTP://127.0.0.1:1420/index.html"),
            None,
        ),
    ] {
        let target = Url::parse(target).unwrap();
        assert!(navigation_allowed(
            &target,
            frontend,
            api,
            &unavailable,
            &fallback
        ));
        assert_eq!(external_link(&target, frontend, api), None);
    }
}

#[test]
fn frontend_shell_contract_keeps_genuine_external_links_and_rejects_credentials() {
    let api = Some("http://127.0.0.1:7685");
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    for raw in [
        "https://example.com/path?query=fixture#fragment",
        "mailto:owner@example.com",
        "http://127.0.0.1:4180/",
        "http://127.0.0.2:7685/",
        "http://127.23.45.67:7685/",
        "http://localhost:7685/",
        "http://[::1]:7685/",
        "https://localhost:7685/",
        "http://localhost.example:7685/",
    ] {
        let target = Url::parse(raw).unwrap();
        assert!(!navigation_allowed(
            &target,
            None,
            api,
            &unavailable,
            &fallback
        ));
        assert_eq!(external_link(&target, None, api), Some(target));
    }
    for raw in [
        "http://user@localhost:7685/",
        "http://user:pass@127.0.0.1:7685/",
    ] {
        let target = Url::parse(raw).unwrap();
        assert!(!navigation_allowed(
            &target,
            None,
            api,
            &unavailable,
            &fallback
        ));
        assert_eq!(external_link(&target, None, api), None);
    }
}

#[test]
fn frontend_shell_contract_first_navigation_waits_for_starting_document_completion() {
    use tauri::webview::PageLoadEvent::{Finished, Started};
    let starting = starting_url().unwrap();
    assert!(!starting_document_finished(Started, &starting));
    assert!(starting_document_finished(Finished, &starting));
    for other in [
        unavailable_url().unwrap(),
        fallback_url().unwrap(),
        start_failure_url(None).unwrap(),
    ] {
        assert!(!starting_document_finished(Finished, &other));
    }
}

#[test]
fn stale_initial_document_event_cannot_retire_a_newer_root_render() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    initialize(app.handle()).unwrap();
    let window = WebviewWindowBuilder::new(
        app.handle(),
        "stale-main",
        WebviewUrl::External(starting_url().unwrap()),
    )
    .build()
    .unwrap();
    let supervisor = app.state::<ShellSupervisor>();
    supervisor
        .active_view_generation
        .store(2, Ordering::Release);
    let generation = ClientViewGeneration {
        view: 2,
        navigation: 3,
    };
    let origin = "http://127.0.0.1:17686";
    supervisor.root_render.arm(generation, origin.into());
    observe_navigation(
        window,
        starting_url().unwrap(),
        1,
        None,
        &unavailable_url().unwrap(),
        &fallback_url().unwrap(),
    );
    assert!(supervisor.root_render.is_armed(generation, origin));
}

#[test]
fn completed_root_acknowledgement_cannot_reveal_a_newer_navigation_or_view() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    initialize(app.handle()).unwrap();
    let supervisor = app.state::<ShellSupervisor>();
    supervisor
        .active_view_generation
        .store(2, Ordering::Release);
    supervisor.navigation.store(4, Ordering::Release);
    assert!(!active_root_matches(
        app.handle(),
        ClientViewGeneration {
            view: 2,
            navigation: 3
        }
    ));
    assert!(active_root_matches(
        app.handle(),
        ClientViewGeneration {
            view: 2,
            navigation: 4
        }
    ));
    supervisor
        .active_view_generation
        .store(3, Ordering::Release);
    assert!(!active_root_matches(
        app.handle(),
        ClientViewGeneration {
            view: 2,
            navigation: 4
        }
    ));
}

#[test]
fn startup_diagnostics_binds_once_before_starting_view_and_reuses_outcome() {
    use crate::host_ports::webview_diagnostics::initial_status;
    use codeterm_types::native_host::{
        NativeWebviewDiagnosticsStatus, NativeWebviewDiagnosticsUnavailableReason,
    };
    use std::cell::Cell;

    for kind in [
        None,
        Some(std::io::ErrorKind::AddrInUse),
        Some(std::io::ErrorKind::PermissionDenied),
    ] {
        let binds = Cell::new(0);
        let starting_created = Cell::new(false);
        let startup = StartupDiagnosticsPreflight::capture(
            crate::LocalWebviewDiagnosticsMode::RequestedPort(9417),
            |port| {
                assert_eq!(port, 9417);
                assert!(!starting_created.get());
                PortPreflight::evaluate(true, true, || {
                    assert_eq!(binds.replace(binds.get() + 1), 0, "second bind");
                    match kind {
                        None => Ok(()),
                        Some(kind) => Err(kind.into()),
                    }
                })
            },
        );
        starting_created.set(true);
        let starting_decision = startup.for_port(9417).unwrap();
        let expected_reason = match kind {
            None => NativeWebviewDiagnosticsUnavailableReason::EndpointNotAttributed,
            Some(std::io::ErrorKind::AddrInUse) => {
                NativeWebviewDiagnosticsUnavailableReason::PortOccupied
            }
            Some(_) => NativeWebviewDiagnosticsUnavailableReason::WebviewInitializationFailed,
        };
        for _view in ["main", "recovery", "reopen"] {
            let preflight = startup.for_port(9417).unwrap();
            assert_eq!(preflight, starting_decision);
            assert_eq!(preflight.available(), kind.is_none());
            assert_eq!(
                initial_status(Some(9417), preflight),
                NativeWebviewDiagnosticsStatus::Unavailable {
                    reason: expected_reason,
                }
            );
        }
        assert_eq!(binds.get(), 1);
    }
}

#[test]
fn startup_diagnostics_missing_or_mismatched_port_refuses_without_probe() {
    let absent =
        StartupDiagnosticsPreflight::capture(crate::LocalWebviewDiagnosticsMode::Disabled, |_| {
            panic!("disabled diagnostics probed")
        });
    assert_eq!(
        absent.for_port(9417),
        Err("Native diagnostics startup preflight is missing")
    );
    let requested = StartupDiagnosticsPreflight::capture(
        crate::LocalWebviewDiagnosticsMode::RequestedPort(9417),
        |_| PortPreflight::evaluate(true, true, || Ok(())),
    );
    assert_eq!(
        requested.for_port(9418),
        Err("Native diagnostics port does not match startup preflight")
    );
    assert!(requested.for_port(9417).unwrap().available());
}

#[test]
fn shell_initialization_captures_diagnostics_before_any_view_and_refuses_recapture() {
    use std::cell::Cell;
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    crate::install_client_startup_options(
        app.handle(),
        crate::ClientStartupOptions {
            local_webview_diagnostics: crate::LocalWebviewDiagnosticsMode::RequestedPort(9417),
        },
    )
    .unwrap();
    let evaluations = Cell::new(0);
    initialize_with_preflight(app.handle(), |port| {
        assert_eq!(port, 9417);
        assert!(app.webview_windows().is_empty());
        evaluations.set(evaluations.get() + 1);
        PortPreflight::evaluate(true, true, || Ok(()))
    })
    .unwrap();
    assert_eq!(evaluations.get(), 1);
    let supervisor = app.state::<ShellSupervisor>();
    assert!(supervisor
        .diagnostics_preflight
        .for_port(9417)
        .unwrap()
        .available());
    assert!(initialize_with_preflight(app.handle(), |_| panic!("second evaluation")).is_err());
    assert_eq!(evaluations.get(), 1);
}

#[cfg(debug_assertions)]
#[test]
fn replacement_native_diagnostics_inherits_preflight_for_retained_webview() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    crate::install_client_startup_options(
        app.handle(),
        crate::ClientStartupOptions {
            local_webview_diagnostics: crate::LocalWebviewDiagnosticsMode::RequestedPort(9481),
        },
    )
    .unwrap();
    initialize_with_preflight(app.handle(), |_| {
        PortPreflight::evaluate(true, true, || Ok(())).with_starting_view_present(false)
    })
    .unwrap();

    let initial = new_native_diagnostics_session(app.handle());
    let replacement = new_native_diagnostics_session(app.handle());
    let receipt = replacement.preflight_receipt();
    assert_eq!(receipt, initial.preflight_receipt());
    assert_eq!(receipt["requested_port"], 9481);
    assert_eq!(receipt["bind_outcome"], "available");
    assert_eq!(receipt["starting_view_present"], false);
}

#[test]
fn frontend_shell_contract_clean_reload_gets_a_fresh_document_generation() {
    let latch = ClientRootRenderLatch::default();
    let clean = Url::parse("http://127.0.0.1:7686/index.html?keep=1#tab").unwrap();
    let origin = clean.origin().ascii_serialization();
    let prior = ClientViewGeneration {
        view: 7,
        navigation: 11,
    };
    latch.arm(prior, origin.clone());
    let stale = with_root_generation(&clean, prior);
    assert_eq!(prepared_root_generation(&latch, &stale, 7), Some(prior));
    assert!(latch.acknowledge(prior, &origin));
    assert_eq!(prepared_root_generation(&latch, &clean, 7), None);
    assert_eq!(prepared_root_generation(&latch, &stale, 7), None);

    let next = ClientViewGeneration {
        view: 7,
        navigation: 12,
    };
    latch.arm(next, origin.clone());
    let prepared = with_root_generation(&clean, next);
    assert_eq!(prepared.fragment(), clean.fragment());
    assert_eq!(
        prepared
            .query_pairs()
            .find(|(key, _)| key == "keep")
            .unwrap()
            .1,
        "1"
    );
    assert_eq!(prepared_root_generation(&latch, &prepared, 7), Some(next));
    assert_eq!(prepared_root_generation(&latch, &prepared, 8), None);
    assert!(!latch.acknowledge(prior, &origin));
    assert!(latch.acknowledge(next, &origin));
}

#[test]
fn resolved_window_browser_arguments_matches_main_window_configuration() {
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    let configured = "--disable-features=opaque-feature --remote-debugging-port=9223";
    context.config_mut().app.windows = vec![tauri::utils::config::WindowConfig {
        create: false,
        additional_browser_args: Some(configured.into()),
        ..Default::default()
    }];
    let app = tauri::test::mock_builder().build(context).unwrap();
    app.manage(crate::ClientStartupOptions {
        local_webview_diagnostics: crate::LocalWebviewDiagnosticsMode::RequestedPort(9441),
    });
    initialize_with_preflight(app.handle(), |_| {
        PortPreflight::evaluate(true, true, || Ok(()))
    })
    .unwrap();

    let mut main = initial_document::window_config(app.config()).unwrap();
    configure_window_browser_arguments(app.handle(), &mut main).unwrap();

    assert_eq!(
        resolved_window_browser_arguments(app.handle()),
        main.additional_browser_args
    );
    assert_eq!(
        resolved_window_browser_arguments(app.handle()).as_deref(),
        Some("--disable-features=opaque-feature --remote-debugging-port=9223 --remote-debugging-address=127.0.0.1 --remote-debugging-port=9441")
    );
}

#[test]
fn frontend_shell_contract_allows_srcdoc_subframes_without_weakening_guard() {
    let origin = Some("http://127.0.0.1:7686");
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    let guard = ShellNavigationGuard::default();
    guard.mark_frontend_active();
    let permit_op = guard
        .grant_for_navigation(GuardedShellDocument::Reconnecting, false)
        .expect("reconnecting permit granted");

    for raw in ["about:srcdoc", "about:srcdoc#section-1", "ABOUT:srcdoc"] {
        let url = Url::parse(raw).unwrap();
        let direct = shell_navigation_decision(
            &url,
            origin,
            None,
            &unavailable,
            &fallback,
            ShellNavigationState {
                frontend_active: true,
                permit: None,
                app_frame: false,
            },
        );
        assert!(
            direct.allowed,
            "{raw} must be allowed for sandboxed srcdoc frames"
        );
        assert!(!direct.open_externally, "{raw} must never open externally");

        let guarded = guard.decide(&url, origin, None, &unavailable, &fallback);
        assert!(
            guarded.allowed,
            "{raw} must be allowed by ShellNavigationGuard"
        );
        assert!(!guarded.open_externally, "{raw} must never open externally");
        assert_eq!(
            guard.pending_permit(),
            Some(GuardedShellDocument::Reconnecting),
            "{raw} must not consume or clear a pending shell navigation permit"
        );
        assert!(!navigation_allowed(
            &url,
            origin,
            None,
            &unavailable,
            &fallback
        ));
    }
    guard.revoke_operation(permit_op);

    for denied in [
        "about:blank",
        "about:srcdoc?query=1",
        "about:srcdoc/extra",
        "about://srcdoc",
        "data:text/html,<p>x</p>",
        "javascript:alert(1)",
    ] {
        let url = Url::parse(denied).unwrap();
        let decision = guard.decide(&url, origin, None, &unavailable, &fallback);
        assert!(!decision.allowed, "{denied} must remain denied");
        assert!(
            !decision.open_externally,
            "{denied} must not open externally"
        );
    }

    let external = Url::parse("https://evil.example/exfil").unwrap();
    let external_decision = guard.decide(&external, origin, None, &unavailable, &fallback);
    assert!(!external_decision.allowed);
    assert!(external_decision.open_externally);
}

#[test]
fn admitted_app_sites_load_in_frames_and_never_open_the_os_browser() {
    let origin = Some("http://127.0.0.1:7686");
    let unavailable = unavailable_url().unwrap();
    let fallback = fallback_url().unwrap();
    let active = |app_frame| ShellNavigationState {
        frontend_active: true,
        permit: None,
        app_frame,
    };
    for raw in [
        "http://127.0.4.17:45123/apps/app_a/index.html",
        "http://127.0.0.1:51234/mesh-apps/peer/app_r/",
        "http://app-0123456789abcdef0123456789abcdef.localhost:17685/apps/app_a/",
    ] {
        let url = Url::parse(raw).unwrap();
        let admitted =
            shell_navigation_decision(&url, origin, None, &unavailable, &fallback, active(true));
        assert!(admitted.allowed && !admitted.open_externally, "{raw}");
        let unknown =
            shell_navigation_decision(&url, origin, None, &unavailable, &fallback, active(false));
        assert!(
            !unknown.allowed,
            "{raw}: an unadmitted site stays cancelled"
        );
    }

    let guard = ShellNavigationGuard::default();
    guard.mark_frontend_active();
    let site = Url::parse("http://127.0.4.17:45123/apps/app_a/index.html?rev=2").unwrap();
    let before = guard.decide(&site, origin, None, &unavailable, &fallback);
    assert!(!before.allowed);
    assert!(guard.admit_app_frame_origin("http://127.0.4.17:45123"));
    let after = guard.decide(&site, origin, None, &unavailable, &fallback);
    assert!(after.allowed && !after.open_externally);
    let other_port = Url::parse("http://127.0.4.17:45124/").unwrap();
    assert!(
        !guard
            .decide(&other_port, origin, None, &unavailable, &fallback)
            .allowed
    );
    // macOS: every app has its own port on 127.0.0.1 (WKWebView routes its frames here too).
    let mac_site = Url::parse("http://127.0.0.1:55012/apps/app_a/index.html?rev=1").unwrap();
    let blocked = guard.decide(&mac_site, origin, None, &unavailable, &fallback);
    assert!(!blocked.allowed);
    assert!(guard.admit_app_frame_origin("http://127.0.0.1:55012"));
    let framed = guard.decide(&mac_site, origin, None, &unavailable, &fallback);
    assert!(framed.allowed && !framed.open_externally);
    let external = Url::parse("https://example.com/").unwrap();
    let decision = guard.decide(&external, origin, None, &unavailable, &fallback);
    assert!(
        !decision.allowed && decision.open_externally,
        "the main view stays confined"
    );
}

#[test]
fn only_daemon_app_sites_can_be_admitted() {
    for (raw, expected) in [
        ("http://127.0.4.17:45123", Some("http://127.0.4.17:45123")),
        (
            "http://127.0.0.1:51234/apps/x",
            Some("http://127.0.0.1:51234"),
        ),
        (
            "http://APP-ab.localhost:17685",
            Some("http://app-ab.localhost:17685"),
        ),
        (
            "http://mesh-cd.localhost:17685/",
            Some("http://mesh-cd.localhost:17685"),
        ),
        ("http://127.0.0.1", None),
        ("https://127.0.0.1:443", None),
        ("http://user@127.0.0.1:8080", None),
        ("http://10.0.0.5:8080", None),
        ("http://example.com:8080", None),
        ("http://evil.app-ab.localhost:17685", None),
        ("http://other.localhost:17685", None),
        ("tauri://localhost", None),
        ("not a url", None),
    ] {
        assert_eq!(
            super::navigation_guard::app_frame_origin(raw).as_deref(),
            expected,
            "{raw}"
        );
    }
}

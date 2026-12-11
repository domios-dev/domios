use super::*;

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
    assert!(guard.admit_app_frame_origin("http://127.0.4.17:45123", false));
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
    assert!(guard.admit_app_frame_origin("http://127.0.0.1:55012", false));

    // A `url` app pointing at a local dev server loads in its frame too.
    assert!(!guard.admit_app_frame_origin("http://localhost:5173", false));
    assert!(guard.admit_app_frame_origin("http://localhost:5173", true));
    let dev_server = Url::parse("http://localhost:5173/src/main.tsx").unwrap();
    let dev = guard.decide(&dev_server, origin, None, &unavailable, &fallback);
    assert!(dev.allowed && !dev.open_externally);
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
            super::navigation_guard::app_frame_origin(raw, false).as_deref(),
            expected,
            "{raw}"
        );
    }
}

#[test]
fn url_apps_on_a_local_dev_server_may_name_localhost() {
    use super::navigation_guard::app_frame_origin;
    for (raw, expected) in [
        ("http://localhost:5173", Some("http://localhost:5173")),
        ("http://127.0.0.1:3000/app", Some("http://127.0.0.1:3000")),
        ("http://[::1]:8080/", Some("http://[::1]:8080")),
        ("https://example.com:443", None),
        ("http://example.com:8080", None),
        ("http://localhost", None),
    ] {
        assert_eq!(app_frame_origin(raw, true).as_deref(), expected, "{raw}");
    }
    assert_eq!(app_frame_origin("http://localhost:5173", false), None);
    assert_eq!(app_frame_origin("http://[::1]:8080", false), None);
}

#[test]
fn app_surface_webviews_keep_their_embed_page_and_app_frames_and_send_links_out() {
    let embed = Url::parse("http://127.0.0.1:7686/app-embed.html").unwrap();
    let decide = |raw: &str, app_frame: bool| {
        app_surface_navigation_decision(&Url::parse(raw).unwrap(), &embed, None, app_frame)
    };
    let embed_load = decide("http://127.0.0.1:7686/app-embed.html#ready", false);
    assert!(embed_load.allowed && !embed_load.open_externally);
    let app_frame = decide(
        "http://app-0123456789abcdef0123456789abcdef.localhost:17685/apps/a/",
        true,
    );
    assert!(app_frame.allowed && !app_frame.open_externally);
    assert!(decide("about:srcdoc", false).allowed);

    let host_page = decide("http://127.0.0.1:7686/index.html", false);
    assert!(
        !host_page.allowed && !host_page.open_externally,
        "no other host document"
    );
    let unknown_site = decide("http://127.0.0.1:51234/apps/b/", false);
    assert!(!unknown_site.allowed, "an unadmitted site never loads");
    let external = decide("https://example.com/docs", false);
    assert!(
        !external.allowed && external.open_externally,
        "links leave for the OS browser"
    );

    let bundled = Url::parse("http://tauri.localhost/app-embed.html").unwrap();
    let shown = Url::parse("tauri://localhost/app-embed.html").unwrap();
    assert!(app_surface_navigation_decision(&shown, &bundled, None, false).allowed);
    let opaque = Url::parse("tauri://localhost/other.html").unwrap();
    assert!(!app_surface_navigation_decision(&opaque, &bundled, None, false).allowed);
}

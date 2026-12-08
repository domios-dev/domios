use std::net::Ipv4Addr;

use super::*;

fn app(id: &str) -> SiteKey {
    SiteKey::App(id.to_string())
}

fn mesh(peer: &str, app: &str) -> SiteKey {
    SiteKey::MeshApp {
        peer: peer.to_string(),
        app: app.to_string(),
    }
}

fn shared(port: u16) -> SiteGate {
    SiteGate {
        binding: ListenerBinding::Shared,
        port,
    }
}

#[test]
fn every_app_and_remote_app_gets_its_own_stable_localhost_site() {
    let own = localhost_site_host(&app("app_55e49901"));
    assert_eq!(own, localhost_site_host(&app("app_55e49901")), "stable");
    assert!(
        own.ends_with(".localhost") && !own.contains("55e49901"),
        "{own}"
    );
    assert_ne!(
        localhost_site_host(&app("app_55e49901")),
        localhost_site_host(&app("app_0000beef"))
    );
    let remote = localhost_site_host(&mesh("peer-a", "app_1"));
    assert!(
        remote.starts_with("mesh-") && remote.ends_with(".localhost"),
        "{remote}"
    );
    assert_eq!(
        remote,
        localhost_site_host(&mesh("peer-a", "app_1")),
        "stable across restarts"
    );
    assert_ne!(remote, localhost_site_host(&mesh("peer-b", "app_1")));
    assert_ne!(remote, localhost_site_host(&mesh("peer-a", "app_2")));
    assert_ne!(
        localhost_site_host(&mesh("a", "b\0c")),
        localhost_site_host(&mesh("a\0b", "c"))
    );
}

#[test]
fn labels_never_reveal_the_app_id_and_shapes_never_collide() {
    let hashed = |label: &str| label.starts_with("app-") && label.len() == 4 + 32;
    for raw in [
        "app_0123abcd",
        "App With Space",
        "a.b",
        "-lead",
        &"x".repeat(80),
        "",
        "mesh-0123",
        "app-0123abcd",
    ] {
        let label = app_host_label(raw);
        assert!(hashed(&label), "{raw:?} -> {label}");
        assert!(
            raw.is_empty() || !label.contains(raw),
            "{raw:?} leaks into {label}"
        );
        assert_eq!(label, app_host_label(raw), "stable");
    }
    // `_` vs `-` and case never fold two ids onto one site.
    assert_ne!(app_host_label("my_app"), app_host_label("my-app"));
    assert_ne!(app_host_label("my_app"), app_host_label("MY_APP"));
    let remote = mesh_app_host_label("peer", "app_0123abcd");
    assert!(
        remote.starts_with("mesh-") && remote.len() == 5 + 32,
        "{remote}"
    );
    assert_ne!(remote, app_host_label("app_0123abcd"));
}

#[test]
fn linux_addresses_are_stable_per_site_avoid_127_0_0_1_and_probe_on_collision() {
    let key = app("app_0000000a");
    let first = loopback_site_address(&key, 0);
    assert_eq!(first, loopback_site_address(&key, 0));
    assert_ne!(first, loopback_site_address(&key, 1));
    assert_ne!(first, loopback_site_address(&app("app_0000000b"), 0));
    for attempt in 0..5_000 {
        let ip = loopback_site_address(&key, attempt);
        assert_ne!(ip, Ipv4Addr::LOCALHOST);
        assert_eq!(ip.octets()[..2], [127, 0]);
    }
}

#[test]
fn stable_port_follows_the_instance_api_port() {
    assert_eq!(stable_site_port(7685), Some(17685));
    assert_eq!(stable_site_port(7687), Some(17687));
    assert_eq!(stable_site_port(0), None);
    assert_eq!(stable_site_port(60_000), None);
    assert_eq!(preferred_site_port(None, 7685), Some(17685));
    assert_eq!(preferred_site_port(Some(23000), 7685), Some(23000));
    assert_eq!(
        preferred_site_port(Some(0), 7685),
        None,
        "0 opts into ephemeral"
    );
}

#[test]
fn shared_gate_serves_a_site_only_on_its_own_host() {
    use RequestKind::{BrowserPage, BrowserResource, Tooling};
    let gate = shared(4100);
    let a = app("app_0000000a");
    let host_a = format!("{}:4100", localhost_site_host(&a));
    let host_b = format!("{}:4100", localhost_site_host(&app("app_0000000b")));
    let own_site = Admission::Redirect(format!("http://{host_a}"));
    for kind in [Tooling, BrowserPage, BrowserResource] {
        assert!(gate.admits(Some(&host_a), &a, kind));
        assert!(gate.admits(Some(&host_a.to_ascii_uppercase()), &a, kind));
        let other_port = host_a.replace(":4100", ":4101");
        assert!(!gate.admits(Some(&other_port), &a, kind));
        assert!(!gate.admits(Some(&localhost_site_host(&a)), &a, kind));
        assert!(!gate.admits(None, &a, kind));
    }
    // Another app's site never serves A's content to a browser (it would share B's origin); a
    // page asked for there is sent to A's own site.
    let on_b = Some(host_b.as_str());
    assert_eq!(
        gate.admission(on_b, &a, BrowserResource),
        Admission::Misdirected
    );
    assert_eq!(gate.admission(on_b, &a, BrowserPage), own_site);
    for kind in [Tooling, BrowserPage, BrowserResource] {
        assert_eq!(
            gate.admission(Some("rebound.example:4100"), &a, kind),
            Admission::Misdirected,
            "DNS rebinding"
        );
    }

    let remote = mesh("peer", "app_r");
    let remote_host = format!("{}:4100", localhost_site_host(&remote));
    assert!(gate.admits(Some(&remote_host), &remote, BrowserResource));
    assert!(!gate.admits(Some(&remote_host), &mesh("peer", "other"), BrowserResource));
    assert!(!gate.admits(
        Some("app-0000000a.localhost:4100"),
        &remote,
        BrowserResource
    ));
}

#[test]
fn loopback_literals_serve_tooling_and_reads_and_send_pages_to_their_own_site() {
    use RequestKind::{BrowserPage, BrowserResource, Tooling};
    let gate = shared(4100);
    let a = app("app_0000000a");
    let remote = mesh("peer", "app_r");
    for literal in ["127.0.0.1:4100", "[::1]:4100", "localhost:4100"] {
        for key in [&a, &remote] {
            assert!(
                gate.admits(Some(literal), key, Tooling),
                "{literal} tooling"
            );
            assert!(
                gate.admits(Some(literal), key, BrowserResource),
                "{literal} read"
            );
            assert_eq!(
                gate.admission(Some(literal), key, BrowserPage),
                Admission::Redirect(format!("http://{}:4100", localhost_site_host(key))),
                "{literal} page"
            );
        }
        assert!(gate.admits_any_site(Some(literal)));
    }
    assert!(gate.admits_any_site(Some("app-0000000a.localhost:4100")));
    assert!(gate.admits_any_site(Some("mesh-0123abcd.localhost:4100")));
    assert!(!gate.admits_any_site(Some("evil.example:4100")));
}

#[test]
fn dedicated_gate_serves_only_its_own_site_on_its_own_address() {
    use RequestKind::{BrowserPage, BrowserResource, Tooling};
    let gate = SiteGate {
        binding: ListenerBinding::Dedicated {
            key: app("app_0000000a"),
            host: "127.0.4.2".into(),
        },
        port: 9,
    };
    for kind in [Tooling, BrowserPage, BrowserResource] {
        assert!(gate.admits(Some("127.0.4.2:9"), &app("app_0000000a"), kind));
        assert_eq!(
            gate.admission(Some("127.0.4.2:9"), &app("app_0000000b"), kind),
            Admission::Misdirected
        );
        assert!(!gate.admits(Some("127.0.4.3:9"), &app("app_0000000a"), kind));
    }
    assert!(gate.admits_any_site(Some("127.0.4.2:9")));
    assert!(!gate.admits_any_site(Some("app-0000000a.localhost:9")));

    let mac = SiteGate {
        binding: ListenerBinding::Dedicated {
            key: app("app_0000000a"),
            host: "127.0.0.1".into(),
        },
        port: 9,
    };
    assert!(mac.admits(Some("127.0.0.1:9"), &app("app_0000000a"), BrowserPage));
    assert!(!mac.admits(Some("127.0.0.1:9"), &app("app_0000000b"), Tooling));
}

#[test]
fn tooling_serve_url_and_its_browser_frame_url() {
    let tooling = site_origin("127.0.0.1", 4100);
    let serve = app_serve_url(&tooling, "app_0000000a", "index.html?x=1");
    assert_eq!(
        serve,
        "http://127.0.0.1:4100/apps/app_0000000a/index.html?x=1"
    );
    assert_eq!(
        app_serve_url(&tooling, "app_0000000a", ""),
        "http://127.0.0.1:4100/apps/app_0000000a/"
    );
    let windows = AppSiteStrategy::LocalhostSubdomain;
    assert_eq!(
        frame_url(windows, "app_0000000a", &serve, Some(4100)),
        format!(
            "http://{}:4100/apps/app_0000000a/index.html?x=1",
            localhost_site_host(&app("app_0000000a"))
        )
    );
    for strategy in [
        AppSiteStrategy::LoopbackAddress,
        AppSiteStrategy::LoopbackPort,
    ] {
        let own = "http://127.0.4.2:4100/apps/app_0000000a/";
        assert_eq!(
            frame_url(strategy, "app_0000000a", own, Some(4100)),
            own,
            "already its own origin"
        );
    }
    // An external `url` app is framed at its own server, never moved onto an app site.
    for external in [
        "http://127.0.0.1:5173/",
        "http://localhost:3000/dashboard",
        "http://127.0.0.1:5173/apps/app_0000000a/",
        "",
        "not a url",
    ] {
        assert_eq!(
            frame_url(windows, "app_0000000a", external, Some(4100)),
            external
        );
    }
    assert_eq!(frame_url(windows, "app_0000000a", &serve, None), serve);
}

#[test]
fn app_base_url_is_the_app_tree_of_its_serve_url() {
    assert_eq!(
        app_base_url(
            "http://127.0.0.1:4100/apps/app_0000000a/index.html?x=1",
            "app_0000000a"
        ),
        Some("http://127.0.0.1:4100/apps/app_0000000a/".to_string())
    );
    assert_eq!(
        app_base_url("http://127.0.0.1:4100/apps/app_0000000a/", "app_0000000a"),
        Some("http://127.0.0.1:4100/apps/app_0000000a/".to_string())
    );
    assert_eq!(
        app_base_url("http://127.0.0.1:5173/editor", "app_0000000a"),
        None
    );
}

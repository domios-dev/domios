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
    assert_eq!(
        localhost_site_host(&app("app_55e49901")),
        "app-55e49901.localhost"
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
fn app_ids_that_are_not_dns_labels_or_mimic_remote_sites_get_hashed_labels() {
    for raw in [
        "App With Space",
        "a.b",
        "-lead",
        &"x".repeat(80),
        "",
        "mesh-0123",
        "MESH_x",
    ] {
        let label = app_host_label(raw);
        assert!(
            label.starts_with("app-") && label.len() == 20,
            "{raw:?} -> {label}"
        );
        assert_eq!(label, app_host_label(raw));
    }
}

#[test]
fn linux_addresses_are_stable_per_site_avoid_127_0_0_1_and_probe_on_collision() {
    let key = app("app_a");
    let first = loopback_site_address(&key, 0);
    assert_eq!(first, loopback_site_address(&key, 0));
    assert_ne!(first, loopback_site_address(&key, 1));
    assert_ne!(first, loopback_site_address(&app("app_b"), 0));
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
    let gate = shared(4100);
    let a = app("app_a");
    assert!(gate.admits(Some("app-a.localhost:4100"), &a, true));
    assert!(gate.admits(Some("APP-A.localhost:4100"), &a, true));
    assert!(
        !gate.admits(Some("app-b.localhost:4100"), &a, true),
        "another app's site"
    );
    assert!(
        !gate.admits(Some("rebound.example:4100"), &a, true),
        "DNS rebinding"
    );
    assert!(!gate.admits(Some("app-a.localhost:4101"), &a, true));
    assert!(!gate.admits(Some("app-a.localhost"), &a, true));
    assert!(!gate.admits(None, &a, false));

    let remote = mesh("peer", "app_r");
    let remote_host = format!("{}:4100", localhost_site_host(&remote));
    assert!(gate.admits(Some(&remote_host), &remote, true));
    assert!(!gate.admits(Some(&remote_host), &mesh("peer", "other"), true));
    assert!(!gate.admits(Some("app-a.localhost:4100"), &remote, true));
}

#[test]
fn loopback_literals_are_for_local_tooling_never_for_browser_documents() {
    let gate = shared(4100);
    let a = app("app_a");
    for literal in ["127.0.0.1:4100", "[::1]:4100", "localhost:4100"] {
        assert!(gate.admits(Some(literal), &a, false), "{literal}");
        assert!(
            !gate.admits(Some(literal), &a, true),
            "{literal} from a browser"
        );
        assert!(gate.admits_any_site(Some(literal), false));
        assert!(!gate.admits_any_site(Some(literal), true));
    }
    assert!(gate.admits_any_site(Some("app-a.localhost:4100"), true));
    assert!(gate.admits_any_site(Some("mesh-0123abcd.localhost:4100"), true));
    assert!(!gate.admits_any_site(Some("evil.example:4100"), true));
}

#[test]
fn dedicated_gate_serves_only_its_own_site_on_its_own_address() {
    let gate = SiteGate {
        binding: ListenerBinding::Dedicated {
            key: app("app_a"),
            host: "127.0.4.2".into(),
        },
        port: 9,
    };
    assert!(gate.admits(Some("127.0.4.2:9"), &app("app_a"), true));
    assert!(!gate.admits(Some("127.0.4.2:9"), &app("app_b"), true));
    assert!(!gate.admits(Some("127.0.4.3:9"), &app("app_a"), true));
    assert!(gate.admits_any_site(Some("127.0.4.2:9"), true));
    assert!(!gate.admits_any_site(Some("app-a.localhost:9"), true));

    let mac = SiteGate {
        binding: ListenerBinding::Dedicated {
            key: app("app_a"),
            host: "127.0.0.1".into(),
        },
        port: 9,
    };
    assert!(mac.admits(Some("127.0.0.1:9"), &app("app_a"), true));
    assert!(!mac.admits(Some("127.0.0.1:9"), &app("app_b"), true));
}

#[test]
fn serve_urls_and_loopback_equivalents() {
    let origin = site_origin("app-a.localhost", 4100);
    assert_eq!(
        app_serve_url(&origin, "app_a", "index.html"),
        "http://app-a.localhost:4100/apps/app_a/index.html"
    );
    assert_eq!(
        app_serve_url(&origin, "app_a", ""),
        "http://app-a.localhost:4100/apps/app_a/"
    );
    assert_eq!(
        loopback_equivalent("http://app-a.localhost:4100/apps/app_a/index.html?x=1"),
        "http://127.0.0.1:4100/apps/app_a/index.html?x=1"
    );
    for unchanged in [
        "http://127.0.0.2:9/apps/a/",
        "http://example.com:9/",
        "not a url",
    ] {
        assert_eq!(loopback_equivalent(unchanged), unchanged);
    }
}

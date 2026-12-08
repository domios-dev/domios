use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;

use super::super::{AppServerTarget, AppTargetLookup};
use super::*;
use crate::service::workspace_apps::types::AppScope;

fn dir_lookup(root: PathBuf) -> AppTargetLookup {
    Arc::new(move |app_id: &str| {
        matches!(app_id, "app_0000000a" | "app_0000000b").then(|| AppServerTarget::Dir {
            root: root.clone(),
            entry: "index.html".into(),
            backend: None,
            core_backend: None,
            scope: AppScope::General,
        })
    })
}

fn state(root: PathBuf) -> AppServerState {
    AppServerState {
        lookup: dir_lookup(root),
        mesh: Arc::new(Mutex::new(None)),
        svc: std::sync::Weak::new(),
        gate: Arc::new(SiteGate {
            binding: ListenerBinding::Shared,
            port: 0,
        }),
    }
}

/// The `*.localhost` host of an app's own site.
fn site(id: &str) -> String {
    origin::localhost_site_host(&app(id))
}

fn app(id: &str) -> SiteKey {
    SiteKey::App(id.to_string())
}

fn no_redirect_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

/// `browser`: the Domios host framing the page (a cross-site iframe navigation). Otherwise the
/// headers Node's fetch sends, which carry no `Sec-Fetch-Site` and no `Origin`.
async fn status(port: u16, path: &str, host: &str, browser: bool) -> u16 {
    let client = no_redirect_client();
    let mut request = client
        .get(format!("http://127.0.0.1:{port}{path}"))
        .header("host", host);
    request = if browser {
        request
            .header("sec-fetch-site", "cross-site")
            .header("sec-fetch-dest", "iframe")
            .header("sec-fetch-mode", "navigate")
    } else {
        request.header("sec-fetch-mode", "cors")
    };
    request.send().await.unwrap().status().as_u16()
}

/// Where a browser opening `path` on `host` is sent.
async fn location(port: u16, path: &str, host: &str) -> String {
    let response = no_redirect_client()
        .get(format!("http://127.0.0.1:{port}{path}"))
        .header("host", host)
        .header("sec-fetch-site", "none")
        .header("sec-fetch-mode", "navigate")
        .header("sec-fetch-dest", "document")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 307);
    response.headers()["location"].to_str().unwrap().to_string()
}

/// A request a browser document sends to `path`, with the given Fetch Metadata.
async fn browser_request(
    port: u16,
    method: reqwest::Method,
    path: &str,
    host: &str,
    metadata: &[(&str, &str)],
) -> u16 {
    let client = no_redirect_client();
    let mut request = client
        .request(method, format!("http://127.0.0.1:{port}{path}"))
        .header("host", host);
    for (name, value) in metadata {
        request = request.header(*name, *value);
    }
    request.send().await.unwrap().status().as_u16()
}

#[tokio::test]
async fn localhost_sites_share_one_listener_and_each_is_served_only_on_its_own_host() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("index.html"), "<h1>A</h1>").unwrap();
    let rt = tokio::runtime::Handle::current();
    let pool = AppSitePool::new(AppSiteStrategy::LocalhostSubdomain);
    let st = || state(tmp.path().to_path_buf());

    let a = pool.ensure(&rt, st(), app("app_0000000a"), None).unwrap();
    let b = pool.ensure(&rt, st(), app("app_0000000b"), None).unwrap();
    let remote_key = SiteKey::MeshApp {
        peer: "peer".into(),
        app: "app_r".into(),
    };
    let remote = pool.ensure(&rt, st(), remote_key.clone(), None).unwrap();
    let port = pool.site_port(&app("app_0000000a")).unwrap();
    assert_eq!(
        a.frame,
        format!("http://{site_a}:{port}", site_a = site("app_0000000a"))
    );
    assert_eq!(
        b.frame,
        format!("http://{site_b}:{port}", site_b = site("app_0000000b"))
    );
    assert_eq!(
        a.tooling,
        format!("http://127.0.0.1:{port}"),
        "processes use the IP"
    );
    assert_eq!(b.tooling, a.tooling);
    assert_eq!(
        remote.frame,
        format!("http://{}:{port}", origin::localhost_site_host(&remote_key))
    );
    assert_eq!(pool.dedicated_site_count(), 0);

    let host_a = format!("{site_a}:{port}", site_a = site("app_0000000a"));
    assert_eq!(
        status(port, "/apps/app_0000000a/index.html", &host_a, true).await,
        200
    );
    assert_eq!(
        status(port, "/__domios/bridge.js", &host_a, true).await,
        200
    );
    // App B is never served on app A's site (it would share A's origin): a resource is refused
    // and a page is sent to B's own site.
    let b_page = "/apps/app_0000000b/index.html";
    assert_eq!(
        browser_request(
            port,
            reqwest::Method::GET,
            b_page,
            &host_a,
            &[("sec-fetch-site", "same-origin")]
        )
        .await,
        421
    );
    assert_eq!(
        status(port, b_page, &host_a, true).await,
        307,
        "a page for B goes to B's site"
    );
    assert_eq!(
        location(port, b_page, &host_a).await,
        format!(
            "http://{site_b}:{port}{b_page}",
            site_b = site("app_0000000b")
        )
    );
    assert_eq!(
        status(port, "/mesh-apps/peer/app_r/", &host_a, true).await,
        307
    );
    // The tooling URL: processes are served; a browser opening it (an agent's Browser surface,
    // a pasted link) lands on the app's own site, query included.
    let loopback = format!("127.0.0.1:{port}");
    assert_eq!(
        status(port, "/apps/app_0000000a/index.html", &loopback, false).await,
        200
    );
    assert_eq!(
        status(port, "/mesh-apps/peer/app_r/", &loopback, false).await,
        503,
        "remote apps pass the gate for local tooling (no Mesh transport in this fixture)"
    );
    assert_eq!(
        status(port, "/apps/app_0000000a/index.html", &loopback, true).await,
        307
    );
    assert_eq!(
        location(port, "/apps/app_0000000a/index.html?x=1", &loopback).await,
        format!(
            "http://{site_a}:{port}/apps/app_0000000a/index.html?x=1",
            site_a = site("app_0000000a")
        )
    );
    assert_eq!(
        status(
            port,
            "/apps/app_0000000a/index.html",
            &format!("rebound.example:{port}"),
            true
        )
        .await,
        421
    );

    if std::net::TcpListener::bind("[::1]:0").is_ok() {
        tokio::net::TcpStream::connect(("::1", port))
            .await
            .expect("[::1] answers so *.localhost never waits on an IPv6 fallback");
    }
}

#[tokio::test]
async fn shared_listener_takes_the_stable_port_when_it_is_free() {
    let tmp = tempfile::tempdir().unwrap();
    let free = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let pool = AppSitePool::new(AppSiteStrategy::LocalhostSubdomain);
    let origin = pool
        .ensure(
            &tokio::runtime::Handle::current(),
            state(tmp.path().to_path_buf()),
            app("app_0000000a"),
            Some(free),
        )
        .unwrap();
    assert_eq!(
        origin.frame,
        format!("http://{site_a}:{free}", site_a = site("app_0000000a"))
    );
    assert_eq!(origin.tooling, format!("http://127.0.0.1:{free}"));
}

#[tokio::test]
async fn dedicated_sites_get_their_own_listener_and_are_reclaimed_only_after_registration() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("index.html"), "<h1>A</h1>").unwrap();
    let rt = tokio::runtime::Handle::current();
    let pool = AppSitePool::new(AppSiteStrategy::LoopbackPort);
    let st = || state(tmp.path().to_path_buf());

    let a = pool.ensure(&rt, st(), app("app_0000000a"), None).unwrap();
    let b = pool.ensure(&rt, st(), app("app_0000000b"), None).unwrap();
    assert_ne!(a, b);
    assert_eq!(
        pool.ensure(&rt, st(), app("app_0000000a"), None).unwrap(),
        a,
        "one site per app"
    );
    let a_port = pool.site_port(&app("app_0000000a")).unwrap();
    assert_eq!(a.frame, format!("http://127.0.0.1:{a_port}"));
    assert_eq!(
        a.tooling, a.frame,
        "a dedicated site is one origin for both"
    );

    let own = format!("127.0.0.1:{a_port}");
    assert_eq!(
        status(a_port, "/apps/app_0000000a/index.html", &own, true).await,
        200
    );
    assert_eq!(
        status(a_port, "/apps/app_0000000b/index.html", &own, true).await,
        421
    );

    pool.publish(&app("app_0000000a"));
    pool.reclaim(|_| false);
    assert_eq!(
        pool.site_port(&app("app_0000000a")),
        None,
        "registered and gone"
    );
    assert!(
        pool.site_port(&app("app_0000000b")).is_some(),
        "a launch that has not registered yet keeps its site"
    );
    pool.publish(&app("app_0000000b"));
    pool.reclaim(|key| key == &app("app_0000000b"));
    assert_eq!(pool.dedicated_site_count(), 1);
}

#[tokio::test]
async fn browsers_may_read_across_sites_but_only_the_app_itself_may_write() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("index.html"), "<h1>A</h1>").unwrap();
    let rt = tokio::runtime::Handle::current();
    let pool = AppSitePool::new(AppSiteStrategy::LocalhostSubdomain);
    pool.ensure(
        &rt,
        state(tmp.path().to_path_buf()),
        app("app_0000000a"),
        None,
    )
    .unwrap();
    let port = pool.site_port(&app("app_0000000a")).unwrap();
    let host = format!("{site_a}:{port}", site_a = site("app_0000000a"));
    let page = "/apps/app_0000000a/index.html";
    let get = reqwest::Method::GET;
    let post = reqwest::Method::POST;
    let cross = |mode: &'static str, dest: &'static str| {
        [
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", mode),
            ("sec-fetch-dest", dest),
        ]
    };

    // The host frames the app and a person opens it: allowed.
    assert_eq!(
        browser_request(port, get.clone(), page, &host, &cross("navigate", "iframe")).await,
        200
    );
    assert_eq!(
        browser_request(
            port,
            get.clone(),
            page,
            &host,
            &[
                ("sec-fetch-site", "none"),
                ("sec-fetch-mode", "navigate"),
                ("sec-fetch-dest", "document")
            ]
        )
        .await,
        200
    );
    // Reads from another site are served; the same-origin policy keeps the body from that page
    // unless the app grants CORS. Apps, Canvas and the host may show each other's media.
    assert_eq!(
        browser_request(port, get.clone(), page, &host, &cross("cors", "empty")).await,
        200
    );
    assert_eq!(
        browser_request(port, get.clone(), page, &host, &cross("no-cors", "image")).await,
        200
    );
    // A cross-site form or no-cors text/plain POST (the canvas-board / backend CSRF vector).
    assert_eq!(
        browser_request(port, post.clone(), page, &host, &cross("no-cors", "empty")).await,
        403
    );
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &host,
            &cross("navigate", "iframe")
        )
        .await,
        403
    );
    // Same-site but another origin (macOS: another app on another port) is still refused.
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &host,
            &[("sec-fetch-site", "same-site"), ("sec-fetch-mode", "cors")]
        )
        .await,
        403
    );
    // The app's own page writing to itself passes the gate (a static page then answers 405).
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &host,
            &[
                ("sec-fetch-site", "same-origin"),
                ("sec-fetch-mode", "cors")
            ]
        )
        .await,
        405
    );
    // Engines without Fetch Metadata are judged by Origin against the site.
    let own_origin = format!("http://{host}");
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &host,
            &[("origin", "http://evil.example")]
        )
        .await,
        403
    );
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &host,
            &[("origin", own_origin.as_str())]
        )
        .await,
        405
    );
    // The shared bridge script follows the same rule.
    assert_eq!(
        browser_request(
            port,
            get.clone(),
            "/__domios/bridge.js",
            &host,
            &cross("no-cors", "script")
        )
        .await,
        200
    );
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            "/__domios/bridge.js",
            &host,
            &cross("no-cors", "empty")
        )
        .await,
        403
    );
    // A page on another site writing to the app through its tooling URL is refused the same way.
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &format!("127.0.0.1:{port}"),
            &cross("no-cors", "empty")
        )
        .await,
        403
    );
    // Local tooling (curl, Node fetch) carries no browser metadata and is not a CSRF vector.
    assert_eq!(
        browser_request(
            port,
            post.clone(),
            page,
            &format!("127.0.0.1:{port}"),
            &[("sec-fetch-mode", "cors")]
        )
        .await,
        405
    );
}

#[test]
fn browser_evidence_is_fetch_site_or_origin_never_node_fetch_mode() {
    let headers = |pairs: &[(&'static str, &'static str)]| {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, value.parse().unwrap());
        }
        map
    };
    assert!(!from_browser(&headers(&[])));
    assert!(!from_browser(&headers(&[("sec-fetch-mode", "cors")])));
    assert!(from_browser(&headers(&[("sec-fetch-site", "same-origin")])));
    assert!(from_browser(&headers(&[("origin", "http://a.example")])));
}

#[tokio::test]
async fn closing_and_failed_launches_release_listeners_and_remote_sites_are_bounded_lru() {
    let tmp = tempfile::tempdir().unwrap();
    let rt = tokio::runtime::Handle::current();
    let pool = AppSitePool::new(AppSiteStrategy::LoopbackPort);
    let st = || state(tmp.path().to_path_buf());

    for round in 0..40 {
        let key = app(&format!("app_{round:08x}"));
        pool.ensure(&rt, st(), key.clone(), None).unwrap();
        pool.release(&key);
    }
    assert_eq!(
        pool.dedicated_site_count(),
        0,
        "open/close churn leaves no listener"
    );

    let mesh = |n: usize| SiteKey::MeshApp {
        peer: "peer".into(),
        app: format!("app_{n}"),
    };
    for n in 0..MAX_MESH_SITES {
        pool.ensure(&rt, st(), mesh(n), None).unwrap();
    }
    pool.ensure(&rt, st(), mesh(0), None).unwrap();
    pool.ensure(&rt, st(), mesh(MAX_MESH_SITES), None).unwrap();
    assert_eq!(
        pool.dedicated_site_count(),
        MAX_MESH_SITES,
        "remote sites are bounded"
    );
    assert!(pool.site_port(&mesh(0)).is_some(), "a recent hit is kept");
    assert!(
        pool.site_port(&mesh(1)).is_none(),
        "the least recently used goes first"
    );

    // A site a live frame still shows is never evicted; released, it is LRU again.
    pool.hold(&mesh(2), "frame_1");
    pool.ensure(&rt, st(), mesh(MAX_MESH_SITES + 1), None)
        .unwrap();
    assert!(pool.site_port(&mesh(2)).is_some(), "a shown site is kept");
    assert!(pool.site_port(&mesh(3)).is_none(), "the next oldest goes");
    pool.unhold(&mesh(2), "frame_1");
    pool.ensure(&rt, st(), mesh(MAX_MESH_SITES + 2), None)
        .unwrap();
    assert!(pool.site_port(&mesh(2)).is_none(), "released, it ages out");

    pool.reclaim(|key| !matches!(key, SiteKey::MeshApp { .. }));
    assert_eq!(
        pool.dedicated_site_count(),
        0,
        "unpaired peers lose their sites"
    );
}

#[tokio::test]
async fn linux_sites_probe_the_next_own_address_when_another_process_holds_one() {
    if cfg!(target_os = "macos") {
        return; // macOS configures only 127.0.0.1; it uses LoopbackPort.
    }
    let tmp = tempfile::tempdir().unwrap();
    let key = app("app_0000000a");
    let first = origin::loopback_site_address(&key, 0);
    let Ok(squatter) = std::net::TcpListener::bind((first, 0)) else {
        return;
    };
    let port = squatter.local_addr().unwrap().port();
    let pool = AppSitePool::new(AppSiteStrategy::LoopbackAddress);
    let origins = pool
        .ensure(
            &tokio::runtime::Handle::current(),
            state(tmp.path().to_path_buf()),
            key,
            Some(port),
        )
        .unwrap();
    let second = origin::loopback_site_address(&app("app_0000000a"), 1);
    assert_eq!(
        origins.frame,
        format!("http://{second}:{port}"),
        "same port, next address"
    );
    let status = pool.origin_port_status(Some(port));
    assert_eq!(status.fallback, None);
    assert_eq!(status.fallback_sites, 0);
    assert!(status.stable_across_restarts);
    drop(squatter);
}

#[test]
fn macos_reports_per_app_ports_as_not_stable_across_restarts() {
    let status = AppSitePool::new(AppSiteStrategy::LoopbackPort).origin_port_status(Some(17685));
    assert_eq!(status.strategy, "loopback_port");
    assert!(!status.stable_across_restarts);
}

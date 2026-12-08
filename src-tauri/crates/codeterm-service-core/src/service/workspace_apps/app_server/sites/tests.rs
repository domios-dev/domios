use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;

use super::super::{AppServerTarget, AppTargetLookup};
use super::*;
use crate::service::workspace_apps::types::AppScope;

fn dir_lookup(root: PathBuf) -> AppTargetLookup {
    Arc::new(move |app_id: &str| {
        matches!(app_id, "app_a" | "app_b").then(|| AppServerTarget::Dir {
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

fn app(id: &str) -> SiteKey {
    SiteKey::App(id.to_string())
}

async fn status(port: u16, path: &str, host: &str, browser: bool) -> u16 {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut request = client
        .get(format!("http://127.0.0.1:{port}{path}"))
        .header("host", host);
    if browser {
        request = request
            .header("sec-fetch-dest", "iframe")
            .header("sec-fetch-mode", "navigate");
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

    let a = pool.ensure(&rt, st(), app("app_a"), None).unwrap();
    let b = pool.ensure(&rt, st(), app("app_b"), None).unwrap();
    let remote_key = SiteKey::MeshApp {
        peer: "peer".into(),
        app: "app_r".into(),
    };
    let remote = pool.ensure(&rt, st(), remote_key.clone(), None).unwrap();
    let port = pool.site_port(&app("app_a")).unwrap();
    assert_eq!(a, format!("http://app-a.localhost:{port}"));
    assert_eq!(b, format!("http://app-b.localhost:{port}"));
    assert_eq!(
        remote,
        format!("http://{}:{port}", origin::localhost_site_host(&remote_key))
    );
    assert_eq!(pool.dedicated_site_count(), 0);

    let host_a = format!("app-a.localhost:{port}");
    assert_eq!(
        status(port, "/apps/app_a/index.html", &host_a, true).await,
        200
    );
    assert_eq!(
        status(port, "/__domios/bridge.js", &host_a, true).await,
        200
    );
    assert_eq!(
        status(port, "/apps/app_b/index.html", &host_a, true).await,
        421,
        "app B is never served on app A's site"
    );
    assert_eq!(
        status(port, "/mesh-apps/peer/app_r/", &host_a, true).await,
        421
    );
    let loopback = format!("127.0.0.1:{port}");
    assert_eq!(
        status(port, "/apps/app_a/index.html", &loopback, true).await,
        421
    );
    assert_eq!(
        status(port, "/apps/app_a/index.html", &loopback, false).await,
        200
    );
    assert_eq!(
        status(
            port,
            "/apps/app_a/index.html",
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
            app("app_a"),
            Some(free),
        )
        .unwrap();
    assert_eq!(origin, format!("http://app-a.localhost:{free}"));
}

#[tokio::test]
async fn dedicated_sites_get_their_own_listener_and_are_reclaimed_only_after_registration() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("index.html"), "<h1>A</h1>").unwrap();
    let rt = tokio::runtime::Handle::current();
    let pool = AppSitePool::new(AppSiteStrategy::LoopbackPort);
    let st = || state(tmp.path().to_path_buf());

    let a = pool.ensure(&rt, st(), app("app_a"), None).unwrap();
    let b = pool.ensure(&rt, st(), app("app_b"), None).unwrap();
    assert_ne!(a, b);
    assert_eq!(
        pool.ensure(&rt, st(), app("app_a"), None).unwrap(),
        a,
        "one site per app"
    );
    let a_port = pool.site_port(&app("app_a")).unwrap();
    assert_eq!(a, format!("http://127.0.0.1:{a_port}"));

    let own = format!("127.0.0.1:{a_port}");
    assert_eq!(
        status(a_port, "/apps/app_a/index.html", &own, true).await,
        200
    );
    assert_eq!(
        status(a_port, "/apps/app_b/index.html", &own, true).await,
        421
    );

    pool.publish(&app("app_a"));
    pool.reclaim(|_| false);
    assert_eq!(pool.site_port(&app("app_a")), None, "registered and gone");
    assert!(
        pool.site_port(&app("app_b")).is_some(),
        "a launch that has not registered yet keeps its site"
    );
    pool.publish(&app("app_b"));
    pool.reclaim(|key| key == &app("app_b"));
    assert_eq!(pool.dedicated_site_count(), 1);
}

//! Managed-backend site isolation: processes use the tooling URL, browsers only the app's own
//! site, and cross-site browser writes are refused.

use super::types::ActiveAppInstance;

pub(super) async fn assert_tooling_and_frame_sites(
    client: &reqwest::Client,
    opened: &ActiveAppInstance,
    base_app_url: &str,
) {
    // App CLIs and agents use serve_url: a loopback IP the OS resolver reaches (never *.localhost).
    let tooling = url::Url::parse(&opened.serve_url).unwrap();
    assert!(
        tooling.host_str().is_some_and(|h| h.starts_with("127.")),
        "{}",
        opened.serve_url
    );
    let health_url = format!("{base_app_url}/api/health");
    let node_fetch = client.get(&health_url).header("sec-fetch-mode", "cors");
    assert_eq!(
        node_fetch.send().await.unwrap().status(),
        200,
        "Node fetch reaches the API"
    );
    let framed = url::Url::parse(&opened.frame_url).unwrap();
    let frame_host = format!("{}:{}", framed.host_str().unwrap(), framed.port().unwrap());
    let tooling_host = format!(
        "{}:{}",
        tooling.host_str().unwrap(),
        tooling.port().unwrap()
    );
    let browser = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let from = |method: reqwest::Method, host: &str, site: &'static str, mode: &'static str| {
        browser
            .request(method, &health_url)
            .header("host", host)
            .header("sec-fetch-site", site)
            .header("sec-fetch-mode", mode)
    };
    let get = reqwest::Method::GET;

    // A browser opening the tooling URL (an agent's Browser surface) lands on the app's own site.
    let opened_in_browser = from(get.clone(), &tooling_host, "none", "navigate")
        .send()
        .await
        .unwrap();
    if frame_host == tooling_host {
        assert_eq!(opened_in_browser.status(), 200);
    } else {
        assert_eq!(opened_in_browser.status(), 307);
        assert_eq!(
            opened_in_browser.headers()["location"].to_str().unwrap(),
            health_url.replacen(&tooling_host, &frame_host, 1)
        );
    }
    // The app calling its own /api, and another page reading it (the body stays opaque to it).
    for (host, site, mode) in [
        (&frame_host, "same-origin", "cors"),
        (&tooling_host, "cross-site", "no-cors"),
    ] {
        let status = from(get.clone(), host, site, mode)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(status, 200, "{host} {site}");
    }
    let own_write = from(reqwest::Method::POST, &frame_host, "same-origin", "cors");
    assert_ne!(own_write.body("x").send().await.unwrap().status(), 403);
    let csrf = from(reqwest::Method::POST, &frame_host, "cross-site", "no-cors");
    assert_eq!(
        csrf.body("x").send().await.unwrap().status(),
        403,
        "cross-site write refused"
    );
}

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
    let as_browser = |host: &str| {
        client
            .get(&health_url)
            .header("host", host)
            .header("sec-fetch-site", "same-origin")
    };
    let framed = url::Url::parse(&opened.frame_url).unwrap();
    let frame_host = format!("{}:{}", framed.host_str().unwrap(), framed.port().unwrap());
    let tooling_host = format!(
        "{}:{}",
        tooling.host_str().unwrap(),
        tooling.port().unwrap()
    );
    // A browser document reaches the app only on its own site (Windows: never the shared IP).
    let on_tooling = as_browser(&tooling_host).send().await.unwrap().status();
    assert_eq!(
        on_tooling,
        if frame_host == tooling_host { 200 } else { 421 }
    );
    assert_eq!(as_browser(&frame_host).send().await.unwrap().status(), 200);
    let csrf = client
        .post(format!("{base_app_url}/api/echo"))
        .header("host", &frame_host);
    let csrf = csrf
        .header("sec-fetch-site", "cross-site")
        .header("sec-fetch-mode", "no-cors");
    assert_eq!(
        csrf.body("x").send().await.unwrap().status(),
        403,
        "cross-site write refused"
    );
}

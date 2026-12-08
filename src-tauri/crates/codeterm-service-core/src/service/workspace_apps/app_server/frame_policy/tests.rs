use super::*;

#[test]
fn only_this_instances_domios_ui_may_frame_apps() {
    let api = ApiConfig {
        host: "0.0.0.0".into(),
        mesh_tailnet_host: Some("box.tail1234.ts.net".into()),
        port: 7687,
        cors_allow_origins: vec![
            "https://ui.example/".into(),
            "*".into(),
            "https://*.example".into(),
            "not a url".into(),
        ],
        ..ApiConfig::default()
    };
    let dev = url::Url::parse("http://127.0.0.1:1450/").unwrap();
    let origins = AppHostOrigins::from_config(&api, Some(&dev));
    for expected in [
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://127.0.0.1:7687",
        "http://localhost:7687",
        "http://127.0.0.1:1450",
        "https://ui.example",
        "http://box.tail1234.ts.net:7687",
    ] {
        assert!(
            origins.origins().iter().any(|origin| origin == expected),
            "{expected} missing from {origins:?}"
        );
    }
    assert!(origins.origins().iter().all(|origin| {
        !origin.contains('*') && !origin.ends_with('/') && !origin.contains("0.0.0.0")
    }));
    let mut unique = origins.origins().to_vec();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), origins.origins().len());

    let policy = origins.frame_ancestors();
    assert!(policy.starts_with("frame-ancestors 'self' "), "{policy}");
    assert!(policy.contains(" http://127.0.0.1:1450"));
    assert!(!policy.contains(" *"));
    assert_eq!(
        AppHostOrigins::default().frame_ancestors(),
        "frame-ancestors 'self'"
    );
}

#[test]
fn the_served_bridge_knows_only_these_origins() {
    let origins = vec!["http://tauri.localhost".to_string()];
    let script = super::super::bridge::bridge_js_for(&origins);
    assert!(script.contains(r#"var HOST_ORIGINS = ["http://tauri.localhost"];"#));
    assert!(!script.contains("__DOMIOS_HOST_ORIGINS__"));
    assert!(
        !script.contains("postMessage(message, \"*\")"),
        "never posts to any origin"
    );
}

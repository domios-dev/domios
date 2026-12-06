use super::{PluginManifest, TitlebarTrayCap};
use crate::titlebar_tray::{MAX_TRAY_REFRESH_MS, MIN_TRAY_REFRESH_MS};

fn base_manifest(capabilities_json: &str) -> String {
    format!(
        r#"{{
            "id": "sample-tray",
            "version": "1.0.0",
            "displayName": "Sample Tray",
            "hostIoJobs": true,
            "capabilities": {capabilities_json}
        }}"#
    )
}

#[test]
fn titlebar_tray_accepts_boolean_forms() {
    let enabled =
        PluginManifest::from_json_str(&base_manifest(r#"{ "titlebarTray": true }"#)).unwrap();
    assert!(enabled.capabilities.titlebar_tray.enabled());
    assert_eq!(enabled.capabilities.titlebar_tray.icon, None);
    assert_eq!(enabled.capabilities.titlebar_tray.label, None);
    assert_eq!(enabled.capabilities.titlebar_tray.refresh_ms, None);

    let disabled =
        PluginManifest::from_json_str(&base_manifest(r#"{ "titlebarTray": false }"#)).unwrap();
    assert!(!disabled.capabilities.titlebar_tray.enabled());

    let omitted = PluginManifest::from_json_str(&base_manifest(r#"{}"#)).unwrap();
    assert!(!omitted.capabilities.titlebar_tray.enabled());
}

#[test]
fn titlebar_tray_accepts_structured_config_and_clamps_refresh_ms() {
    let manifest = PluginManifest::from_json_str(&base_manifest(
        r#"{ "titlebarTray": { "icon": " cpu ", "label": " Local AI ", "refreshMs": 500 } }"#,
    ))
    .unwrap();
    assert_eq!(
        manifest.capabilities.titlebar_tray,
        TitlebarTrayCap {
            enabled: true,
            icon: Some("cpu".to_string()),
            label: Some("Local AI".to_string()),
            refresh_ms: Some(MIN_TRAY_REFRESH_MS),
        }
    );

    let slow = PluginManifest::from_json_str(&base_manifest(
        r#"{ "titlebarTray": { "refreshMs": 9999999 } }"#,
    ))
    .unwrap();
    assert_eq!(
        slow.capabilities.titlebar_tray.refresh_ms,
        Some(MAX_TRAY_REFRESH_MS)
    );
}

#[test]
fn titlebar_tray_rejects_unknown_config_fields() {
    let err = PluginManifest::from_json_str(&base_manifest(
        r#"{ "titlebarTray": { "icon": "cpu", "bogus": true } }"#,
    ))
    .expect_err("unknown field must fail manifest parse");
    assert!(!err.is_empty());
}

#[test]
fn titlebar_tray_serializes_symmetrically() {
    let flag = TitlebarTrayCap {
        enabled: true,
        icon: None,
        label: None,
        refresh_ms: None,
    };
    assert_eq!(
        serde_json::to_value(&flag).unwrap(),
        serde_json::json!(true)
    );

    let configured = TitlebarTrayCap {
        enabled: true,
        icon: Some("mic".into()),
        label: Some("Voice".into()),
        refresh_ms: Some(5_000),
    };
    assert_eq!(
        serde_json::to_value(&configured).unwrap(),
        serde_json::json!({ "icon": "mic", "label": "Voice", "refreshMs": 5000 })
    );
}

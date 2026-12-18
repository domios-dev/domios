use super::*;
use codeterm_plugin::js_runtime::PluginManifest;

#[test]
fn placeholders_fill_and_unknown_stay_literal() {
    let out = render_hint("a {unit_age} b {unit_rounds} c {other} {", "5m", 7).unwrap();
    assert_eq!(out, "a 5m b 7 c {other} {");
}

#[test]
fn empty_text_renders_nothing() {
    assert_eq!(render_hint("  ", "1m", 1), None);
}

fn bundle(granted: bool, settings: Value) -> BundleState {
    let manifest = PluginManifest::from_json_str(
        r#"{"id":"p","version":"1.0.0","displayName":"P","entry":"p.js","hostApi":2,
            "signalHints":[{"id":"unit","enabledSetting":"on","textSetting":"text"}]}"#,
    )
    .unwrap();
    let mut permissions = manifest.permissions.clone();
    permissions.signal_hints = granted;
    let schema: Value = serde_json::from_str(
        r#"[{"kind":"section","fields":[
            {"kind":"toggle","key":"on","default":true},
            {"kind":"text","key":"text","default":"shipped"}]}]"#,
    )
    .unwrap();
    BundleState {
        manifest,
        permissions,
        settings,
        schema: Some(schema),
    }
}

#[test]
fn granted_declaration_falls_back_to_schema_defaults_then_overrides() {
    assert_eq!(
        declared_templates(&bundle(true, Value::Null)),
        vec!["shipped".to_string()]
    );
    let tuned = serde_json::json!({"text": "mine"});
    assert_eq!(
        declared_templates(&bundle(true, tuned)),
        vec!["mine".to_string()]
    );
}

#[test]
fn ungranted_or_switched_off_declarations_contribute_nothing() {
    assert!(declared_templates(&bundle(false, Value::Null)).is_empty());
    let off = serde_json::json!({"on": false});
    assert!(declared_templates(&bundle(true, off)).is_empty());
}

#[test]
fn age_formats_minutes_and_hours() {
    assert_eq!(format_unit_age(30_000), "<1m");
    assert_eq!(format_unit_age(5 * 60_000), "5m");
    assert_eq!(format_unit_age(125 * 60_000), "2h05m");
}

#[test]
fn disabled_plugin_contributes_no_hint_and_reenabling_restores_it() {
    assert!(declared_templates(&bundle(true, serde_json::json!({"enabled": false}))).is_empty());
    assert_eq!(
        declared_templates(&bundle(true, serde_json::json!({"enabled": true}))),
        vec!["shipped".to_string()]
    );

    let root = tempfile::tempdir().unwrap();
    let plugin_id = "demo-hint-toggle-test";
    let dir = root.path().join(plugin_id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("grants.yaml"),
        "permissions:\n  signal_hints: true\n",
    )
    .unwrap();
    std::fs::write(dir.join("config.yaml"), "on: true\ntext: active-hint\n").unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        serde_json::json!({
            "id": plugin_id,
            "version": "1.0.0",
            "displayName": "Demo Hint",
            "permissions": { "signalHints": true },
            "signalHints": [{ "id": "unit", "enabledSetting": "on", "textSetting": "text" }]
        })
        .to_string(),
    )
    .unwrap();

    assert_eq!(
        collect_hints_from_bundles(root.path(), None),
        vec!["active-hint".to_string()]
    );

    let disabled_cfg = std::collections::HashMap::from([(
        plugin_id.to_string(),
        serde_json::json!({ "enabled": false }),
    )]);
    assert!(collect_hints_from_bundles(root.path(), Some(&disabled_cfg)).is_empty());

    let reenabled_cfg = std::collections::HashMap::from([(
        plugin_id.to_string(),
        serde_json::json!({ "enabled": true }),
    )]);
    assert_eq!(
        collect_hints_from_bundles(root.path(), Some(&reenabled_cfg)),
        vec!["active-hint".to_string()]
    );

    std::fs::write(
        dir.join("config.yaml"),
        "enabled: false\non: true\ntext: active-hint\n",
    )
    .unwrap();
    assert!(collect_hints_from_bundles(root.path(), None).is_empty());

    std::fs::write(
        dir.join("config.yaml"),
        "enabled: true\non: true\ntext: active-hint\n",
    )
    .unwrap();
    assert_eq!(
        collect_hints_from_bundles(root.path(), None),
        vec!["active-hint".to_string()]
    );
}

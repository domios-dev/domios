use std::fs;

use crate::js_runtime::PluginManifest;

fn minimal_manifest_with_apps(apps_json: &str, extra_fields: &str) -> String {
    format!(
        r#"{{
            "id": "bitwarden",
            "version": "1.0.0",
            "displayName": "Bitwarden",
            "hostIoJobs": true,
            "entry": "dist/plugin.js",
            {extra_fields}
            "apps": {apps_json}
        }}"#
    )
}

#[test]
fn valid_bundled_app_parses_and_resolves_inside_plugin_dir() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin_root = tmp.path().join("bitwarden");
    let app_dir = plugin_root.join("app");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "<!doctype html><h1>Vault</h1>").unwrap();
    let manifest_path = plugin_root.join("plugin.json");
    let json = minimal_manifest_with_apps(
        r#"[{
            "slug": "bitwarden",
            "title": "Bitwarden",
            "description": "Browse, reveal, copy, and manage your Bitwarden vault inside Domios.",
            "icon": "shield",
            "dir": "app",
            "entry": "index.html",
            "openHandles": ["vault_refresh"]
        }]"#,
        r#""capabilities": { "secretBackend": true }, "permissions": { "secrets": true },"#,
    );
    fs::write(&manifest_path, json).unwrap();

    let manifest = PluginManifest::load(&manifest_path).expect("valid bundled app manifest");
    assert_eq!(manifest.apps.len(), 1);
    assert_eq!(manifest.resolved_apps.len(), 1);
    let desc = &manifest.resolved_apps[0];
    assert_eq!(desc.plugin_id, "bitwarden");
    assert_eq!(desc.plugin_display_name, "Bitwarden");
    assert_eq!(desc.slug, "bitwarden");
    assert_eq!(desc.icon, "shield");
    assert_eq!(desc.entry, "index.html");
    assert_eq!(desc.open_handles, vec!["vault_refresh"]);
    assert!(desc.secrets_proxy_allowed);
    assert_eq!(desc.dir, app_dir.canonicalize().unwrap());
}

#[test]
fn manifest_apps_rejects_parent_traversal_and_absolute_paths() {
    for bad_dir in [
        "../escape",
        "app/../../escape",
        "/etc/passwd",
        "C:/Windows/System32",
        "app\\sub",
        ".",
        "nul",
    ] {
        let json = minimal_manifest_with_apps(
            &serde_json::json!([{
                "slug": "bad-app",
                "title": "Bad",
                "description": "Invalid dir",
                "icon": "shield",
                "dir": bad_dir
            }])
            .to_string(),
            "",
        );
        let err = PluginManifest::from_json_str(&json).unwrap_err();
        assert!(
            err.contains("dir"),
            "expected dir rejection for '{bad_dir}', got: {err}"
        );
    }

    for bad_entry in ["../secret.html", "/index.html", "sub\\index.html", "."] {
        let json = minimal_manifest_with_apps(
            &serde_json::json!([{
                "slug": "bad-entry",
                "title": "Bad",
                "description": "Invalid entry",
                "icon": "shield",
                "dir": "app",
                "entry": bad_entry
            }])
            .to_string(),
            "",
        );
        let err = PluginManifest::from_json_str(&json).unwrap_err();
        assert!(
            err.contains("entry"),
            "expected entry rejection for '{bad_entry}', got: {err}"
        );
    }
}

#[test]
fn manifest_apps_rejects_duplicate_slugs_and_invalid_metadata() {
    let dup = minimal_manifest_with_apps(
        r#"[
            {"slug": "vault", "title": "Vault", "description": "One", "icon": "shield", "dir": "app"},
            {"slug": "vault", "title": "Vault 2", "description": "Two", "icon": "shield", "dir": "app2"}
        ]"#,
        "",
    );
    assert!(PluginManifest::from_json_str(&dup)
        .unwrap_err()
        .contains("duplicate"));

    let bad_slug = minimal_manifest_with_apps(
        r#"[{"slug": "Bad_Slug", "title": "Vault", "description": "One", "icon": "shield", "dir": "app"}]"#,
        "",
    );
    assert!(PluginManifest::from_json_str(&bad_slug).is_err());

    let missing_entry_file = tempfile::tempdir().unwrap();
    let plugin_root = missing_entry_file.path().join("bw");
    fs::create_dir_all(plugin_root.join("app")).unwrap();
    let manifest_path = plugin_root.join("plugin.json");
    fs::write(
        &manifest_path,
        minimal_manifest_with_apps(
            r#"[{"slug": "bw", "title": "BW", "description": "Vault", "icon": "shield", "dir": "app"}]"#,
            "",
        ),
    )
    .unwrap();
    assert!(PluginManifest::load(&manifest_path).is_err());
}

#[test]
fn non_secret_backend_plugin_never_sets_secrets_proxy_allowed() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin_root = tmp.path().join("plain");
    let app_dir = plugin_root.join("app");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("index.html"), "<h1>Plain</h1>").unwrap();
    let manifest_path = plugin_root.join("plugin.json");
    fs::write(
        &manifest_path,
        minimal_manifest_with_apps(
            r#"[{"slug": "plain-app", "title": "Plain", "description": "Ordinary plugin app", "icon": "box", "dir": "app"}]"#,
            r#""capabilities": { "view": true }, "permissions": { "secrets": true },"#,
        ),
    )
    .unwrap();

    let manifest = PluginManifest::load(&manifest_path).unwrap();
    assert!(!manifest.resolved_apps[0].secrets_proxy_allowed);
}

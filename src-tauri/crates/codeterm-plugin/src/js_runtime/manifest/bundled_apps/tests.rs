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
fn app_metadata_is_validated_and_content_revision_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().join("app");
    fs::create_dir_all(&app).unwrap();
    fs::write(app.join("index.html"), "first").unwrap();
    let manifest = tmp.path().join("plugin.json");
    fs::write(&manifest, minimal_manifest_with_apps(r#"[{"slug":"demo","title":"Demo","description":"Demo app","icon":"box","dir":"app","when":["open demo"],"cli":{"command":"demo"},"skill":"demo","embeds":[{"id":"main","title":"Main","route":"/"}],"audience":"all","revision":2}]"#, "")).unwrap();
    let first = PluginManifest::load(&manifest).unwrap();
    let desc = &first.resolved_apps[0];
    assert_eq!(desc.when, vec!["open demo"]);
    assert_eq!(desc.cli.as_ref().unwrap().command, "demo");
    assert_eq!(desc.skill.as_deref(), Some("demo"));
    assert_eq!(desc.embeds[0].id, "main");
    assert_eq!(
        desc.audience,
        Some(codeterm_types::workspace_app::CoreAppAudience::All)
    );
    assert_eq!(desc.revision, 2);
    fs::write(app.join("index.html"), "second").unwrap();
    let second = PluginManifest::load(&manifest).unwrap();
    assert_ne!(
        desc.content_revision,
        second.resolved_apps[0].content_revision
    );
    let invalid = minimal_manifest_with_apps(
        r#"[{"slug":"demo","title":"Demo","description":"Demo app","icon":"box","dir":"app","embeds":[{"id":"main","title":"Main","route":"../escape"}]}]"#,
        "",
    );
    assert!(PluginManifest::from_json_str(&invalid).is_err());
}

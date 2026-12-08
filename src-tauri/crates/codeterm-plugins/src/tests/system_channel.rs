use super::*;
use std::path::Path;

fn with_data_root<T>(f: impl FnOnce(&Path) -> T) -> T {
    let _guard = crate::test_env_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let previous_data_dir = std::env::var("CODETERM_DATA_DIR").ok();
    let previous_system_url = std::env::var("CODETERM_SYSTEM_PLUGIN_CHANNEL_URL").ok();
    let root = std::env::temp_dir().join(format!(
        "codeterm-plugin-system-test-{}",
        uuid::Uuid::new_v4()
    ));
    std::env::set_var("CODETERM_DATA_DIR", &root);
    let result = f(&root);
    restore_env("CODETERM_DATA_DIR", previous_data_dir);
    restore_env("CODETERM_SYSTEM_PLUGIN_CHANNEL_URL", previous_system_url);
    let _ = std::fs::remove_dir_all(root);
    result
}

fn restore_env(key: &str, value: Option<String>) {
    match value {
        Some(value) => std::env::set_var(key, value),
        None => std::env::remove_var(key),
    }
}

fn write_channel(dir: &Path, name: &str, plugins: &[(&str, &str)]) {
    std::fs::create_dir_all(dir).unwrap();
    let entries = plugins
        .iter()
        .map(|(id, path)| serde_json::json!({"id": id, "version": "1.0.0", "path": path}))
        .collect::<Vec<_>>();
    std::fs::write(
        dir.join("channel.json"),
        serde_json::json!({"schemaVersion": 1, "name": name, "plugins": entries}).to_string(),
    )
    .unwrap();
    for (id, path) in plugins {
        let plugin_dir = dir.join(path);
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("plugin.json"),
            serde_json::json!({
                "id": id,
                "version": "1.0.0",
                "displayName": id,
                "main": "plugin.js"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(plugin_dir.join("plugin.js"), "module.exports = {};").unwrap();
    }
}

fn set_system_channel_source(root: &Path, plugins: &[(&str, &str)]) {
    let source = root.join("system-source");
    write_channel(&source, SYSTEM_CHANNEL_NAME, plugins);
    std::env::set_var(
        "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
        format!("file://{}", source.display()),
    );
}

#[test]
fn official_channel_names_resolve_only_from_their_official_url() {
    with_data_root(|root| {
        let previous_default = std::env::var("CODETERM_PLUGIN_CHANNEL_URL").ok();
        let official = root.join("official-home");
        let foreign = root.join("foreign-home");
        write_channel(&official, DEFAULT_PLUGIN_CHANNEL_NAME, &[("demo", "demo")]);
        write_channel(&foreign, DEFAULT_PLUGIN_CHANNEL_NAME, &[("demo", "demo")]);
        std::env::set_var("CODETERM_PLUGIN_CHANNEL_URL", &official);
        // Virtual system channel only ever materializes from system_channel_url().
        assert!(is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));
        assert!(!is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));
        ensure_default_plugin_channel().unwrap();
        assert!(is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));

        let foreign_url = foreign.display().to_string();
        for name in [
            Some(DEFAULT_PLUGIN_CHANNEL_NAME.to_string()),
            Some(SYSTEM_CHANNEL_NAME.to_string()),
            None,
        ] {
            let error = add_channel(&foreign_url, name).unwrap_err();
            assert!(
                error.contains("reserved for the official channel"),
                "{error}"
            );
        }
        let registry = read_channel_registry().unwrap();
        assert_eq!(
            registry.channels[DEFAULT_PLUGIN_CHANNEL_NAME].url,
            official.display().to_string()
        );
        assert!(is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));

        add_channel(&foreign_url, Some("community".into())).unwrap();
        assert!(!is_registered_official_channel_in_ctx("community"));

        // A pre-existing registry entry pointing an official name at a non-official URL fails closed.
        let mut tampered = read_channel_registry().unwrap();
        tampered
            .channels
            .get_mut(DEFAULT_PLUGIN_CHANNEL_NAME)
            .unwrap()
            .url = foreign_url;
        write_channel_registry(&tampered).unwrap();
        assert!(!is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));
        restore_env("CODETERM_PLUGIN_CHANNEL_URL", previous_default);
    });
}

#[test]
fn default_channel_url_change_preserves_installed_plugin_updates() {
    with_data_root(|root| {
        let previous_default = std::env::var("CODETERM_PLUGIN_CHANNEL_URL").ok();
        let old_source = root.join("old-home");
        let new_source = root.join("new-home");
        write_channel(
            &old_source,
            DEFAULT_PLUGIN_CHANNEL_NAME,
            &[("demo", "demo")],
        );
        write_channel(
            &new_source,
            DEFAULT_PLUGIN_CHANNEL_NAME,
            &[("demo", "demo")],
        );
        let new_manifest = new_source.join("demo/plugin.json");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&new_manifest).unwrap()).unwrap();
        manifest["version"] = "1.1.0".into();
        std::fs::write(&new_manifest, manifest.to_string()).unwrap();
        let channel_manifest = new_source.join("channel.json");
        let mut index: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&channel_manifest).unwrap()).unwrap();
        index["plugins"][0]["version"] = "1.1.0".into();
        std::fs::write(channel_manifest, index.to_string()).unwrap();
        std::env::set_var("CODETERM_PLUGIN_CHANNEL_URL", &old_source);
        ensure_default_plugin_channel().unwrap();
        install_command(
            Some("demo".into()),
            None,
            None,
            Some(DEFAULT_PLUGIN_CHANNEL_NAME.into()),
        )
        .unwrap();
        let installed = read_install_record("demo").unwrap();
        std::env::set_var("CODETERM_PLUGIN_CHANNEL_URL", &new_source);
        let registration = ensure_default_plugin_channel();
        restore_env("CODETERM_PLUGIN_CHANNEL_URL", previous_default);
        registration.unwrap();
        let registry = read_channel_registry().unwrap();
        let channel = registry.channels.get(DEFAULT_PLUGIN_CHANNEL_NAME).unwrap();
        assert_eq!(channel.url, new_source.display().to_string());
        assert_eq!(
            read_install_record("demo").unwrap().version,
            installed.version
        );
        std::fs::remove_dir_all(&old_source).unwrap();
        update_one("demo").unwrap();
        let updated = read_install_record("demo").unwrap();
        assert_eq!(updated.version.as_deref(), Some("1.1.0"));
        assert!(matches!(
            updated.source,
            InstallSource::Channel { channel, .. } if channel == DEFAULT_PLUGIN_CHANNEL_NAME
        ));
        assert_eq!(SYSTEM_CHANNEL_NAME, "codeterm-core");
        assert_eq!(DEFAULT_PLUGIN_CHANNEL_NAME, "codeterm-plugins");
    });
}

fn diff_ids(diff: &serde_json::Value) -> Vec<String> {
    diff["diff"]
        .as_array()
        .expect("diff rows")
        .iter()
        .map(|row| row["id"].as_str().expect("plugin id").to_string())
        .collect()
}

fn audit_has_channel_event(kind: &str, channel: &str, ok: bool) -> bool {
    std::fs::read_to_string(audit_log_path())
        .expect("audit log")
        .lines()
        .any(|line| {
            let event: serde_json::Value = serde_json::from_str(line).expect("audit event");
            event["kind"] == kind && event["channel"] == channel && event["ok"] == ok
        })
}

#[test]
fn system_channel_named_diff_materializes_when_unregistered() {
    with_data_root(|root| {
        set_system_channel_source(root, &[("core-plugin", "provider-core")]);

        let diff = channel_diff(Some(SYSTEM_CHANNEL_NAME)).expect("named core diff");

        assert_eq!(diff_ids(&diff), vec!["core-plugin".to_string()]);
        let mut registry = read_channel_registry().unwrap();
        let record = registry
            .channels
            .remove(SYSTEM_CHANNEL_NAME)
            .expect("core registry entry");
        assert!(Path::new(&record.path).is_dir());
        assert_eq!(record.kind, ChannelKind::Local);
    });
}

#[test]
fn system_channel_aggregate_diff_includes_core() {
    with_data_root(|root| {
        set_system_channel_source(root, &[("core-plugin", "provider-core")]);
        assert!(read_channel_registry().unwrap().channels.is_empty());

        let diff = channel_diff(None).expect("aggregate diff");

        assert_eq!(diff_ids(&diff), vec!["core-plugin".to_string()]);
        assert!(read_channel_registry()
            .unwrap()
            .channels
            .contains_key(SYSTEM_CHANNEL_NAME));
    });
}

#[test]
fn system_channel_aggregate_diff_skips_failed_materialization() {
    with_data_root(|root| {
        let missing_source = root.join("missing-system-source");
        std::env::set_var(
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", missing_source.display()),
        );
        let healthy_source = root.join("healthy-source");
        write_channel(
            &healthy_source,
            "healthy",
            &[("healthy-plugin", "provider-good")],
        );
        add_channel(
            &format!("file://{}", healthy_source.display()),
            Some("healthy".to_string()),
        )
        .expect("healthy channel registration");

        let diff = channel_diff(None).expect("aggregate diff keeps healthy channel");

        assert_eq!(diff_ids(&diff), vec!["healthy-plugin".to_string()]);
        assert!(audit_has_channel_event(
            "diff-skipped",
            SYSTEM_CHANNEL_NAME,
            false
        ));
    });
}

#[test]
fn system_channel_named_diff_returns_materialization_error() {
    with_data_root(|root| {
        let missing_source = root.join("missing-system-source");
        std::env::set_var(
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", missing_source.display()),
        );

        let error = channel_diff(Some(SYSTEM_CHANNEL_NAME)).expect_err("missing fixture fails");

        assert!(!error.contains("not registered"), "{error}");
        assert!(
            error.contains(&missing_source.display().to_string()),
            "{error}"
        );
    });
}

#[test]
fn system_channel_named_refresh_materializes() {
    with_data_root(|root| {
        set_system_channel_source(root, &[("core-plugin", "provider-core")]);

        refresh_channel(Some(SYSTEM_CHANNEL_NAME)).expect("named core refresh");

        let mut registry = read_channel_registry().unwrap();
        let record = registry
            .channels
            .remove(SYSTEM_CHANNEL_NAME)
            .expect("core registry entry");
        let manifest = read_channel_manifest(Path::new(&record.path)).expect("refreshed cache");
        assert_eq!(manifest.name, SYSTEM_CHANNEL_NAME);
        assert_eq!(manifest.plugins[0].id, "core-plugin");
    });
}

#[test]
fn system_channel_aggregate_refresh_materializes_core() {
    with_data_root(|root| {
        set_system_channel_source(root, &[("core-plugin", "provider-core")]);

        refresh_channel(None).expect("aggregate refresh");

        let mut registry = read_channel_registry().unwrap();
        let record = registry
            .channels
            .remove(SYSTEM_CHANNEL_NAME)
            .expect("core registry entry");
        assert!(Path::new(&record.path).is_dir());
    });
}

#[test]
fn system_channel_named_refresh_returns_materialization_error() {
    with_data_root(|root| {
        let missing_source = root.join("missing-system-source");
        std::env::set_var(
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", missing_source.display()),
        );

        let error = refresh_channel(Some(SYSTEM_CHANNEL_NAME)).expect_err("missing fixture fails");

        assert!(!error.contains("not registered"), "{error}");
        assert!(
            error.contains(&missing_source.display().to_string()),
            "{error}"
        );
    });
}

#[test]
fn system_channel_aggregate_refresh_reports_failure_and_refreshes_healthy_channels() {
    with_data_root(|root| {
        let missing_source = root.join("missing-system-source");
        std::env::set_var(
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", missing_source.display()),
        );
        let healthy_source = root.join("healthy-source");
        write_channel(
            &healthy_source,
            "healthy",
            &[("healthy-plugin", "provider-good")],
        );
        add_channel(
            &format!("file://{}", healthy_source.display()),
            Some("healthy".to_string()),
        )
        .expect("healthy channel registration");
        write_channel(
            &healthy_source,
            "healthy",
            &[("refreshed-plugin", "provider-new")],
        );

        let error = refresh_channel(None).expect_err("aggregate refresh reports core failure");
        assert!(error.contains(SYSTEM_CHANNEL_NAME));

        let registry = read_channel_registry().unwrap();
        let healthy = registry.channels.get("healthy").expect("healthy channel");
        let manifest = read_channel_manifest(Path::new(&healthy.path)).expect("refreshed cache");
        assert_eq!(manifest.plugins[0].id, "refreshed-plugin");
        assert!(audit_has_channel_event(
            "refresh-failed",
            SYSTEM_CHANNEL_NAME,
            false
        ));
    });
}

#[test]
fn system_channel_list_stays_virtual_without_network() {
    with_data_root(|root| {
        let missing_source = root.join("missing-system-source");
        std::env::set_var(
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", missing_source.display()),
        );

        let listed = list_channels().expect("list stays available");

        let core = listed["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|channel| channel["name"] == SYSTEM_CHANNEL_NAME)
            .expect("virtual core row");
        assert_eq!(core["path"], "");
        assert_eq!(core["system"], true);
        assert_eq!(core["removable"], false);
        assert!(read_channel_registry().unwrap().channels.is_empty());
        assert!(!channels_root().exists());
    });
}

#[test]
fn git_diff_uses_validated_cache_without_a_second_fetch() {
    with_data_root(|root| {
        let cache = root.join("cache");
        write_channel(&cache, "cached", &[("demo", "demo")]);
        let channel = ChannelRecord {
            name: "cached".into(),
            path: cache.to_string_lossy().into_owned(),
            url: format!("file://{}", root.join("unreachable-origin").display()),
            kind: ChannelKind::Git,
        };
        let rows = diff_channel_rows(&channel).expect("completed cache stays available offline");
        assert_eq!(rows[0].remote_version.as_deref(), Some("1.0.0"));
        assert_eq!(rows[0].id, "demo");
    });
}

#[test]
fn relocated_registry_refreshes_inside_the_active_root() {
    with_data_root(|root| {
        let source = root.join("source");
        write_channel(&source, "moved", &[("demo", "demo")]);
        let legacy_root = root.join("legacy-root");
        let active_root = root.join("active-root");
        std::env::set_var("CODETERM_DATA_DIR", &legacy_root);
        add_channel(
            &format!("file://{}", source.display()),
            Some("moved".into()),
        )
        .expect("register under the legacy root");
        std::fs::rename(&legacy_root, &active_root).expect("relocate the data root");
        std::env::set_var("CODETERM_DATA_DIR", &active_root);

        refresh_channel(Some("moved")).expect("refresh after relocation");

        assert!(!legacy_root.exists());
        assert!(active_root.join("channels/moved/channel.json").is_file());
    });
}

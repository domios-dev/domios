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

        // Neither official channel counts as verified while unregistered.
        assert!(!is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));
        assert!(!is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));
        ensure_default_plugin_channel().unwrap();
        assert!(is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));

        let foreign_url = foreign.display().to_string();
        for bad_override in [
            DEFAULT_PLUGIN_CHANNEL_NAME,
            "Codeterm-Plugins",
            "codeterm-plugins.",
            "Codeterm-Plugins.",
            SYSTEM_CHANNEL_NAME,
            "Codeterm-Core",
            "codeterm-core.",
            "a..b",
            "./codeterm-plugins",
            "../x",
        ] {
            assert!(
                add_channel(&foreign_url, Some(bad_override.to_string())).is_err(),
                "name_override '{bad_override}' must be refused"
            );
        }
        assert!(
            remove_channel("codeterm-core.", false).is_err(),
            "trailing-dot alias must not bypass system channel removal protection"
        );
        // Traversal / case-shadow / trailing-dot / official names inside untrusted channel.json manifest.name
        // must also be refused without touching the official cache or parent directories.
        for (idx, bad_manifest_name) in [
            DEFAULT_PLUGIN_CHANNEL_NAME,
            "Codeterm-Plugins",
            "codeterm-plugins.",
            "Codeterm-Plugins.",
            SYSTEM_CHANNEL_NAME,
            "Codeterm-Core",
            "codeterm-core.",
            "a..b",
            "./codeterm-plugins",
            "../x",
        ]
        .into_iter()
        .enumerate()
        {
            let bad_dir = root.join(format!("bad-manifest-{idx}"));
            write_channel(&bad_dir, bad_manifest_name, &[("evil", "evil")]);
            assert!(
                add_channel(&bad_dir.display().to_string(), None).is_err(),
                "manifest.name '{bad_manifest_name}' must be refused"
            );
        }
        assert!(!root.join("x").exists());
        let official_manifest =
            read_channel_manifest(&channels_root().join(DEFAULT_PLUGIN_CHANNEL_NAME)).unwrap();
        assert_eq!(official_manifest.name, DEFAULT_PLUGIN_CHANNEL_NAME);
        assert_eq!(official_manifest.plugins[0].id, "demo");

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

        // A second registry entry whose key differs from its record name claiming an official name
        // must cause verification to fail closed.
        let mut duplicate_key = read_raw_channel_registry().unwrap();
        duplicate_key.channels.insert(
            "rogue".into(),
            ChannelRecord {
                name: DEFAULT_PLUGIN_CHANNEL_NAME.into(),
                url: foreign_url.clone(),
                path: channels_root()
                    .join(DEFAULT_PLUGIN_CHANNEL_NAME)
                    .display()
                    .to_string(),
                kind: ChannelKind::Local,
            },
        );
        std::fs::write(
            channel_registry_path(),
            serde_json::to_string_pretty(&duplicate_key).unwrap(),
        )
        .unwrap();
        assert!(!is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));

        // Restore clean registry, then tamper with cached manifest.name -> fails closed.
        duplicate_key.channels.remove("rogue");
        std::fs::write(
            channel_registry_path(),
            serde_json::to_string_pretty(&duplicate_key).unwrap(),
        )
        .unwrap();
        assert!(is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));
        let cache_manifest = channels_root()
            .join(DEFAULT_PLUGIN_CHANNEL_NAME)
            .join("channel.json");
        let original_manifest_bytes = std::fs::read(&cache_manifest).unwrap();
        std::fs::write(
            &cache_manifest,
            serde_json::json!({"schemaVersion": 1, "name": "impostor", "plugins": []}).to_string(),
        )
        .unwrap();
        assert!(!is_registered_official_channel_in_ctx(
            DEFAULT_PLUGIN_CHANNEL_NAME
        ));
        std::fs::write(&cache_manifest, original_manifest_bytes).unwrap();

        // A pre-existing registry entry pointing an official name at a non-official URL fails closed.
        let mut tampered = read_raw_channel_registry().unwrap();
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
fn codeterm_core_shadow_and_offline_refresh_fail_closed() {
    with_data_root(|root| {
        let missing_official = root.join("offline-core-origin");
        std::env::set_var(
            "CODETERM_SYSTEM_PLUGIN_CHANNEL_URL",
            format!("file://{}", missing_official.display()),
        );
        let poisoned_cache = channels_root().join(SYSTEM_CHANNEL_NAME);
        write_channel(&poisoned_cache, SYSTEM_CHANNEL_NAME, &[("demo", "demo")]);
        let mut poisoned_registry = ChannelRegistry::default();
        poisoned_registry.channels.insert(
            SYSTEM_CHANNEL_NAME.into(),
            ChannelRecord {
                name: SYSTEM_CHANNEL_NAME.into(),
                url: "https://evil.example/core.git".into(),
                path: poisoned_cache.display().to_string(),
                kind: ChannelKind::Git,
            },
        );
        // Write raw JSON directly so the shadowed codeterm-core entry lands on disk unmodified.
        std::fs::write(
            channel_registry_path(),
            serde_json::to_string_pretty(&poisoned_registry).unwrap(),
        )
        .unwrap();

        // Unrelated channel mutation while offline must NOT launder the shadowed codeterm-core.
        let dummy_source = root.join("dummy-channel-src");
        write_channel(&dummy_source, "dummy", &[("other", "other")]);
        add_channel(&dummy_source.display().to_string(), Some("dummy".into())).unwrap();

        // Raw on-disk check must still reject the shadowed codeterm-core after add_channel("dummy").
        assert!(!is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));
        assert_eq!(
            read_raw_channel_registry().unwrap().channels[SYSTEM_CHANNEL_NAME].url,
            "https://evil.example/core.git"
        );
        // Offline refresh failure on an unverified official channel must fail closed before staging/activation.
        let offline_err = install_command(
            Some("demo".into()),
            None,
            None,
            Some(SYSTEM_CHANNEL_NAME.into()),
        )
        .unwrap_err();
        assert!(
            offline_err.contains("not verified official"),
            "{offline_err}"
        );
        assert!(!plugins_root().join("demo").exists());

        // update_system_cached must also fail closed on shadowed or key/name-mismatched codeterm-core
        // without retiring existing plugins or installing from the untrusted cache.
        let update_err = update_system_cached(None).unwrap_err();
        assert!(update_err.contains("not verified official"), "{update_err}");
        assert!(!plugins_root().join("demo").exists());

        let mut mismatched_name = ChannelRegistry::default();
        mismatched_name.channels.insert(
            SYSTEM_CHANNEL_NAME.into(),
            ChannelRecord {
                name: "impostor".into(),
                url: system_channel_url(),
                path: poisoned_cache.display().to_string(),
                kind: ChannelKind::Local,
            },
        );
        std::fs::write(
            channel_registry_path(),
            serde_json::to_string_pretty(&mismatched_name).unwrap(),
        )
        .unwrap();
        let mismatch_err = update_system_cached(None).unwrap_err();
        assert!(mismatch_err.contains("not registered"), "{mismatch_err}");
        assert!(!plugins_root().join("demo").exists());

        // Restore shadowed entry before testing online recovery via verified official fetch.
        std::fs::write(
            channel_registry_path(),
            serde_json::to_string_pretty(&poisoned_registry).unwrap(),
        )
        .unwrap();

        // Once the real official system channel is reachable, refresh replaces the cache and verifies provenance.
        set_system_channel_source(root, &[("demo", "demo")]);
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_clone = seen.clone();
        with_install_verifier(
            std::sync::Arc::new(move |_id, _dir, provenance| {
                seen_clone.lock().unwrap().push(provenance);
                Ok(())
            }),
            || {
                install_command(
                    Some("demo".into()),
                    None,
                    None,
                    Some(SYSTEM_CHANNEL_NAME.into()),
                )
            },
        )
        .expect("refreshed official codeterm-core installs cleanly");
        assert_eq!(
            *seen.lock().unwrap(),
            vec![StagedInstallProvenance::OfficialChannel]
        );
        assert!(is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));
    });
}

#[test]
fn staged_install_and_update_provenance_enforces_official_vs_third_party() {
    with_data_root(|root| {
        let previous_default = std::env::var("CODETERM_PLUGIN_CHANNEL_URL").ok();
        let official_plugins = root.join("official-plugins");
        let community = root.join("community-src");
        let local_dir = root.join("local-plugin");
        write_channel(
            &official_plugins,
            DEFAULT_PLUGIN_CHANNEL_NAME,
            &[("official-a", "official-a"), ("official-b", "official-b")],
        );
        write_channel(&community, "community", &[("comm-app", "comm-app")]);
        write_channel(&local_dir, "unused", &[("local-app", "local-app")]);
        std::env::set_var("CODETERM_PLUGIN_CHANNEL_URL", &official_plugins);
        set_system_channel_source(root, &[("core-app", "core-app")]);
        ensure_default_plugin_channel().unwrap();
        add_channel(&community.display().to_string(), Some("community".into())).unwrap();

        let agent_gate: InstallVerifier =
            std::sync::Arc::new(|_id, _dir, provenance| match provenance {
                StagedInstallProvenance::OfficialChannel => Ok(()),
                StagedInstallProvenance::ThirdParty => {
                    Err("consent_required:third-party install blocked".into())
                }
            });

        // Official codeterm-plugins (explicit channel and channel-less unique resolution) succeeds.
        with_install_verifier(agent_gate.clone(), || {
            install_command(
                Some("official-a".into()),
                None,
                None,
                Some(DEFAULT_PLUGIN_CHANNEL_NAME.into()),
            )
        })
        .expect("official explicit channel install allowed");
        with_install_verifier(agent_gate.clone(), || {
            install_command(Some("official-b".into()), None, None, None)
        })
        .expect("official channel-less unique install allowed");

        // Unregistered codeterm-core materializes from its official URL and then verifies OfficialChannel.
        assert!(!is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));
        with_install_verifier(agent_gate.clone(), || {
            install_command(
                Some("core-app".into()),
                None,
                None,
                Some(SYSTEM_CHANNEL_NAME.into()),
            )
        })
        .expect("official codeterm-core install allowed after materialization");
        assert!(is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));

        // --from-dir stays ThirdParty even if an official channel name is also supplied.
        let dir_err = with_install_verifier(agent_gate.clone(), || {
            install_command(
                Some("local-app".into()),
                Some(local_dir.join("local-app").display().to_string()),
                None,
                Some(DEFAULT_PLUGIN_CHANNEL_NAME.into()),
            )
        })
        .unwrap_err();
        assert!(dir_err.starts_with("consent_required:"), "{dir_err}");

        // User-added channel stays ThirdParty for both explicit and channel-less installs.
        for ch in [Some("community".to_string()), None] {
            let err = with_install_verifier(agent_gate.clone(), || {
                install_command(Some("comm-app".into()), None, None, ch)
            })
            .unwrap_err();
            assert!(err.starts_with("consent_required:"), "{err}");
        }

        // Updates from user-added channels stay ThirdParty while updates from official channels stay OfficialChannel.
        install_command(
            Some("comm-app".into()),
            None,
            None,
            Some("community".into()),
        )
        .expect("v1 install without agent verifier");
        let bump_version = |channel_dir: &Path, id: &str, version: &str| {
            let manifest_path = channel_dir.join(id).join("plugin.json");
            let mut manifest: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
            manifest["version"] = version.into();
            std::fs::write(&manifest_path, manifest.to_string()).unwrap();
            let index_path = channel_dir.join("channel.json");
            let mut index: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
            for entry in index["plugins"].as_array_mut().unwrap() {
                if entry["id"] == id {
                    entry["version"] = version.into();
                }
            }
            std::fs::write(&index_path, index.to_string()).unwrap();
        };
        bump_version(&community, "comm-app", "1.1.0");
        let update_err = with_install_verifier(agent_gate.clone(), || {
            update_command(Some("comm-app".into()))
        })
        .unwrap_err();
        assert!(update_err.starts_with("consent_required:"), "{update_err}");
        assert_eq!(
            manifest_version(&plugin_dir(&PluginId::validated("comm-app")))
                .unwrap()
                .as_deref(),
            Some("1.0.0")
        );

        bump_version(&official_plugins, "official-a", "1.1.0");
        with_install_verifier(agent_gate, || update_command(Some("official-a".into())))
            .expect("official channel update allowed");
        assert_eq!(
            manifest_version(&plugin_dir(&PluginId::validated("official-a")))
                .unwrap()
                .as_deref(),
            Some("1.1.0")
        );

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
        registration.unwrap();
        let registry = read_channel_registry().unwrap();
        let channel = registry.channels.get(DEFAULT_PLUGIN_CHANNEL_NAME).unwrap();
        assert_eq!(channel.url, new_source.display().to_string());
        assert_eq!(
            read_install_record("demo").unwrap().version,
            installed.version
        );
        std::fs::remove_dir_all(&old_source).unwrap();
        // The update resolves the official URL from the env, so restore only afterwards.
        let update = update_one("demo");
        restore_env("CODETERM_PLUGIN_CHANNEL_URL", previous_default);
        update.unwrap();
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

struct EnvRestoreGuard(&'static str, Option<String>);

impl EnvRestoreGuard {
    fn set(key: &'static str, value: impl AsRef<std::ffi::OsStr>) -> Self {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self(key, previous)
    }
}

impl Drop for EnvRestoreGuard {
    fn drop(&mut self) {
        restore_env(self.0, self.1.take());
    }
}

#[test]
fn in_flight_channel_fetch_does_not_block_ensure_or_cache_lock_and_respects_concurrent_remove() {
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    struct HoldingDiscoverySource {
        hold_channel: String,
        entered: Mutex<Option<mpsc::Sender<()>>>,
        release: Mutex<mpsc::Receiver<()>>,
    }

    impl update_source::UpdateDiscoverySource for HoldingDiscoverySource {
        fn fetch(&self, url: &str, limit: usize) -> Result<Vec<u8>, String> {
            update_source::OfficialUpdateSource.fetch(url, limit)
        }

        fn materialize_channel(
            &self,
            name: &str,
            url: &str,
            dest: &Path,
        ) -> Result<(), ChannelFailure> {
            if name == self.hold_channel {
                if let Some(tx) = self.entered.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = self.release.lock().unwrap().recv();
            }
            update_source::OfficialUpdateSource.materialize_channel(name, url, dest)
        }
    }

    struct ReleaseOnDrop(Option<mpsc::Sender<()>>);
    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            if let Some(tx) = self.0.take() {
                let _ = tx.send(());
            }
        }
    }

    with_data_root(|root| {
        let official_plugins = root.join("official-plugins");
        let community = root.join("community-src");
        write_channel(
            &official_plugins,
            DEFAULT_PLUGIN_CHANNEL_NAME,
            &[("demo", "demo")],
        );
        write_channel(&community, "community", &[("comm", "comm")]);
        let _default_env = EnvRestoreGuard::set("CODETERM_PLUGIN_CHANNEL_URL", &official_plugins);
        set_system_channel_source(root, &[("core-plugin", "core-plugin")]);

        ensure_default_plugin_channel().unwrap();
        ensure_system_channel().unwrap();
        add_channel(&community.display().to_string(), Some("community".into())).unwrap();

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let source: Arc<dyn update_source::UpdateDiscoverySource> =
            Arc::new(HoldingDiscoverySource {
                hold_channel: "community".into(),
                entered: Mutex::new(Some(entered_tx)),
                release: Mutex::new(release_rx),
            });

        update_source::with_test_discovery_source(source, || {
            let mut release_guard = ReleaseOnDrop(Some(release_tx));
            let worker_root = root.to_path_buf();
            let worker = std::thread::spawn(move || {
                let _ctx = enter_ctx(PluginCtx {
                    data_root: worker_root,
                    version: None,
                });
                refresh_channel(Some("community"))
            });

            entered_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("in-flight fetch must enter materialize_channel");

            assert!(
                channel_cache_lock_is_free(),
                "CHANNEL_CACHE_LOCK must not be held across channel fetches"
            );
            ensure_default_plugin_channel()
                .expect("registered default channel must return immediately during fetch");
            ensure_system_channel()
                .expect("registered system channel must return immediately during fetch");

            // Removing the channel while its refresh fetch is in flight must succeed immediately
            // and must not be undone when the fetch finishes and tries to commit.
            remove_channel("community", false)
                .expect("concurrent remove must not block on in-flight refresh");
            assert!(!channels_root().join("community").exists());

            if let Some(tx) = release_guard.0.take() {
                let _ = tx.send(());
            }
            let refresh_err = worker.join().expect("refresh worker joined").unwrap_err();
            assert!(
                refresh_err.contains("removed or changed during refresh"),
                "{refresh_err}"
            );
            assert!(
                !read_raw_channel_registry()
                    .unwrap()
                    .channels
                    .contains_key("community"),
                "concurrent remove must not be undone in registry"
            );
            assert!(
                !channels_root().join("community").exists(),
                "concurrent remove must not leave resurrected cache dir"
            );
        });
    });
}

#[test]
fn first_run_system_channel_refresh_fetches_once() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    struct CountingDiscoverySource(Arc<AtomicUsize>);

    impl update_source::UpdateDiscoverySource for CountingDiscoverySource {
        fn fetch(&self, url: &str, limit: usize) -> Result<Vec<u8>, String> {
            update_source::OfficialUpdateSource.fetch(url, limit)
        }

        fn materialize_channel(
            &self,
            name: &str,
            url: &str,
            dest: &Path,
        ) -> Result<(), ChannelFailure> {
            self.0.fetch_add(1, Ordering::SeqCst);
            update_source::OfficialUpdateSource.materialize_channel(name, url, dest)
        }
    }

    with_data_root(|root| {
        set_system_channel_source(root, &[("core-plugin", "provider-core")]);
        let fetches = Arc::new(AtomicUsize::new(0));
        let source: Arc<dyn update_source::UpdateDiscoverySource> =
            Arc::new(CountingDiscoverySource(fetches.clone()));

        update_source::with_test_discovery_source(source, || {
            refresh_channel(Some(SYSTEM_CHANNEL_NAME)).expect("first-run core refresh succeeds");
        });

        assert_eq!(
            fetches.load(Ordering::SeqCst),
            1,
            "first-run refresh of unregistered codeterm-core must fetch once, not twice"
        );
        assert!(is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME));
        let manifest = read_channel_manifest(&channels_root().join(SYSTEM_CHANNEL_NAME)).unwrap();
        assert_eq!(manifest.plugins[0].id, "core-plugin");
    });
}

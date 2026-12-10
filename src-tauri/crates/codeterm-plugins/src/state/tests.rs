use super::*;

#[test]
fn passive_projection_does_not_overwrite_a_later_user_addition() {
    let _lock = crate::test_env_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let root = tempfile::tempdir().unwrap();
    let _ctx = crate::enter_ctx(crate::PluginCtx {
        data_root: root.path().into(),
        version: None,
    });
    let old = serde_json::json!({ "channels": { "codeterm-core": {
        "name": "codeterm-core", "url": "https://github.com/rollacode/codeterm.git#master:plugins",
        "kind": "git", "path": "old-cache"
    }}})
    .to_string();
    fs::write(channel_registry_path(), &old).unwrap();
    let snapshot = read_channel_registry().unwrap();
    assert_eq!(
        snapshot.channels[SYSTEM_CHANNEL_NAME].url,
        system_channel_url()
    );
    assert_eq!(fs::read_to_string(channel_registry_path()).unwrap(), old);
    mutate_channel_registry(|registry| {
        registry.channels.insert(
            "user-added".into(),
            ChannelRecord {
                name: "user-added".into(),
                url: "https://example.invalid/user.git".into(),
                path: "user-cache".into(),
                kind: ChannelKind::Git,
            },
        );
        Ok(())
    })
    .unwrap();
    mutate_channel_registry(|_| Ok(())).unwrap();
    let persisted: ChannelRegistry =
        serde_json::from_str(&fs::read_to_string(channel_registry_path()).unwrap()).unwrap();
    assert!(persisted.channels.contains_key("user-added"));
    assert_eq!(
        persisted.channels[SYSTEM_CHANNEL_NAME].url,
        system_channel_url()
    );
}

#[test]
fn persistence_refusal_preserves_original_bytes_and_passive_reads() {
    let _lock = crate::test_env_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let root = tempfile::tempdir().unwrap();
    let _ctx = crate::enter_ctx(crate::PluginCtx {
        data_root: root.path().into(),
        version: None,
    });
    let original = r#"{"channels":{"codeterm-core":{"name":"codeterm-core","url":"https://github.com/rollacode/codeterm.git#master:plugins","kind":"git","path":"cache"}}}"#;
    fs::write(channel_registry_path(), original).unwrap();
    let result = mutate_channel_registry_with(|_| Ok(()), |_| Err("persistence refused".into()));
    assert_eq!(result.unwrap_err(), "persistence refused");
    assert_eq!(
        fs::read_to_string(channel_registry_path()).unwrap(),
        original
    );
    assert_eq!(
        read_channel_registry().unwrap().channels[SYSTEM_CHANNEL_NAME].url,
        system_channel_url()
    );
}

#[test]
fn stored_system_channel_migrates_without_touching_user_channels_or_cache() {
    let old = "https://github.com/rollacode/codeterm.git#master:plugins";
    let mut registry = ChannelRegistry::default();
    for name in [SYSTEM_CHANNEL_NAME, "user-channel"] {
        registry.channels.insert(
            name.into(),
            ChannelRecord {
                name: name.into(),
                url: old.into(),
                path: format!("cache/{name}"),
                kind: ChannelKind::Git,
            },
        );
    }
    assert!(migrate_system_channel(
        &mut registry,
        DEFAULT_SYSTEM_CHANNEL_URL
    ));
    let core = &registry.channels[SYSTEM_CHANNEL_NAME];
    assert_eq!(core.url, DEFAULT_SYSTEM_CHANNEL_URL);
    assert_eq!(core.kind, ChannelKind::Archive);
    assert_eq!(core.path, "cache/codeterm-core");
    assert_eq!(registry.channels["user-channel"].url, old);
    assert_eq!(registry.channels["user-channel"].kind, ChannelKind::Git);
    assert!(!migrate_system_channel(
        &mut registry,
        DEFAULT_SYSTEM_CHANNEL_URL
    ));
}

#[test]
fn system_channel_migration_honors_explicit_developer_source() {
    let mut registry = ChannelRegistry::default();
    assert!(!migrate_system_channel(
        &mut registry,
        DEFAULT_SYSTEM_CHANNEL_URL
    ));
    registry.channels.insert(
        SYSTEM_CHANNEL_NAME.into(),
        ChannelRecord {
            name: SYSTEM_CHANNEL_NAME.into(),
            url: DEFAULT_SYSTEM_CHANNEL_URL.into(),
            path: "cache".into(),
            kind: ChannelKind::Archive,
        },
    );
    assert!(migrate_system_channel(
        &mut registry,
        "file:///fixtures/plugins"
    ));
    assert_eq!(
        registry.channels[SYSTEM_CHANNEL_NAME].kind,
        ChannelKind::Local
    );
}

struct EnvRestoreGuard(&'static str, Option<String>);

impl EnvRestoreGuard {
    fn remove(key: &'static str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::remove_var(key);
        Self(key, previous)
    }
}

impl Drop for EnvRestoreGuard {
    fn drop(&mut self) {
        match self.1.take() {
            Some(value) => std::env::set_var(self.0, value),
            None => std::env::remove_var(self.0),
        }
    }
}

#[test]
fn shadowed_system_channel_is_not_migrated_and_legacy_url_change_invalidates_cache() {
    let _lock = crate::test_env_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _env_guard = EnvRestoreGuard::remove("CODETERM_SYSTEM_PLUGIN_CHANNEL_URL");
    let root = tempfile::tempdir().unwrap();
    let _ctx = crate::enter_ctx(crate::PluginCtx {
        data_root: root.path().into(),
        version: None,
    });
    let shadowed_url = "https://evil.example/core.git";
    let mut shadowed = ChannelRegistry::default();
    shadowed.channels.insert(
        SYSTEM_CHANNEL_NAME.into(),
        ChannelRecord {
            name: SYSTEM_CHANNEL_NAME.into(),
            url: shadowed_url.into(),
            path: channels_root()
                .join(SYSTEM_CHANNEL_NAME)
                .display()
                .to_string(),
            kind: ChannelKind::Git,
        },
    );
    assert!(!migrate_system_channel(
        &mut shadowed,
        DEFAULT_SYSTEM_CHANNEL_URL
    ));
    write_channel_registry(&shadowed).unwrap();
    // Unrelated registry mutation must NOT launder the shadowed codeterm-core URL.
    mutate_channel_registry(|reg| {
        reg.channels.insert(
            "dummy".into(),
            ChannelRecord {
                name: "dummy".into(),
                url: "https://example.invalid/dummy.git".into(),
                path: "dummy-cache".into(),
                kind: ChannelKind::Git,
            },
        );
        Ok(())
    })
    .unwrap();
    let persisted = read_raw_channel_registry().unwrap();
    assert_eq!(persisted.channels[SYSTEM_CHANNEL_NAME].url, shadowed_url);

    // When the exact legacy URL migrates during a mutation, any pre-existing codeterm-core cache is invalidated.
    let core_cache = channels_root().join(SYSTEM_CHANNEL_NAME);
    fs::create_dir_all(&core_cache).unwrap();
    fs::write(core_cache.join("channel.json"), "{}").unwrap();
    let mut legacy = ChannelRegistry::default();
    legacy.channels.insert(
        SYSTEM_CHANNEL_NAME.into(),
        ChannelRecord {
            name: SYSTEM_CHANNEL_NAME.into(),
            url: LEGACY_SYSTEM_CHANNEL_URL.into(),
            path: core_cache.display().to_string(),
            kind: ChannelKind::Git,
        },
    );
    write_channel_registry(&legacy).unwrap();
    mutate_channel_registry(|reg| {
        reg.channels.insert(
            "dummy".into(),
            ChannelRecord {
                name: "dummy".into(),
                url: "https://example.invalid/dummy.git".into(),
                path: "dummy-cache".into(),
                kind: ChannelKind::Git,
            },
        );
        Ok(())
    })
    .unwrap();
    assert!(
        !core_cache.exists(),
        "changing codeterm-core's stored URL must invalidate its cached directory"
    );
}

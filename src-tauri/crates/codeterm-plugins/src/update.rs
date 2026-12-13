use super::*;

pub(super) fn update_command(id: Option<String>) -> Result<serde_json::Value, String> {
    if let Some(id) = id {
        update_one(&id)?;
        return Ok(serde_json::json!({"ok": true, "message": format!("Updated plugin '{}'", id)}));
    }
    let mut updated = Vec::new();
    for id in installed_ids()? {
        if update_one(&id).is_ok() {
            updated.push(id);
        }
    }
    Ok(serde_json::json!({
        "ok": true,
        "message": format!("Updated {} plugin(s)", updated.len()),
        "updated": updated,
    }))
}

pub(super) fn update_one(id: &str) -> Result<(), String> {
    let parsed_id = PluginId::parse(id.to_string())?;
    if !plugin_dir(&parsed_id).exists() {
        return Err(format!("plugin '{id}' is not installed"));
    }
    let before = manifest_version(&plugin_dir(&parsed_id)).ok().flatten();
    let record = read_install_record(id).ok();
    let provenance = effective_install_source(id, record.as_ref().map(|record| &record.source))
        .ok_or_else(|| format!("plugin '{id}' is not updatable: unknown_source"))?;
    let channel = match &provenance {
        InstallSource::Channel { channel, .. } => channel,
        InstallSource::SystemChannel { channel, .. } => {
            ensure_system_channel()?;
            channel
        }
        InstallSource::Dir { .. } => {
            let decision = update_availability(before.as_deref(), UpdateSource::Local, None);
            return Err(format!(
                "plugin '{id}' is not updatable: {}; reinstall with plugin install --from-dir",
                decision.reason
            ));
        }
    };
    refresh_channel(Some(channel))?;
    let running = crate::system_fallback::running_version(&plugin_dir(&parsed_id));
    let status = installed_update_status(id, running.as_deref(), Some(&provenance));
    if status.reason != "newer_version" {
        return Err(format!("plugin '{id}' is not updatable: {}", status.reason));
    }
    let registry = read_channel_registry()?;
    let ch = registry
        .channels
        .get(channel)
        .filter(|entry| entry.name == *channel)
        .ok_or_else(|| format!("channel '{channel}' not registered"))?;
    let manifest = read_channel_manifest(Path::new(&ch.path))?;
    let verified_official =
        is_registered_official_channel_in_ctx(channel) && manifest.name == *channel;
    let staged_provenance = if verified_official {
        StagedInstallProvenance::OfficialChannel
    } else {
        StagedInstallProvenance::ThirdParty
    };
    let plugin = manifest
        .plugins
        .iter()
        .find(|plugin| plugin.id == id)
        .ok_or_else(|| format!("plugin '{id}' not in channel '{channel}'"))?;
    let path = plugin_path(plugin)?;
    let source = Path::new(&ch.path).join(&path);
    let after = manifest_version(&source).ok().flatten();
    let next_source = match &provenance {
        InstallSource::SystemChannel { .. }
            if channel == SYSTEM_CHANNEL_NAME && verified_official =>
        {
            InstallSource::SystemChannel {
                channel: channel.clone(),
                path,
            }
        }
        _ => InstallSource::Channel {
            channel: channel.clone(),
            path,
        },
    };
    let next_record = InstallRecord {
        installed_at: now_rfc3339(),
        version: after.clone(),
        last_change: Some(last_change_for_update(
            before.clone(),
            after.clone(),
            Some(channel.clone()),
        )),
        source: next_source,
        id: id.to_string(),
    };
    let result =
        install_from_dir_with_provenance(&source, id, Some(&next_record), staged_provenance);
    audit_plugin_result("update", Some(id), Some(channel), before, after, &result);
    result
}

pub(super) fn update_system_command(id: Option<String>) -> Result<serde_json::Value, String> {
    ensure_system_channel()?;
    refresh_channel(Some(SYSTEM_CHANNEL_NAME))?;
    update_system_cached(id)
}

pub(super) fn update_system_cached(id: Option<String>) -> Result<serde_json::Value, String> {
    let reg = read_raw_channel_registry()?;
    if !reg
        .channels
        .get(SYSTEM_CHANNEL_NAME)
        .is_some_and(|entry| entry.name == SYSTEM_CHANNEL_NAME)
    {
        return Err(format!("channel '{SYSTEM_CHANNEL_NAME}' not registered"));
    }
    if !is_registered_official_channel_in_ctx(SYSTEM_CHANNEL_NAME) {
        return Err(format!(
            "channel '{SYSTEM_CHANNEL_NAME}' is not verified official; refusing system update"
        ));
    }
    let channel_path = channels_root().join(SYSTEM_CHANNEL_NAME);
    let manifest = read_channel_manifest(&channel_path)?;
    if manifest.name != SYSTEM_CHANNEL_NAME {
        return Err(format!(
            "expected {SYSTEM_CHANNEL_NAME} channel manifest, got '{}'",
            manifest.name
        ));
    }
    let staged_provenance = StagedInstallProvenance::OfficialChannel;
    // The bundle is authoritative: a stale or older channel never retires what this build ships.
    let mut current_ids: Vec<String> = manifest
        .plugins
        .iter()
        .map(|plugin| plugin.id.clone())
        .collect();
    for id in SYSTEM_PLUGIN_IDS {
        if !current_ids.iter().any(|current| current == id) {
            current_ids.push(id.to_string());
        }
    }
    let retired_ids: Vec<String> = manifest
        .retired
        .iter()
        .filter(|id| !SYSTEM_PLUGIN_IDS.contains(&id.as_str()))
        .cloned()
        .collect();
    let retired = retirement::retire_missing_official_plugins(&current_ids, &retired_ids)?;
    let requested = match id {
        Some(id) => {
            let plugin = manifest
                .plugins
                .iter()
                .find(|plugin| plugin.id == id)
                .cloned()
                .ok_or_else(|| {
                    format!("'{id}' is not listed in the {SYSTEM_CHANNEL_NAME} channel")
                })?;
            vec![plugin]
        }
        None => manifest.plugins,
    };
    let mut updated = Vec::new();
    let mut blocked = Vec::new();
    for plugin in requested {
        let id = plugin.id.clone();
        let parsed_id = PluginId::parse(id.clone())?;
        let plugin_path = plugin_path(&plugin)?;
        let source_dir = channel_path.join(&plugin_path);
        let min = plugin
            .min_codeterm
            .clone()
            .or_else(|| manifest_min_codeterm(&source_dir));
        if let Err(reason) = compat_check(min.as_deref()) {
            blocked.push(format!("system plugin '{id}' {reason}"));
            continue;
        }
        let installed_dir = plugin_dir(&parsed_id);
        let before = manifest_version(&installed_dir).ok().flatten();
        let running = crate::system_fallback::running_version(&installed_dir);
        let after = manifest_version(&source_dir).ok().flatten();
        let version = plugin.version.or_else(|| after.clone());
        let decision = update_availability(
            running.as_deref().or(after.as_deref()),
            UpdateSource::Channel(SYSTEM_CHANNEL_NAME),
            Some(UpdateOffer {
                channel: SYSTEM_CHANNEL_NAME,
                version: version.as_deref(),
                payload_version: after.as_deref(),
                compatible: compat_check(manifest_min_codeterm(&source_dir).as_deref()).is_ok(),
            }),
        );
        if decision.reason == "local_ahead" {
            continue;
        }
        if !decision.available && decision.reason != "same_version" {
            blocked.push(format!(
                "system plugin '{id}' is not installable: {}",
                decision.reason
            ));
            continue;
        }
        // The bundled stand-in already runs this version; keep the newer copy for a newer host.
        if decision.reason == "same_version"
            && (crate::system_fallback::active(&installed_dir).is_some()
                || manifest_hash(&installed_dir).ok() == manifest_hash(&source_dir).ok())
        {
            continue;
        }
        let record = InstallRecord {
            id: id.clone(),
            version: version.clone(),
            source: InstallSource::SystemChannel {
                channel: SYSTEM_CHANNEL_NAME.to_string(),
                path: plugin_path,
            },
            installed_at: now_rfc3339(),
            last_change: Some(last_change_for_install(
                version,
                Some(SYSTEM_CHANNEL_NAME.to_string()),
            )),
        };
        let result =
            install_from_dir_with_provenance(&source_dir, &id, Some(&record), staged_provenance);
        audit_plugin_result(
            "update_system",
            Some(&id),
            Some(SYSTEM_CHANNEL_NAME),
            before,
            record.version.clone(),
            &result,
        );
        result?;
        updated.push(id);
    }
    if updated.is_empty() && !blocked.is_empty() {
        return Err(blocked.join("; "));
    }
    Ok(serde_json::json!({
        "ok": true,
        "message": format!("Updated {} system plugin(s)", updated.len()),
        "updated": updated,
        "retired": retired,
        "warnings": blocked,
    }))
}

fn is_channel_registered_with_url(name: &str, url: &str) -> bool {
    read_raw_channel_registry().is_ok_and(|reg| {
        reg.channels
            .get(name)
            .is_some_and(|ch| ch.name == name && ch.url == url)
    })
}

pub(super) fn ensure_system_channel() -> Result<(), String> {
    let url = system_channel_url();
    if is_channel_registered_with_url(SYSTEM_CHANNEL_NAME, &url) {
        return Ok(());
    }
    static ENSURE_SYSTEM_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let Ok(_guard) = ENSURE_SYSTEM_LOCK.try_lock() else {
        return Ok(());
    };
    if is_channel_registered_with_url(SYSTEM_CHANNEL_NAME, &url) {
        return Ok(());
    }
    let value = add_channel(&url, Some(SYSTEM_CHANNEL_NAME.to_string()))?;
    if value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)
        && is_channel_registered_with_url(SYSTEM_CHANNEL_NAME, &url)
    {
        return Ok(());
    }
    Err("failed to register system plugin channel".to_string())
}

/// Register the default marketplace channel (`codeterm-plugins`) if it is not
/// already registered with the current URL. Register-only: `add_channel`
/// clones the channel manifest and writes a registry entry but installs
/// nothing, so the channel's plugins surface as *available* in Extensions
/// without being installed by default. Requires network on first run; callers
/// invoke it best-effort so an offline launch is a silent no-op (retried next
/// time the marketplace is queried).
pub(super) fn ensure_default_plugin_channel() -> Result<(), String> {
    let url = default_plugin_channel_url();
    if is_channel_registered_with_url(DEFAULT_PLUGIN_CHANNEL_NAME, &url) {
        return Ok(());
    }
    // Every snapshot calls this; under rapid polling many threads would clone the same
    // missing channel at once. try_lock: one ensure in flight, a slow clone stalls nobody.
    static ENSURE_DEFAULT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let Ok(_guard) = ENSURE_DEFAULT_LOCK.try_lock() else {
        return Ok(());
    };
    if is_channel_registered_with_url(DEFAULT_PLUGIN_CHANNEL_NAME, &url) {
        return Ok(());
    }
    add_channel(&url, Some(DEFAULT_PLUGIN_CHANNEL_NAME.to_string()))?;
    Ok(())
}

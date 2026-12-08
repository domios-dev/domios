use super::*;

pub(super) fn channel_command(action: PluginChannelAction) -> Result<serde_json::Value, String> {
    match action {
        PluginChannelAction::Add { url, name } => add_channel(&url, name),
        PluginChannelAction::EnsureDefault => {
            ensure_default_plugin_channel()?;
            Ok(serde_json::json!({
                "ok": true,
                "message": format!("Default plugin channel '{DEFAULT_PLUGIN_CHANNEL_NAME}' ensured"),
                "name": DEFAULT_PLUGIN_CHANNEL_NAME,
            }))
        }
        PluginChannelAction::List => list_channels(),
        PluginChannelAction::Refresh { name } => {
            refresh_channel(name.as_deref())?;
            Ok(serde_json::json!({"ok": true, "message": "Channel refresh complete"}))
        }
        PluginChannelAction::Diff { name } => channel_diff(name.as_deref()),
        PluginChannelAction::Remove { name, force } => remove_channel(&name, force),
    }
}

pub(super) fn add_channel(
    url: &str,
    name_override: Option<String>,
) -> Result<serde_json::Value, String> {
    fs::create_dir_all(channels_root()).map_err(|e| e.to_string())?;
    let source = parse_channel_source(url);
    let is_local = looks_like_local_path(&source.base);
    let temp_name = name_override
        .clone()
        .unwrap_or_else(|| safe_channel_name(url));
    refuse_official_channel_shadow(&temp_name, url)?;
    let cache_path = channels_root().join(&temp_name);
    if cache_path.exists() {
        fs::remove_dir_all(&cache_path)
            .map_err(|e| format!("clear {}: {e}", cache_path.display()))?;
    }
    materialize_channel(&temp_name, url, &cache_path)?;
    let manifest = match read_channel_manifest(&cache_path) {
        Ok(manifest) => manifest,
        Err(error) => {
            let _ = fs::remove_dir_all(&cache_path);
            return Err(error);
        }
    };
    let name = name_override.unwrap_or_else(|| manifest.name.clone());
    if let Err(error) = refuse_official_channel_shadow(&name, url) {
        let _ = fs::remove_dir_all(&cache_path);
        return Err(error);
    }
    let final_path = channels_root().join(&name);
    if final_path != cache_path {
        if final_path.exists() {
            fs::remove_dir_all(&final_path)
                .map_err(|e| format!("clear {}: {e}", final_path.display()))?;
        }
        fs::rename(&cache_path, &final_path).map_err(|e| format!("rename channel cache: {e}"))?;
    }
    let result = mutate_channel_registry(|reg| {
        reg.channels.insert(
            name.clone(),
            ChannelRecord {
                name: name.clone(),
                url: url.to_string(),
                path: final_path.display().to_string(),
                kind: if is_local {
                    ChannelKind::Local
                } else if archive_channel::is_archive_url(url) {
                    ChannelKind::Archive
                } else {
                    ChannelKind::Git
                },
            },
        );
        Ok(())
    });
    audit_channel_result("channel_add", Some(&name), &result);
    result?;
    Ok(serde_json::json!({
        "ok": true,
        "message": format!("Added plugin channel '{}'", name),
        "name": name,
    }))
}

/// Official URL for an official channel name (`codeterm-core`, `codeterm-plugins`),
/// or `None` for any other channel.
pub fn official_channel_url(name: &str) -> Option<String> {
    match name {
        SYSTEM_CHANNEL_NAME => Some(system_channel_url()),
        DEFAULT_PLUGIN_CHANNEL_NAME => Some(default_plugin_channel_url()),
        _ => None,
    }
}

/// Official channel names are provenance: only their official URL may register under them.
fn refuse_official_channel_shadow(name: &str, url: &str) -> Result<(), String> {
    match official_channel_url(name) {
        Some(official) if official != url => Err(format!(
            "channel name '{name}' is reserved for the official channel; add this channel under another name"
        )),
        _ => Ok(()),
    }
}

/// True only when `name` is an official channel resolving to its official URL.
/// `codeterm-core` resolves only from `system_channel_url()` even before first materialization;
/// `codeterm-plugins` must be registered at its official URL.
pub(super) fn is_registered_official_channel_in_ctx(name: &str) -> bool {
    let Some(official) = official_channel_url(name) else {
        return false;
    };
    let Ok(registry) = read_channel_registry() else {
        return false;
    };
    match registry.channels.get(name) {
        Some(ch) => ch.url == official,
        None => name == SYSTEM_CHANNEL_NAME,
    }
}

pub(super) fn list_channels() -> Result<serde_json::Value, String> {
    let mut rows: Vec<ChannelListRow> = channels_view()
        .into_iter()
        .map(|ch| ChannelListRow {
            name: ch.name.clone(),
            url: ch.url.clone(),
            path: ch.path.clone(),
            kind: ch.kind.clone(),
            system: ch.name == SYSTEM_CHANNEL_NAME,
            removable: ch.name != SYSTEM_CHANNEL_NAME && ch.name != DEFAULT_PLUGIN_CHANNEL_NAME,
        })
        .collect();
    rows.sort_by(|a, b| {
        u8::from(b.system)
            .cmp(&u8::from(a.system))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(serde_json::json!({ "channels": rows }))
}

pub(super) fn channels_view() -> Vec<ChannelRecord> {
    let mut channels: Vec<ChannelRecord> = read_channel_registry()
        .unwrap_or_default()
        .channels
        .into_values()
        .collect();
    if !channels
        .iter()
        .any(|channel| channel.name == SYSTEM_CHANNEL_NAME)
    {
        let url = system_channel_url();
        channels.push(ChannelRecord {
            name: SYSTEM_CHANNEL_NAME.to_string(),
            kind: if archive_channel::is_archive_url(&url) {
                ChannelKind::Archive
            } else {
                ChannelKind::Git
            },
            url,
            path: String::new(),
        });
    }
    channels.sort_by(|a, b| a.name.cmp(&b.name));
    channels
}

fn selected_channels(name: Option<&str>) -> Result<Vec<ChannelRecord>, String> {
    let channels: Vec<ChannelRecord> = channels_view()
        .into_iter()
        .filter(|channel| name.map(|name| name == channel.name).unwrap_or(true))
        .collect();
    if channels.is_empty() {
        if let Some(name) = name {
            return Err(format!("channel '{name}' not registered"));
        }
    }
    Ok(channels)
}

fn materialize_view_channel(channel: &ChannelRecord) -> Result<ChannelRecord, String> {
    if channel.name != SYSTEM_CHANNEL_NAME || !channel.path.is_empty() {
        return Ok(channel.clone());
    }
    ensure_system_channel()?;
    channels_view()
        .into_iter()
        .find(|registered| registered.name == SYSTEM_CHANNEL_NAME && !registered.path.is_empty())
        .ok_or_else(|| "failed to register system plugin channel".to_string())
}

pub(super) fn channel_diff(name: Option<&str>) -> Result<serde_json::Value, String> {
    let channels = selected_channels(name)?;
    let mut rows = Vec::new();
    let mut errors = std::collections::BTreeMap::new();
    for ch in channels {
        let result =
            materialize_view_channel(&ch).and_then(|registered| diff_channel_rows(&registered));
        match result {
            Ok(mut channel_rows) => rows.append(&mut channel_rows),
            Err(err) => {
                // One unreachable channel must not blank every other channel's plugins from
                // the aggregate diff; propagate only for an explicitly named channel.
                if name.is_some() {
                    return Err(err);
                }
                errors.insert(ch.name.clone(), err.clone());
                let skipped: Result<(), String> = Err(err);
                audit_channel_result("diff-skipped", Some(&ch.name), &skipped);
            }
        }
    }

    Ok(serde_json::json!({ "diff": rows, "errors": errors }))
}

/// Diff a single registered channel. Materializes the channel (local copy or git
/// clone), reads its manifest, and builds one row per plugin. Any failure here is
/// returned to the caller so `channel_diff` can decide whether to propagate (named
/// diff) or skip the channel and continue (aggregate diff for the snapshot).
pub(crate) fn diff_channel_rows(ch: &ChannelRecord) -> Result<Vec<ChannelDiffRow>, String> {
    let channel_path = materialize_channel_for_diff(ch)?;
    let manifest = read_channel_manifest(&channel_path)?;
    let mut rows = Vec::new();
    for plugin in manifest.plugins {
        let plugin_id = PluginId::parse(plugin.id.clone())?;
        let remote_path = plugin_path(&plugin)?;
        let remote_dir = channel_path.join(&remote_path);
        let local_dir = plugin_dir(&plugin_id);
        let local_version = manifest_version(&local_dir).ok().flatten();
        let payload_version = manifest_version(&remote_dir).ok().flatten();
        let remote_version = plugin
            .version
            .clone()
            .or_else(|| manifest_version(&remote_dir).ok().flatten());
        let local_manifest_hash = manifest_hash(&local_dir).ok();
        let remote_manifest_hash = manifest_hash(&remote_dir).ok();
        let drift = classify_drift(
            local_version.as_deref(),
            remote_version.as_deref(),
            local_manifest_hash.as_deref(),
            remote_manifest_hash.as_deref(),
        );
        let remote_min = plugin
            .min_codeterm
            .clone()
            .or_else(|| manifest_min_codeterm(&remote_dir));
        let payload_min = manifest_min_codeterm(&remote_dir);
        let (compatible, blocked_reason) = match compat_check(remote_min.as_deref())
            .and_then(|_| compat_check(payload_min.as_deref()))
        {
            Ok(()) => (true, None),
            Err(reason) => (false, Some(reason)),
        };
        if drift != "up_to_date" {
            audit_drift_detected(
                &ch.name,
                &plugin.id,
                local_version.clone(),
                remote_version.clone(),
                local_manifest_hash.clone(),
                remote_manifest_hash.clone(),
                &drift,
            );
        }
        let record = read_install_record(&plugin.id).ok();
        let provenance = effective_install_source(&plugin.id, record.as_ref().map(|r| &r.source));
        let decision = update_availability(
            local_version.as_deref(),
            update_source(provenance.as_ref()),
            Some(UpdateOffer {
                channel: &ch.name,
                version: remote_version.as_deref(),
                payload_version: payload_version.as_deref(),
                compatible,
            }),
        );
        let availability = AvailabilityItem::plugin(
            &plugin.id,
            local_version.as_deref(),
            remote_version.as_deref(),
            Some(&ch.name),
            compatible,
            matches!(provenance, Some(InstallSource::SystemChannel { .. })),
            &decision,
        );
        rows.push(ChannelDiffRow {
            availability,
            payload_version,
            channel: ch.name.clone(),
            id: plugin.id,
            local_version,
            remote_version,
            local_manifest_hash,
            remote_manifest_hash,
            drift,
            compatible,
            blocked_reason,
        });
    }
    Ok(rows)
}

pub(super) fn materialize_channel_for_diff(ch: &ChannelRecord) -> Result<PathBuf, String> {
    match ch.kind {
        ChannelKind::Local => {
            // Diff the stable cached copy (ch.path), not source_dir(): a transiently absent
            // file:// source would otherwise drop the whole channel. Live source only if no cache.
            let cache = PathBuf::from(&ch.path);
            if cache.exists() {
                Ok(cache)
            } else {
                Ok(parse_channel_source(&ch.url).source_dir())
            }
        }
        ChannelKind::Git | ChannelKind::Archive => {
            let cache = PathBuf::from(&ch.path);
            if !cache.exists() {
                refresh_channel_record(ch)?;
            }
            Ok(cache)
        }
    }
}

pub(super) fn classify_drift(
    local_version: Option<&str>,
    remote_version: Option<&str>,
    local_hash: Option<&str>,
    remote_hash: Option<&str>,
) -> String {
    match (local_version, remote_version) {
        (None, Some(_)) => "not_installed".to_string(),
        (Some(_), None) => "not_in_channel".to_string(),
        (Some(local), Some(remote)) => match version_cmp(local, remote) {
            std::cmp::Ordering::Less => "update_available".to_string(),
            std::cmp::Ordering::Greater => "local_ahead".to_string(),
            std::cmp::Ordering::Equal if local_hash != remote_hash => "hash_drift".to_string(),
            std::cmp::Ordering::Equal => "up_to_date".to_string(),
        },
        (None, None) => "unknown".to_string(),
    }
}

pub(super) fn remove_channel(name: &str, force: bool) -> Result<serde_json::Value, String> {
    if name == SYSTEM_CHANNEL_NAME && !force {
        return Err(format!(
            "'{name}' is the system plugin channel; pass --force to remove its registry entry"
        ));
    }
    let result = mutate_channel_registry(|reg| {
        let ch = reg
            .channels
            .remove(name)
            .ok_or_else(|| format!("channel '{name}' not registered"))?;
        let path = PathBuf::from(&ch.path);
        if path.exists() {
            fs::remove_dir_all(&path).map_err(|e| format!("remove {}: {e}", path.display()))?;
        }
        Ok(())
    });
    audit_channel_result("channel_remove", Some(name), &result);
    result?;
    Ok(serde_json::json!({
        "ok": true,
        "message": format!("Removed plugin channel '{}'", name),
    }))
}

pub(super) fn refresh_channel(name: Option<&str>) -> Result<(), String> {
    let mut errors = Vec::new();
    for ch in selected_channels(name)? {
        let result = materialize_view_channel(&ch)
            .and_then(|registered| refresh_channel_record(&registered));
        if let Err(err) = result {
            // Refreshing all channels: one unavailable channel must not abort the
            // refresh of the rest. Propagate only when a single channel was named.
            if name.is_some() {
                let result = Err(err);
                audit_channel_result("refresh-fetched", name, &result);
                return result;
            }
            errors.push(format!("{}: {}", ch.name, err));
            let skipped: Result<(), String> = Err(err);
            audit_channel_result("refresh-fetched", Some(&ch.name), &skipped);
        }
    }
    let result = if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    };
    audit_channel_result("refresh-fetched", name, &result);
    result
}

pub(super) fn refresh_channel_record(ch: &ChannelRecord) -> Result<(), String> {
    refresh_materialized_channel(&ch.name, &ch.url, Path::new(&ch.path), |path| {
        read_channel_manifest(path).map(|_| ())
    })?;
    if ch.name == SYSTEM_CHANNEL_NAME {
        mutate_channel_registry(|_| Ok(()))?;
    }
    Ok(())
}

pub fn validate_channel_name(name: &str) -> Result<(), String> {
    types::validate_identifier(name, "channel name")
}

pub fn channel_kind(url: &str) -> ChannelKind {
    if looks_like_local_path(&parse_channel_source(url).base) {
        ChannelKind::Local
    } else if archive_channel::is_archive_url(url) {
        ChannelKind::Archive
    } else {
        ChannelKind::Git
    }
}

pub fn materialize_channel(name: &str, url: &str, dest: &Path) -> Result<(), String> {
    fetch_channel(name, url, dest).map_err(|failure| failure.to_string())
}

/// Fetches a channel into `dest` with a typed failure, so each kind of channel words it itself.
pub fn fetch_channel(name: &str, url: &str, dest: &Path) -> Result<(), ChannelFailure> {
    validate_channel_name(name)
        .map_err(|cause| ChannelFailure::new(ChannelFailureKind::Unusable, cause, url))?;
    update_source::discovery_source().materialize_channel(name, url, dest)
}

pub fn refresh_materialized_channel(
    name: &str,
    url: &str,
    path: &Path,
    validate: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    refresh_fetched_channel(name, url, path, validate).map_err(|failure| failure.to_string())
}

/// Replaces the cache at `path` only after a fresh fetch passes `validate`; typed like `fetch_channel`.
pub fn refresh_fetched_channel(
    name: &str,
    url: &str,
    path: &Path,
    validate: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), ChannelFailure> {
    let local = |cause: String| ChannelFailure::new(ChannelFailureKind::Unusable, cause, url);
    validate_channel_name(name).map_err(local)?;
    let tmp = path.with_file_name(format!(
        ".{}-refresh-{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("channel"),
        uuid::Uuid::new_v4()
    ));
    if tmp.exists() {
        fs::remove_dir_all(&tmp).map_err(|e| local(format!("clear {}: {e}", tmp.display())))?;
    }
    let result = fetch_channel(name, url, &tmp).and_then(|_| validate(&tmp).map_err(local));
    if let Err(err) = result {
        if tmp.exists() {
            let _ = fs::remove_dir_all(&tmp);
        }
        return Err(err);
    }
    // Two renames, not remove_dir_all then rename: the recursive delete left a window
    // with no `path`, and a concurrent diff reading ch.path dropped the channel.
    if path.exists() {
        let backup = path.with_file_name(format!(
            ".{}-old-{}",
            path.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("channel"),
            uuid::Uuid::new_v4()
        ));
        fs::rename(path, &backup).map_err(|e| local(format!("stash old channel cache: {e}")))?;
        if let Err(e) = fs::rename(&tmp, path) {
            // Restore the previous cache so the channel stays usable, then surface the error.
            let _ = fs::rename(&backup, path);
            let _ = fs::remove_dir_all(&tmp);
            return Err(local(format!("replace channel cache: {e}")));
        }
        let _ = fs::remove_dir_all(&backup);
        Ok(())
    } else {
        fs::rename(&tmp, path).map_err(|e| local(format!("replace channel cache: {e}")))
    }
}

pub(super) struct ChannelCandidate {
    pub(super) channel_name: String,
    pub(super) channel_path: PathBuf,
    pub(super) plugin_path: String,
    pub(super) version: Option<String>,
}

pub(super) fn find_channel_plugin(
    id: &str,
    channel_filter: Option<&str>,
) -> Result<ChannelCandidate, String> {
    let reg = read_channel_registry().unwrap_or_default();
    let mut matches = Vec::new();
    for ch in reg.channels.values() {
        if let Some(filter) = channel_filter {
            if ch.name != filter {
                continue;
            }
        }
        let path = PathBuf::from(&ch.path);
        let manifest = read_channel_manifest(&path)?;
        for plugin in manifest.plugins {
            if plugin.id != id {
                continue;
            }
            let plugin_path = plugin_path(&plugin)?;
            matches.push(ChannelCandidate {
                channel_name: ch.name.clone(),
                channel_path: path.clone(),
                plugin_path,
                version: plugin.version,
            });
        }
    }
    match matches.len() {
        0 => Err(format!("plugin '{id}' not found in registered channels")),
        1 => Ok(matches.remove(0)),
        _ => Err(format!(
            "plugin '{id}' exists in multiple channels; pass --channel <name>"
        )),
    }
}

pub(super) fn plugin_path(plugin: &ChannelPlugin) -> Result<String, String> {
    if let Some(path) = &plugin.path {
        validate_relative_path(path)?;
        return Ok(path.clone().to_string());
    }
    if let Some(source) = &plugin.source {
        if let Some(path) = source.as_str() {
            validate_relative_path(path)?;
            return Ok(path.to_string());
        }
    }
    Err(format!(
        "channel plugin '{}' has no path/source string",
        plugin.id
    ))
}

pub(super) fn read_cached_channel_snapshot_in_ctx(channel_name: &str) -> CachedChannelSnapshot {
    if validate_channel_name(channel_name).is_err() {
        return CachedChannelSnapshot {
            channel_dir: channels_root(),
            has_cache: false,
            unreadable: true,
            updated_at_ms: None,
            manifest: None,
            last_refresh_failed: false,
        };
    }
    let channel_dir = channels_root().join(channel_name);
    let manifest_path = channel_dir.join("channel.json");
    let last_refresh_failed = last_channel_refresh_failed(channel_name);
    let metadata = match fs::metadata(&manifest_path) {
        Ok(meta) if meta.is_file() => meta,
        _ => {
            return CachedChannelSnapshot {
                channel_dir,
                has_cache: false,
                unreadable: false,
                updated_at_ms: None,
                manifest: None,
                last_refresh_failed,
            };
        }
    };
    let updated_at_ms = metadata
        .modified()
        .ok()
        .and_then(|ts| ts.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    match read_channel_manifest(&channel_dir) {
        Ok(manifest) => CachedChannelSnapshot {
            channel_dir,
            has_cache: true,
            unreadable: false,
            updated_at_ms,
            manifest: Some(manifest),
            last_refresh_failed,
        },
        Err(_) => CachedChannelSnapshot {
            channel_dir,
            has_cache: true,
            unreadable: true,
            updated_at_ms,
            manifest: None,
            last_refresh_failed,
        },
    }
}

fn last_channel_refresh_failed(channel_name: &str) -> bool {
    const MAX_TAIL_BYTES: usize = 64 * 1024;
    let path = audit_log_path();
    let Ok(bytes) = fs::read(&path) else {
        return false;
    };
    let slice = if bytes.len() > MAX_TAIL_BYTES {
        &bytes[bytes.len() - MAX_TAIL_BYTES..]
    } else {
        &bytes[..]
    };
    let text = String::from_utf8_lossy(slice);
    for line in text.lines().rev() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let kind = value.get("kind").and_then(serde_json::Value::as_str);
        if !matches!(
            kind,
            Some(
                "refresh-fetched"
                    | "refresh-failed"
                    | "channel_add"
                    | "channel-add-failed"
                    | "channel-ensure-default-failed"
            )
        ) {
            continue;
        }
        let event_channel = value.get("channel").and_then(serde_json::Value::as_str);
        if event_channel.is_some() && event_channel != Some(channel_name) {
            continue;
        }
        return matches!(
            kind,
            Some("refresh-failed" | "channel-add-failed" | "channel-ensure-default-failed")
        ) || value.get("ok").and_then(serde_json::Value::as_bool) == Some(false);
    }
    false
}

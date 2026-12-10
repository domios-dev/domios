use super::*;

const OFFICIAL_CHANNEL_NAMES: [&str; 2] = [SYSTEM_CHANNEL_NAME, DEFAULT_PLUGIN_CHANNEL_NAME];

pub(super) fn check_third_party_import_id_allowed(id: &str) -> Result<(), String> {
    let parsed_id = PluginId::parse(id.to_string())?;
    let id_str = parsed_id.as_str();
    if is_reserved_system_id(id_str) {
        return Err(format!(
            "Plugin id '{id_str}' is reserved for the official system channel and cannot be installed from a .dompl package."
        ));
    }
    for channel_name in OFFICIAL_CHANNEL_NAMES {
        let cache_dir = channels_root().join(channel_name);
        if let Ok(manifest) = read_channel_manifest(&cache_dir) {
            if manifest
                .plugins
                .iter()
                .any(|plugin| canonical_identifier_eq(&plugin.id, id_str))
            {
                return Err(format!(
                    "Plugin id '{id_str}' belongs to the official '{channel_name}' channel and cannot be installed from a .dompl package."
                ));
            }
        }
    }
    if let Ok(Some(record)) = read_install_record_if_present(id_str) {
        let is_official_install = match &record.source {
            InstallSource::SystemChannel { .. } => true,
            InstallSource::Channel { channel, .. } => is_official_channel_name(channel),
            InstallSource::Dir { .. } => false,
        };
        if is_official_install {
            return Err(format!(
                "Plugin '{id_str}' is installed from an official channel and cannot be replaced by a .dompl package."
            ));
        }
    }
    Ok(())
}

pub(super) fn install_unpacked_package(
    staged_dir: &Path,
    id: &str,
    file_hash: &str,
) -> Result<serde_json::Value, String> {
    let parsed_id = PluginId::parse(id.to_string())?;
    check_third_party_import_id_allowed(parsed_id.as_str())?;
    let source = absolutize(staged_dir)?;
    if let Err(reason) = compat_check(manifest_min_codeterm(&source).as_deref()) {
        return Err(format!("plugin '{parsed_id}' {reason}"));
    }
    let version = manifest_version(&source).ok().flatten();
    let record = InstallRecord {
        id: parsed_id.to_string(),
        version: version.clone(),
        source: InstallSource::Dir {
            path: format!("dompl:{file_hash}"),
        },
        installed_at: now_rfc3339(),
        last_change: Some(last_change_for_install(version, None)),
    };
    let before = manifest_version(&plugin_dir(&parsed_id)).ok().flatten();
    let result = install_from_dir(&source, parsed_id.as_str(), Some(&record));
    audit_plugin_result(
        "install",
        Some(parsed_id.as_str()),
        None,
        before,
        record.version.clone(),
        &result,
    );
    result?;
    let reload_required = manifest_requires_reload(&plugin_dir(&parsed_id));
    Ok(serde_json::json!({
        "ok": true,
        "id": parsed_id.as_str(),
        "path": plugin_dir(&parsed_id).display().to_string(),
        "reload_required": reload_required,
    }))
}

pub(super) fn install_from_channel_cache(
    channel_name: &str,
    plugin_id: &str,
    expected_digest: Option<&str>,
) -> Result<serde_json::Value, String> {
    validate_channel_name(channel_name)?;
    let parsed_id = PluginId::parse(plugin_id.to_string())?;
    let channel_dir = channels_root().join(channel_name);
    let manifest = read_channel_manifest(&channel_dir)?;
    if official_channel_url(channel_name).is_some() && manifest.name != channel_name {
        return Err(format!(
            "official channel '{channel_name}' manifest name '{}' does not match",
            manifest.name
        ));
    }
    let plugin = manifest
        .plugins
        .into_iter()
        .find(|entry| entry.id == plugin_id)
        .ok_or_else(|| {
            format!("plugin '{plugin_id}' not found in cached channel '{channel_name}'")
        })?;
    let rel_path = plugin_path(&plugin)?;
    let verified_official = is_registered_official_channel_in_ctx(channel_name);
    let official_system_source = channel_name == SYSTEM_CHANNEL_NAME && verified_official;
    let staged_provenance = if verified_official {
        StagedInstallProvenance::OfficialChannel
    } else {
        StagedInstallProvenance::ThirdParty
    };
    if is_reserved_system_id(plugin_id) && !official_system_source {
        return Err(format!(
            "plugin id '{plugin_id}' is reserved for the official system channel"
        ));
    }
    let source_dir = channel_dir.join(&rel_path);
    if let Err(reason) = compat_check(manifest_min_codeterm(&source_dir).as_deref()) {
        return Err(format!("plugin '{plugin_id}' {reason}"));
    }
    let version = plugin
        .version
        .or_else(|| manifest_version(&source_dir).ok().flatten());
    let record = InstallRecord {
        id: plugin_id.to_string(),
        version: version.clone(),
        source: if official_system_source {
            InstallSource::SystemChannel {
                channel: channel_name.to_string(),
                path: rel_path,
            }
        } else {
            InstallSource::Channel {
                channel: channel_name.to_string(),
                path: rel_path,
            }
        },
        installed_at: now_rfc3339(),
        last_change: Some(last_change_for_install(
            version,
            Some(channel_name.to_string()),
        )),
    };
    let before = manifest_version(&plugin_dir(&parsed_id)).ok().flatten();
    let result = install_from_dir_verified(
        &source_dir,
        plugin_id,
        Some(&record),
        expected_digest,
        staged_provenance,
    );
    audit_plugin_result(
        "install",
        Some(plugin_id),
        Some(channel_name),
        before,
        record.version.clone(),
        &result,
    );
    result?;
    let reload_required = manifest_requires_reload(&plugin_dir(&parsed_id));
    Ok(serde_json::json!({
        "ok": true,
        "id": plugin_id,
        "channel": channel_name,
        "path": plugin_dir(&parsed_id).display().to_string(),
        "reload_required": reload_required,
    }))
}

pub(super) fn install_command(
    id: Option<String>,
    from_dir: Option<String>,
    id_override: Option<String>,
    channel: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some(override_id) = id_override.as_deref() {
        PluginId::parse(override_id.to_string())?;
    }
    if let Some(requested_id) = id.as_deref() {
        PluginId::parse(requested_id.to_string())?;
    }
    if let Some(dir) = from_dir {
        let source = absolutize(Path::new(&dir))?;
        let install_id = id_override
            .or(id)
            .or_else(|| manifest_id(&source).ok())
            .unwrap_or_else(|| {
                source
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("plugin")
                    .to_string()
            });
        let parsed_id = PluginId::parse(install_id.clone())?;
        if is_reserved_system_id(&install_id) {
            return Err(format!(
                "plugin id '{install_id}' is reserved for the official system channel"
            ));
        }
        let version = manifest_version(&source).ok().flatten();
        let record = InstallRecord {
            id: install_id.clone(),
            version: version.clone(),
            source: InstallSource::Dir {
                path: source.to_string_lossy().to_string(),
            },
            installed_at: now_rfc3339(),
            last_change: Some(last_change_for_install(version, None)),
        };
        if let Err(reason) = compat_check(manifest_min_codeterm(&source).as_deref()) {
            return Err(format!("plugin '{install_id}' {reason}"));
        }
        let before = manifest_version(&plugin_dir(&parsed_id)).ok().flatten();
        let result = install_from_dir(&source, &install_id, Some(&record));
        audit_plugin_result(
            "install",
            Some(&install_id),
            None,
            before,
            record.version.clone(),
            &result,
        );
        result?;
        let reload_required = manifest_requires_reload(&plugin_dir(&parsed_id));
        return Ok(serde_json::json!({
            "ok": true,
            "message": install_message(
                &format!("Installed plugin '{}' from {}", install_id, source.display()),
                &install_id,
                reload_required,
            ),
            "id": install_id,
            "path": plugin_dir(&parsed_id).display().to_string(),
            "reload_required": reload_required,
        }));
    }

    let id = id.ok_or("install requires <id> or --from-dir <path>")?;
    let parsed_id = PluginId::parse(id.clone())?;
    let mut warnings = Vec::new();
    let (candidate, pre_verified, refreshed) =
        resolve_channel_install_candidate(&id, channel.as_deref(), &mut warnings)?;
    let verified_official = (pre_verified || refreshed)
        && candidate.manifest_name == candidate.channel_name
        && is_registered_official_channel_in_ctx(&candidate.channel_name);
    let official_system_source = candidate.channel_name == SYSTEM_CHANNEL_NAME && verified_official;
    let staged_provenance = if verified_official {
        StagedInstallProvenance::OfficialChannel
    } else {
        StagedInstallProvenance::ThirdParty
    };
    if is_reserved_system_id(&id) && !official_system_source {
        return Err(format!(
            "plugin id '{id}' is reserved for the official system channel"
        ));
    }
    let source_dir = candidate.channel_path.join(&candidate.plugin_path);
    let channel_name = candidate.channel_name.clone();
    let version = candidate.version;
    let record = InstallRecord {
        id: id.clone(),
        version: version.clone(),
        source: if official_system_source {
            InstallSource::SystemChannel {
                channel: channel_name.clone(),
                path: candidate.plugin_path,
            }
        } else {
            InstallSource::Channel {
                channel: channel_name.clone(),
                path: candidate.plugin_path,
            }
        },
        installed_at: now_rfc3339(),
        last_change: Some(last_change_for_install(version, Some(channel_name.clone()))),
    };
    if let Err(reason) = compat_check(manifest_min_codeterm(&source_dir).as_deref()) {
        return Err(format!("plugin '{id}' {reason}"));
    }
    let before = manifest_version(&plugin_dir(&parsed_id)).ok().flatten();
    let result =
        install_from_dir_with_provenance(&source_dir, &id, Some(&record), staged_provenance);
    audit_plugin_result(
        "install",
        Some(&id),
        Some(&channel_name),
        before,
        record.version.clone(),
        &result,
    );
    result?;
    let reload_required = manifest_requires_reload(&plugin_dir(&parsed_id));
    Ok(serde_json::json!({
        "ok": true,
        "message": install_message(
            &format!("Installed plugin '{}' from channel", id),
            &id,
            reload_required,
        ),
        "id": id,
        "path": plugin_dir(&parsed_id).display().to_string(),
        "reload_required": reload_required,
        "warnings": warnings,
    }))
}

fn resolve_channel_install_candidate(
    id: &str,
    channel: Option<&str>,
    warnings: &mut Vec<String>,
) -> Result<(ChannelCandidate, bool, bool), String> {
    if let Some(channel) = channel {
        let pre_verified = is_registered_official_channel_in_ctx(channel);
        let refreshed = refresh_channel_for_install(channel, warnings);
        if official_channel_url(channel).is_some() && !pre_verified && !refreshed {
            return Err(format!(
                "official channel '{channel}' could not be refreshed and its cached registry entry is not verified official"
            ));
        }
        let candidate = find_channel_plugin(id, Some(channel))?;
        return Ok((candidate, pre_verified, refreshed));
    }

    let cached = find_channel_plugin(id, None)?;
    let channel_name = cached.channel_name.clone();
    let pre_verified = is_registered_official_channel_in_ctx(&channel_name);
    let refreshed = refresh_channel_for_install(&channel_name, warnings);
    if official_channel_url(&channel_name).is_some() && !pre_verified && !refreshed {
        return Err(format!(
            "official channel '{channel_name}' could not be refreshed and its cached registry entry is not verified official"
        ));
    }
    if refreshed {
        let candidate = find_channel_plugin(id, Some(&channel_name))?;
        return Ok((candidate, pre_verified, true));
    }
    Ok((cached, pre_verified, false))
}

fn refresh_channel_for_install(channel: &str, warnings: &mut Vec<String>) -> bool {
    match refresh_channel(Some(channel)) {
        Ok(()) => true,
        Err(err) => {
            warnings.push(format!(
                "refresh channel '{channel}' failed: {err}; using cached channel"
            ));
            false
        }
    }
}

/// Build the agent-readable install success message: the reload hint when a
/// plugin can't hot-activate (§1.8), plus a configuration next-step so the agent
/// that ran the install offers to configure it instead of leaving knobs unset.
/// `base` already says "Installed plugin '<id>' …", so we append only the
/// continuation sentence — never restate "Installed <id>" (m5).
fn install_message(base: &str, id: &str, reload_required: bool) -> String {
    let mut msg = base.to_string();
    if reload_required {
        msg.push_str(" — reload Domios to activate");
    }
    msg.push_str(&format!(
        ". To configure it: run `domios plugin get {id}` to see options, \
         ask the user what they want, then use `domios plugin config {id} --set key=value` \
         for non-secret fields. For secret fields, pipe the value to \
         `domios plugin config {id} --secret FIELD`; never put the value in command arguments."
    ));
    msg
}

pub(super) fn remove_installed(
    id: &str,
    force: bool,
    remove_data: bool,
) -> Result<serde_json::Value, String> {
    let id = PluginId::parse(id.to_string())?;
    let id_str = id.as_str();
    if is_reserved_system_id(id_str) && !force {
        return Err(format!(
            "'{id_str}' is a system plugin id; pass --force to remove its user-installed folder"
        ));
    }
    if remove_data && is_reserved_data_id(id_str) {
        return Err(format!("'{id_str}' is a reserved plugin data id"));
    }
    let dir = plugin_dir(&id);
    ensure_plugin_path_inside(&dir)?;
    if !dir.exists() {
        return Err(format!("plugin '{id}' is not installed"));
    }
    let data_dirs = if remove_data {
        removable_data_paths(id_str, &dir)?
    } else {
        Vec::new()
    };
    let before = manifest_version(&dir).ok().flatten();
    let result = fs::remove_dir_all(&dir).map_err(|e| format!("remove {}: {e}", dir.display()));
    audit_plugin_result("remove", Some(id_str), None, before, None, &result);
    result?;
    for data_dir in data_dirs {
        if data_dir.exists() {
            fs::remove_dir_all(&data_dir)
                .map_err(|e| format!("remove data {}: {e}", data_dir.display()))?;
        }
    }
    Ok(serde_json::json!({
        "ok": true,
        "message": format!("Removed plugin '{}'", id_str),
    }))
}

fn is_reserved_data_id(id: &str) -> bool {
    matches!(id, "plugins" | "channels" | "bin" | "logs")
}

fn removable_data_paths(id: &str, plugin_dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut paths = vec![safe_data_path(&data_root().join(id))?];
    let manifest = read_plugin_manifest(plugin_dir)?;
    for raw in manifest.data_paths {
        paths.push(safe_data_path(&expand_home(&raw)?)?);
    }
    paths.sort();
    paths.dedup();
    Ok(paths)
}

fn expand_home(raw: &str) -> Result<PathBuf, String> {
    if raw == "~" {
        return Ok(data_home());
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return Ok(data_home().join(rest));
    }
    Ok(PathBuf::from(raw))
}

fn data_home() -> PathBuf {
    if std::env::var_os("CODETERM_DATA_DIR").is_some() {
        data_root()
    } else {
        dirs::home_dir().unwrap_or_else(data_root)
    }
}

fn safe_data_path(path: &Path) -> Result<PathBuf, String> {
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(format!(
            "plugin data path contains parent segment: {}",
            path.display()
        ));
    }
    let canonical = canonicalize_existing_or_parent(path)?;
    let home = data_home()
        .canonicalize()
        .map_err(|e| format!("canonicalize home {}: {e}", data_home().display()))?;
    if !canonical.starts_with(&home) {
        return Err(format!(
            "plugin data path is outside home: {}",
            canonical.display()
        ));
    }
    Ok(canonical)
}

fn canonicalize_existing_or_parent(path: &Path) -> Result<PathBuf, String> {
    if path.exists() {
        return path
            .canonicalize()
            .map_err(|e| format!("canonicalize plugin data path {}: {e}", path.display()));
    }
    let parent = path.parent().ok_or_else(|| {
        format!(
            "plugin data path has no parent to canonicalize: {}",
            path.display()
        )
    })?;
    let name = path.file_name().ok_or_else(|| {
        format!(
            "plugin data path has no file name to canonicalize: {}",
            path.display()
        )
    })?;
    let parent = parent.canonicalize().map_err(|e| {
        format!(
            "canonicalize plugin data path parent {}: {e}",
            parent.display()
        )
    })?;
    Ok(parent.join(name))
}
pub(super) fn compute_plugin_bundle_digest(dir: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};

    let root = absolutize(dir)?;
    if !root.is_dir() {
        return Err(format!("{} is not a directory", root.display()));
    }
    let mut files = Vec::new();
    if let Some(rules) = codeterm_util::plugin_runtime_files::runtime_file_rules(&root)
        .map_err(|e| format!("read runtime-files.txt in {}: {e}", root.display()))?
    {
        collect_runtime_bundle_files(&root, &root, &rules, &mut files)?;
    } else {
        collect_filtered_bundle_files(&root, &root, &mut files)?;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut hasher = Sha256::new();
    for (rel, full_path) in files {
        let bytes =
            fs::read(&full_path).map_err(|e| format!("read {}: {e}", full_path.display()))?;
        hasher.update((rel.len() as u64).to_le_bytes());
        hasher.update(rel.as_bytes());
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn collect_runtime_bundle_files(
    root: &Path,
    dir: &Path,
    rules: &[String],
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if name.starts_with('.')
            || matches!(name.as_ref(), "target" | "Thumbs.db" | "desktop.ini")
            || (name == "node_modules"
                && !codeterm_util::plugin_runtime_files::runtime_directory_explicit(
                    &relative, rules,
                ))
        {
            continue;
        }
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            return Err(format!(
                "symlink not allowed in plugin bundle: {}",
                path.display()
            ));
        }
        if ft.is_dir() {
            collect_runtime_bundle_files(root, &path, rules, out)?;
        } else if ft.is_file()
            && codeterm_util::plugin_runtime_files::runtime_file_allowed(&relative, rules)
        {
            out.push((relative, path));
        }
    }
    Ok(())
}

fn collect_filtered_bundle_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if should_skip(&name)
            || (dir == root
                && matches!(
                    name.as_ref(),
                    ".codeterm-install.json" | "config.yaml" | "grants.yaml" | "state.json"
                ))
        {
            continue;
        }
        let path = entry.path();
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            return Err(format!(
                "symlink not allowed in plugin bundle: {}",
                path.display()
            ));
        }
        if ft.is_dir() {
            collect_filtered_bundle_files(root, &path, out)?;
        } else if ft.is_file() {
            let relative = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((relative, path));
        }
    }
    Ok(())
}

pub(super) fn install_from_dir(
    source: &Path,
    id: &str,
    record: Option<&InstallRecord>,
) -> Result<(), String> {
    install_from_dir_verified(
        source,
        id,
        record,
        None,
        StagedInstallProvenance::ThirdParty,
    )
}

pub(super) fn install_from_dir_with_provenance(
    source: &Path,
    id: &str,
    record: Option<&InstallRecord>,
    provenance: StagedInstallProvenance,
) -> Result<(), String> {
    install_from_dir_verified(source, id, record, None, provenance)
}

fn install_from_dir_verified(
    source: &Path,
    id: &str,
    record: Option<&InstallRecord>,
    expected_digest: Option<&str>,
    provenance: StagedInstallProvenance,
) -> Result<(), String> {
    let parsed_id = PluginId::parse(id.to_string())?;
    let official = provenance == StagedInstallProvenance::OfficialChannel
        && record.is_some_and(|r| {
            matches!(&r.source, InstallSource::SystemChannel { channel, .. } if channel == SYSTEM_CHANNEL_NAME)
        });
    if is_reserved_system_id(id) && !official {
        return Err(format!(
            "plugin id '{id}' is reserved for the official system channel"
        ));
    }
    if !source.join("plugin.json").exists() {
        return Err(format!("{} has no plugin.json", source.display()));
    }
    let dest = plugin_dir(&parsed_id);
    ensure_plugin_path_inside(&dest)?;
    let tmp = super::staging::path_for(&dest, "tmp-install");
    ensure_plugin_path_inside(&tmp)?;
    if tmp.exists() {
        fs::remove_dir_all(&tmp).map_err(|e| format!("clear {}: {e}", tmp.display()))?;
    }
    super::staging::with_cleanup(&tmp, || {
        stage_and_activate(source, id, record, &dest, &tmp, expected_digest, provenance)
    })
}

fn stage_and_activate(
    source: &Path,
    id: &str,
    record: Option<&InstallRecord>,
    dest: &Path,
    tmp: &Path,
    expected_digest: Option<&str>,
    provenance: StagedInstallProvenance,
) -> Result<(), String> {
    if source.join("runtime-files.txt").is_file() {
        codeterm_util::plugin_runtime_files::copy_runtime_bundle(source, tmp)
            .map_err(|e| e.to_string())?;
    } else {
        copy_dir_filtered(source, tmp)?;
    }
    let manifest_path = tmp.join("plugin.json");
    let manifest_text = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("read {}: {e}", manifest_path.display()))?;
    let mut manifest: serde_json::Value =
        serde_json::from_str(&manifest_text).map_err(|e| format!("parse plugin.json: {e}"))?;
    if manifest["id"].as_str() != Some(id) {
        manifest["id"] = serde_json::Value::String(id.to_string());
        fs::write(
            &manifest_path,
            serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("write {}: {e}", manifest_path.display()))?;
    }
    if let Some(expected) = expected_digest {
        let actual = compute_plugin_bundle_digest(tmp)?;
        if actual != expected {
            return Err(format!(
                "plugin '{id}' staged bundle digest mismatch (expected {expected}, got {actual}); channel cache changed during install"
            ));
        }
    }
    super::lifecycle::verify_staged(id, tmp, provenance)?;
    if let Some(record) = record {
        let body = serde_json::to_string_pretty(record).map_err(|e| e.to_string())?;
        fs::write(tmp.join(".codeterm-install.json"), body).map_err(|e| e.to_string())?;
    }
    carry_user_config(dest, tmp)?;
    for name in ["config.yaml", "grants.yaml", "state.json"] {
        codeterm_util::private_file::restrict_if_present(&tmp.join(name))
            .map_err(|error| format!("protect staged plugin state: {error}"))?;
    }
    super::lifecycle::activate(id, tmp, dest)
}

pub(super) fn copy_dir_filtered(source: &Path, dest: &Path) -> Result<(), String> {
    let source = absolutize(source)?;
    if !source.is_dir() {
        return Err(format!("{} is not a directory", source.display()));
    }
    fs::create_dir_all(dest).map_err(|e| format!("mkdir {}: {e}", dest.display()))?;
    copy_dir_inner(&source, dest, &source)
}

pub(super) fn copy_dir_inner(source: &Path, dest: &Path, root: &Path) -> Result<(), String> {
    for entry in fs::read_dir(source).map_err(|e| format!("read_dir {}: {e}", source.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if should_skip(&name) {
            continue;
        }
        let rel = path.strip_prefix(root).map_err(|e| e.to_string())?;
        let out = dest.join(rel);
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            fs::create_dir_all(&out).map_err(|e| format!("mkdir {}: {e}", out.display()))?;
            copy_dir_inner(&path, dest, root)?;
        } else if ft.is_file() {
            if let Some(parent) = out.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
            }
            fs::copy(&path, &out).map_err(|e| format!("copy {}: {e}", path.display()))?;
        }
    }
    Ok(())
}

pub(super) fn should_skip(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | ".DS_Store" | "Thumbs.db" | "desktop.ini"
    )
}

/// A missing file is named by kind, not by the platform's localized OS error text.
fn read_manifest_file(dir: &Path, file: &str) -> Result<String, String> {
    let path = dir.join(file);
    fs::read_to_string(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("{file} not found in {}", dir.display())
        } else {
            format!("read {}: {e}", path.display())
        }
    })
}

pub(super) fn read_plugin_manifest(dir: &Path) -> Result<PluginManifest, String> {
    let text = read_manifest_file(dir, "plugin.json")?;
    serde_json::from_str(&text).map_err(|e| format!("parse plugin.json: {e}"))
}

pub(super) fn read_channel_manifest(dir: &Path) -> Result<ChannelManifest, String> {
    let text = read_manifest_file(dir, "channel.json")?;
    serde_json::from_str(&text).map_err(|e| format!("parse channel.json: {e}"))
}

pub(super) fn manifest_id(dir: &Path) -> Result<String, String> {
    Ok(read_plugin_manifest(dir)?.id)
}

pub(super) fn manifest_version(dir: &Path) -> Result<Option<String>, String> {
    Ok(read_plugin_manifest(dir)?.version)
}

/// Whether the installed plugin declares `requiresReload` (§1.8). Best-effort:
/// a missing/unparseable manifest reads as `false`.
pub(super) fn manifest_requires_reload(dir: &Path) -> bool {
    read_plugin_manifest(dir)
        .map(|m| m.requires_reload)
        .unwrap_or(false)
}

pub(super) fn manifest_hash(dir: &Path) -> Result<String, String> {
    let path = dir.join("plugin.json");
    let bytes = fs::read(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("parse {}: {e}", path.display()))?;
    let canonical = canonicalize_manifest(manifest);
    let canonical_bytes = serde_json::to_vec(&canonical).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", Sha256::digest(canonical_bytes)))
}

fn canonicalize_manifest(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(object) => {
            let mut entries: Vec<_> = object.into_iter().collect();
            entries.sort_unstable_by(|left, right| left.0.cmp(&right.0));
            let mut canonical = serde_json::Map::new();
            for (key, value) in entries {
                canonical.insert(key, canonicalize_manifest(value));
            }
            serde_json::Value::Object(canonical)
        }
        serde_json::Value::Array(values) => {
            serde_json::Value::Array(values.into_iter().map(canonicalize_manifest).collect())
        }
        value => value,
    }
}

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use codeterm_types::specialization::{
    has_specialization_extension, is_harness, is_specialization_id, is_windows_reserved_name,
    parse_specialization_text, SpecializationProfile, MAX_SPECIALIZATION_FILE_BYTES,
};
use serde::{Deserialize, Serialize};

pub const MAX_PLUGIN_SPECIALIZATIONS: usize = 16;
const MAX_REL_PATH_LEN: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PluginSpecializationManifest {
    pub id: String,
    pub harness: String,
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedPluginVerb {
    pub plugin: String,
    pub verb: String,
    pub usage: String,
    pub read_only: bool,
}

/// Read-only host-validated descriptor for a harness specialization contributed by a plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSpecializationDescriptor {
    pub plugin_id: String,
    pub plugin_version: String,
    pub source: String,
    pub profile: SpecializationProfile,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugin_verbs: Vec<VerifiedPluginVerb>,
    pub agent_commands_granted: bool,
}

fn validate_confined_specialization_path(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > MAX_REL_PATH_LEN
        || raw.starts_with('/')
        || raw.ends_with('/')
        || raw.contains(['\\', ':', '\0'])
        || raw.chars().any(char::is_control)
        || Path::new(raw).is_absolute()
    {
        return Err(
            "plugin specialization file must be a relative path confined inside the plugin directory"
                .into(),
        );
    }
    for segment in raw.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err("plugin specialization file contains a forbidden path segment".into());
        }
    }
    if !has_specialization_extension(raw) {
        return Err("plugin specialization file must end with .json, .yaml, or .yml".into());
    }
    Ok(raw.to_string())
}

/// Syntactic validation run during `PluginManifest::from_json_str`.
pub(super) fn validate_manifest_specializations(
    specializations: &mut [PluginSpecializationManifest],
) -> Result<(), String> {
    if specializations.len() > MAX_PLUGIN_SPECIALIZATIONS {
        return Err(format!(
            "plugin may declare at most {MAX_PLUGIN_SPECIALIZATIONS} specializations"
        ));
    }
    let mut seen_ids = HashSet::with_capacity(specializations.len());
    for spec in specializations.iter_mut() {
        if !is_specialization_id(&spec.id) {
            return Err(format!(
                "invalid plugin specialization id '{}': must match ^[a-z0-9][a-z0-9_-]{{0,63}}$",
                spec.id
            ));
        }
        if !is_harness(&spec.harness) {
            return Err(format!(
                "invalid plugin specialization harness '{}'",
                spec.harness
            ));
        }
        if !seen_ids.insert((spec.harness.clone(), spec.id.clone())) {
            return Err(format!(
                "duplicate plugin specialization '{}:{}'",
                spec.harness, spec.id
            ));
        }
        spec.file = validate_confined_specialization_path(&spec.file)?;
    }
    Ok(())
}

fn declared_verb_map(
    agent_verbs: &[String],
    read_only_verbs: &[String],
) -> BTreeMap<String, (String, bool)> {
    let mut verbs = BTreeMap::new();
    for usage in agent_verbs {
        let Some(name) = usage.split_whitespace().next() else {
            continue;
        };
        let read_only = read_only_verbs.iter().any(|entry| entry == name);
        verbs
            .entry(name.to_string())
            .or_insert_with(|| (usage.clone(), read_only));
    }
    verbs
}

fn check_no_symlinks(bundle_dir: &Path, relative: &str) -> Result<(), String> {
    let mut cursor = bundle_dir.to_path_buf();
    for segment in relative.split('/') {
        cursor.push(segment);
        let meta = std::fs::symlink_metadata(&cursor).map_err(|error| {
            format!(
                "plugin specialization file '{relative}' could not be stat'd at '{segment}': {error}"
            )
        })?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "plugin specialization file '{relative}' traverses a symlink at '{segment}'"
            ));
        }
    }
    Ok(())
}

/// Resolve, confine, and strictly validate every declared plugin-contributed specialization file.
/// Grants zero new filesystem, subprocess, or network permissions.
pub(super) fn resolve_manifest_specializations(
    bundle_dir: &Path,
    plugin_id: &str,
    plugin_version: &str,
    permissions_agent_commands: bool,
    agent_verbs: &[String],
    agent_read_only_verbs: &[String],
    specializations: &[PluginSpecializationManifest],
) -> Result<Vec<PluginSpecializationDescriptor>, String> {
    if specializations.is_empty() {
        return Ok(Vec::new());
    }
    let canonical_root = bundle_dir.canonicalize().map_err(|error| {
        format!(
            "plugin '{plugin_id}' root directory {} is unreadable: {error}",
            bundle_dir.display()
        )
    })?;
    let declared_verbs = declared_verb_map(agent_verbs, agent_read_only_verbs);
    let source = format!("plugin:{plugin_id}");
    let mut resolved = Vec::with_capacity(specializations.len());
    for spec in specializations {
        check_no_symlinks(bundle_dir, &spec.file)?;
        let candidate = canonical_root.join(&spec.file);
        let canonical_file = candidate.canonicalize().map_err(|error| {
            format!(
                "plugin specialization '{}' file '{}' could not be resolved: {error}",
                spec.id, spec.file
            )
        })?;
        if !canonical_file.starts_with(&canonical_root) || canonical_file == canonical_root {
            return Err(format!(
                "plugin specialization '{}' file '{}' escapes the plugin directory",
                spec.id, spec.file
            ));
        }
        let metadata = std::fs::symlink_metadata(&canonical_file).map_err(|error| {
            format!(
                "plugin specialization '{}' file '{}' metadata failed: {error}",
                spec.id, spec.file
            )
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(format!(
                "plugin specialization '{}' file '{}' must be a regular file",
                spec.id, spec.file
            ));
        }
        if metadata.len() > MAX_SPECIALIZATION_FILE_BYTES as u64 {
            return Err(format!(
                "plugin specialization '{}' file '{}' exceeds {MAX_SPECIALIZATION_FILE_BYTES} bytes",
                spec.id, spec.file
            ));
        }
        let bytes = std::fs::read(&canonical_file).map_err(|error| {
            format!(
                "plugin specialization '{}' file '{}' could not be read: {error}",
                spec.id, spec.file
            )
        })?;
        if bytes.len() > MAX_SPECIALIZATION_FILE_BYTES {
            return Err(format!(
                "plugin specialization '{}' file '{}' exceeds {MAX_SPECIALIZATION_FILE_BYTES} bytes",
                spec.id, spec.file
            ));
        }
        let text = String::from_utf8(bytes).map_err(|_| {
            format!(
                "plugin specialization '{}' file '{}' must be valid UTF-8",
                spec.id, spec.file
            )
        })?;
        let profile = parse_specialization_text(&spec.file, &text)?;
        if profile.id != spec.id {
            return Err(format!(
                "plugin specialization '{}' file '{}' declares id '{}'",
                spec.id, spec.file, profile.id
            ));
        }
        if profile.harness != spec.harness {
            return Err(format!(
                "plugin specialization '{}' file '{}' declares harness '{}', expected '{}'",
                spec.id, spec.file, profile.harness, spec.harness
            ));
        }
        let mut verified_verbs = Vec::new();
        for (target_plugin, verb) in profile.referenced_plugin_verbs() {
            if target_plugin != plugin_id {
                return Err(format!(
                    "plugin specialization '{}' may reference only its own plugin '{}' verbs, not '{}'",
                    spec.id, plugin_id, target_plugin
                ));
            }
            if !permissions_agent_commands {
                return Err(format!(
                    "plugin specialization '{}' references agentVerb '{verb}' but plugin '{plugin_id}' does not declare permissions.agent_commands",
                    spec.id
                ));
            }
            let Some((usage, read_only)) = declared_verbs.get(verb) else {
                return Err(format!(
                    "plugin specialization '{}' references undeclared agentVerb '{verb}' on plugin '{plugin_id}'",
                    spec.id
                ));
            };
            verified_verbs.push(VerifiedPluginVerb {
                plugin: plugin_id.to_string(),
                verb: verb.to_string(),
                usage: usage.clone(),
                read_only: *read_only,
            });
        }
        resolved.push(PluginSpecializationDescriptor {
            plugin_id: plugin_id.to_string(),
            plugin_version: plugin_version.to_string(),
            source: source.clone(),
            profile,
            plugin_verbs: verified_verbs,
            // Manifest load stays fail-closed; runtime registration stamps the live grant state.
            agent_commands_granted: false,
        });
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests;

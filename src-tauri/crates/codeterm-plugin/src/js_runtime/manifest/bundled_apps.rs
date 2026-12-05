use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};

use codeterm_types::workspace_app::{self, AppCliSpec, AppEmbedSpec, CoreAppAudience};
use serde::{Deserialize, Serialize};

pub const MAX_BUNDLED_APPS: usize = 16;
const MAX_SLUG_LEN: usize = 64;
const MAX_TITLE_LEN: usize = 160;
const MAX_DESC_LEN: usize = 240;
const MAX_ICON_LEN: usize = 32;
const MAX_REL_PATH_LEN: usize = 256;
const MAX_OPEN_HANDLES: usize = 32;
const MAX_HANDLE_LEN: usize = 64;
const MAX_BACKEND_CMD_LEN: usize = 512;
const MAX_BACKEND_ARGS: usize = 64;
const MAX_BACKEND_ARG_LEN: usize = 1024;
const MAX_BACKEND_MOUNT_LEN: usize = 64;
const MAX_BACKEND_HEALTH_LEN: usize = 128;
const MAX_BACKEND_ENV_ENTRIES: usize = 32;
const MAX_BACKEND_ENV_KEY_LEN: usize = 64;
const MAX_BACKEND_ENV_VALUE_LEN: usize = 4096;
const MAX_BACKEND_CWD_LEN: usize = 512;
const MAX_BACKEND_STARTUP_TIMEOUT_MS: u64 = 30_000;

const FORBIDDEN_BACKEND_ENV_VARS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "PATH",
];

fn default_bundled_app_entry() -> String {
    "index.html".to_string()
}

fn default_revision() -> u64 {
    1
}

fn default_backend_mount() -> String {
    "/api".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PluginBundledAppBackendSpec {
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_backend_mount")]
    pub mount: String,
    #[serde(
        default,
        alias = "health_path",
        skip_serializing_if = "Option::is_none"
    )]
    pub health_path: Option<String>,
    #[serde(
        default,
        alias = "startup_timeout_ms",
        skip_serializing_if = "Option::is_none"
    )]
    pub startup_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PluginBundledAppManifest {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub dir: String,
    #[serde(default = "default_bundled_app_entry")]
    pub entry: String,
    #[serde(default, alias = "open_handles", skip_serializing_if = "Vec::is_empty")]
    pub open_handles: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub embeds: Vec<AppEmbedSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    #[serde(default = "default_revision")]
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<PluginBundledAppBackendSpec>,
}

/// Validated, filesystem-resolved descriptor for one Workspace App bundled with a plugin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginBundledAppDescriptor {
    pub plugin_id: String,
    pub plugin_display_name: String,
    /// The bundling plugin's version; a bundled-app fork records it as its upstream identity.
    pub plugin_version: String,
    pub slug: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub dir: PathBuf,
    pub entry: String,
    pub open_handles: Vec<String>,
    pub opens: Vec<String>,
    pub backend: Option<PluginBundledAppBackendSpec>,
    pub when: Vec<String>,
    pub cli: Option<AppCliSpec>,
    pub skill: Option<String>,
    pub embeds: Vec<AppEmbedSpec>,
    pub audience: Option<CoreAppAudience>,
    pub revision: u64,
    pub content_revision: u64,
    pub official_channel: bool,
}

fn is_windows_reserved_name(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or(name);
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn validate_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() || slug.len() > MAX_SLUG_LEN {
        return Err(
            "bundled app slug must be 1..=64 lowercase alphanumeric or hyphen characters".into(),
        );
    }
    let bytes = slug.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err("bundled app slug must start with a lowercase letter or digit".into());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err(
            "bundled app slug may contain only lowercase letters, digits, and hyphens".into(),
        );
    }
    if is_windows_reserved_name(slug) {
        return Err(format!(
            "bundled app slug '{slug}' is a reserved device name"
        ));
    }
    Ok(())
}

fn validate_title(title: &str) -> Result<String, String> {
    let trimmed = title.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TITLE_LEN || trimmed.chars().any(char::is_control)
    {
        return Err("bundled app title must be 1..=160 non-control characters".into());
    }
    Ok(trimmed.to_string())
}

fn validate_description(description: &str) -> Result<String, String> {
    let trimmed = description.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_DESC_LEN
        || trimmed.chars().any(char::is_control)
    {
        return Err("bundled app description must be 1..=240 non-control characters".into());
    }
    Ok(trimmed.to_string())
}

fn validate_icon(icon: &str) -> Result<String, String> {
    let normalized = icon.trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_ICON_LEN
        || (!bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit())
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'_' | b'-'))
    {
        return Err("bundled app icon must match ^[a-z0-9][a-z0-9_-]{0,31}$".into());
    }
    Ok(normalized)
}

fn validate_confined_rel_path(raw: &str, label: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > MAX_REL_PATH_LEN
        || raw.starts_with('/')
        || raw.ends_with('/')
        || raw.contains(['\\', ':', '\0'])
        || raw.chars().any(char::is_control)
        || Path::new(raw).is_absolute()
    {
        return Err(format!(
            "bundled app {label} must be a relative path confined inside the plugin directory"
        ));
    }
    for segment in raw.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(format!(
                "bundled app {label} contains a forbidden path segment"
            ));
        }
    }
    Ok(raw.to_string())
}

fn is_valid_concrete_handle(handle: &str) -> bool {
    let bytes = handle.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_HANDLE_LEN {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'_' | b'.' | b'-'))
}

fn validate_open_handles(handles: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(handles.len().min(MAX_OPEN_HANDLES));
    for raw in handles {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized != "*" && !is_valid_concrete_handle(&normalized) {
            return Err(format!(
                "invalid bundled app open handle '{raw}': must be '*' or match ^[a-z0-9][a-z0-9_.-]{{0,63}}$"
            ));
        }
        if !out.contains(&normalized) {
            if out.len() >= MAX_OPEN_HANDLES {
                return Err(format!(
                    "bundled app may declare at most {MAX_OPEN_HANDLES} open handles"
                ));
            }
            out.push(normalized);
        }
    }
    Ok(out)
}

fn validate_opens(kinds: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(kinds.len().min(MAX_OPEN_HANDLES));
    for raw in kinds {
        let normalized = raw.trim().to_ascii_lowercase();
        if !is_valid_concrete_handle(&normalized) {
            return Err(format!(
                "invalid bundled app opens kind '{raw}': must match ^[a-z0-9][a-z0-9_.-]{{0,63}}$"
            ));
        }
        if !out.contains(&normalized) {
            if out.len() >= MAX_OPEN_HANDLES {
                return Err(format!(
                    "bundled app may declare at most {MAX_OPEN_HANDLES} opens object kinds"
                ));
            }
            out.push(normalized);
        }
    }
    Ok(out)
}

fn is_valid_env_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_BACKEND_ENV_KEY_LEN {
        return false;
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn validate_backend_mount(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > MAX_BACKEND_MOUNT_LEN
        || !raw.starts_with('/')
        || raw == "/"
        || raw.contains(['?', '#', '\\', '\0'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(
            "bundled app backend mount must start with '/', not be '/', and be <= 64 chars".into(),
        );
    }
    let trimmed = raw.strip_suffix('/').unwrap_or(raw);
    if trimmed.is_empty() || trimmed.starts_with("//") {
        return Err("bundled app backend mount must not be '/' or start with '//'".into());
    }
    for segment in trimmed.strip_prefix('/').unwrap_or("").split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("bundled app backend mount must not contain empty or dot segments".into());
        }
    }
    Ok(trimmed.to_string())
}

fn validate_backend_health_path(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.len() > MAX_BACKEND_HEALTH_LEN
        || !raw.starts_with('/')
        || raw.contains(['\\', '\0'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
        || raw.contains("..")
    {
        return Err("bundled app backend healthPath is invalid".into());
    }
    Ok(raw.to_string())
}

fn validate_backend(
    spec: &PluginBundledAppBackendSpec,
) -> Result<PluginBundledAppBackendSpec, String> {
    let command = spec.command.trim();
    if command.is_empty()
        || command.len() > MAX_BACKEND_CMD_LEN
        || command.contains('\0')
        || command.chars().any(char::is_control)
    {
        return Err("bundled app backend command must be 1..=512 non-control characters".into());
    }
    if spec.args.len() > MAX_BACKEND_ARGS {
        return Err(format!(
            "bundled app backend args may contain at most {MAX_BACKEND_ARGS} entries"
        ));
    }
    for arg in &spec.args {
        if arg.len() > MAX_BACKEND_ARG_LEN || arg.contains('\0') {
            return Err("bundled app backend arg exceeds limit or contains NUL".into());
        }
    }
    let mount = validate_backend_mount(&spec.mount)?;
    let health_path = match spec.health_path.as_deref() {
        Some(path) if !path.is_empty() => Some(validate_backend_health_path(path)?),
        Some(_) => return Err("bundled app backend healthPath must not be blank".into()),
        None => None,
    };
    if let Some(ms) = spec.startup_timeout_ms {
        if ms == 0 || ms > MAX_BACKEND_STARTUP_TIMEOUT_MS {
            return Err(format!(
                "bundled app backend startupTimeoutMs must be 1..={MAX_BACKEND_STARTUP_TIMEOUT_MS}"
            ));
        }
    }
    if spec.env.len() > MAX_BACKEND_ENV_ENTRIES {
        return Err(format!(
            "bundled app backend env may contain at most {MAX_BACKEND_ENV_ENTRIES} entries"
        ));
    }
    let mut env = BTreeMap::new();
    for (key, value) in &spec.env {
        if !is_valid_env_key(key) {
            return Err(format!("invalid bundled app backend env key '{key}'"));
        }
        let upper = key.to_ascii_uppercase();
        if FORBIDDEN_BACKEND_ENV_VARS.contains(&upper.as_str()) {
            return Err(format!(
                "bundled app backend env variable '{key}' is forbidden"
            ));
        }
        if value.len() > MAX_BACKEND_ENV_VALUE_LEN || value.contains('\0') {
            return Err(format!(
                "bundled app backend env value for '{key}' is invalid"
            ));
        }
        env.insert(key.clone(), value.clone());
    }
    let cwd = match spec.cwd.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_BACKEND_CWD_LEN
                || trimmed.contains(['\\', ':', '\0'])
                || trimmed.chars().any(char::is_control)
                || Path::new(trimmed).is_absolute()
                || Path::new(trimmed)
                    .components()
                    .any(|c| matches!(c, Component::ParentDir))
            {
                return Err("bundled app backend cwd must be a relative path without '..'".into());
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    Ok(PluginBundledAppBackendSpec {
        command: command.to_string(),
        args: spec.args.clone(),
        cwd,
        env,
        mount,
        health_path,
        startup_timeout_ms: spec.startup_timeout_ms,
    })
}

/// Syntactic validation run during `PluginManifest::from_json_str`.
pub(super) fn validate_manifest_apps(apps: &mut [PluginBundledAppManifest]) -> Result<(), String> {
    if apps.len() > MAX_BUNDLED_APPS {
        return Err(format!(
            "plugin may declare at most {MAX_BUNDLED_APPS} bundled apps"
        ));
    }
    let mut seen_slugs = HashSet::with_capacity(apps.len());
    for app in apps.iter_mut() {
        validate_slug(&app.slug)?;
        if !seen_slugs.insert(app.slug.clone()) {
            return Err(format!("duplicate bundled app slug '{}'", app.slug));
        }
        app.title = validate_title(&app.title)?;
        app.description = validate_description(&app.description)?;
        app.icon = validate_icon(&app.icon)?;
        app.dir = validate_confined_rel_path(&app.dir, "dir")?;
        app.entry = validate_confined_rel_path(&app.entry, "entry")?;
        app.open_handles = validate_open_handles(&app.open_handles)?;
        app.opens = validate_opens(&app.opens)?;
        app.when = workspace_app::validate_when(&app.when)?;
        app.cli = app
            .cli
            .as_ref()
            .map(workspace_app::validate_cli_spec)
            .transpose()?;
        app.skill = workspace_app::validate_optional_skill(app.skill.clone())?;
        app.embeds = workspace_app::validate_embeds(&app.embeds)?;
        if app.revision == 0 {
            return Err("bundled app revision must be positive".into());
        }
        if let Some(backend) = app.backend.as_ref() {
            app.backend = Some(validate_backend(backend)?);
        }
    }
    Ok(())
}

/// Resolve and confine every bundled app's directory and entry file strictly inside `bundle_dir`.
pub(super) fn resolve_manifest_apps(
    bundle_dir: &Path,
    plugin_id: &str,
    plugin_display_name: &str,
    plugin_version: &str,
    apps: &[PluginBundledAppManifest],
) -> Result<Vec<PluginBundledAppDescriptor>, String> {
    if apps.is_empty() {
        return Ok(Vec::new());
    }
    let canonical_root = bundle_dir.canonicalize().map_err(|e| {
        format!(
            "plugin '{plugin_id}' root directory {} is unreadable: {e}",
            bundle_dir.display()
        )
    })?;
    let hash = crate::bundle_hash::hash_bundle(&canonical_root).map_err(|e| e.to_string())?;
    let content_revision = (u64::from_str_radix(&hash[..16], 16).map_err(|e| e.to_string())?
        & ((1u64 << 53) - 1))
        .max(1);
    let mut resolved = Vec::with_capacity(apps.len());
    for app in apps {
        let dir_candidate = canonical_root.join(&app.dir);
        let canonical_dir = dir_candidate.canonicalize().map_err(|e| {
            format!(
                "bundled app '{}' dir '{}' could not be resolved: {e}",
                app.slug, app.dir
            )
        })?;
        if !canonical_dir.starts_with(&canonical_root) || canonical_dir == canonical_root {
            return Err(format!(
                "bundled app '{}' dir '{}' escapes the plugin directory",
                app.slug, app.dir
            ));
        }
        if !canonical_dir.is_dir() {
            return Err(format!(
                "bundled app '{}' dir '{}' is not a directory",
                app.slug, app.dir
            ));
        }
        let entry_candidate = canonical_dir.join(&app.entry);
        let canonical_entry = entry_candidate.canonicalize().map_err(|e| {
            format!(
                "bundled app '{}' entry '{}' could not be resolved: {e}",
                app.slug, app.entry
            )
        })?;
        if !canonical_entry.starts_with(&canonical_dir) || canonical_entry == canonical_dir {
            return Err(format!(
                "bundled app '{}' entry '{}' escapes the app directory",
                app.slug, app.entry
            ));
        }
        if !canonical_entry.is_file() {
            return Err(format!(
                "bundled app '{}' entry '{}' is not a file",
                app.slug, app.entry
            ));
        }
        resolved.push(PluginBundledAppDescriptor {
            plugin_id: plugin_id.to_string(),
            plugin_display_name: plugin_display_name.to_string(),
            plugin_version: plugin_version.to_string(),
            slug: app.slug.clone(),
            title: app.title.clone(),
            description: app.description.clone(),
            icon: app.icon.clone(),
            dir: canonical_dir,
            entry: app.entry.clone(),
            open_handles: app.open_handles.clone(),
            opens: app.opens.clone(),
            backend: app.backend.clone(),
            when: app.when.clone(),
            cli: app.cli.clone(),
            skill: app.skill.clone(),
            embeds: app.embeds.clone(),
            audience: app.audience,
            revision: app.revision,
            content_revision,
            official_channel: false,
        });
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests;

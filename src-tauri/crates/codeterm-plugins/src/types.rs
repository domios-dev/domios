use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct PluginId(String);

impl PluginId {
    pub(super) fn parse(value: impl Into<String>) -> Result<Self, String> {
        let value = value.into();
        validate_identifier(&value, "plugin id")?;
        Ok(Self(value))
    }

    pub(super) fn as_str(&self) -> &str {
        &self.0
    }
    #[cfg(test)]
    pub(super) fn validated(value: &str) -> Self {
        Self::parse(value.to_string()).expect("plugin ids are validated at their boundary")
    }
}

impl std::fmt::Display for PluginId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub(crate) fn validate_identifier(value: &str, domain: &str) -> Result<(), String> {
    let bytes = value.as_bytes();
    let valid_chars = bytes.first().is_some_and(u8::is_ascii_lowercase)
        || bytes.first().is_some_and(u8::is_ascii_digit);
    let valid_tail = bytes
        .iter()
        .skip(1)
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'.' | b'_' | b'-'));
    let device_base = value.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(device_base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            device_base
                .strip_prefix(prefix)
                .is_some_and(|n| matches!(n.as_bytes(), [b'1'..=b'9']))
        });
    if value.is_empty() {
        return Err(format!("{domain} must not be empty"));
    }
    if bytes.len() > 64 {
        return Err(format!("{domain} must be at most 64 ASCII characters"));
    }
    if value.ends_with('.') || value.ends_with(' ') || value.contains("..") {
        return Err(format!(
            "{domain} must not contain '..' or end with '.' or a space"
        ));
    }
    if !valid_chars || !valid_tail {
        return Err(format!("{domain} must match [a-z0-9][a-z0-9._-]{{0,63}} with no path separators or dot-only segments"));
    }
    if reserved {
        return Err(format!("{domain} must not be a Windows device name"));
    }
    Ok(())
}

/// Canonical identifier comparison for official/protected channel names and reserved system plugin ids.
/// Strips Windows-normalized trailing dots/spaces defensively and compares ASCII case-insensitively.
pub fn canonical_identifier_eq(left: &str, right: &str) -> bool {
    fn normalize(value: &str) -> &str {
        value.trim_end_matches(['.', ' '])
    }
    normalize(left).eq_ignore_ascii_case(normalize(right))
}

/// True when `name` canonically matches an official Domios channel (`codeterm-core`, `codeterm-plugins`).
pub fn is_official_channel_name(name: &str) -> bool {
    canonical_identifier_eq(name, SYSTEM_CHANNEL_NAME)
        || canonical_identifier_eq(name, DEFAULT_PLUGIN_CHANNEL_NAME)
}

pub(super) const SYSTEM_CHANNEL_NAME: &str = "codeterm-core";
pub const OFFICIAL_PLUGIN_CHANNEL_NAME: &str = "codeterm-plugins";
pub(super) const DEFAULT_PLUGIN_CHANNEL_NAME: &str = OFFICIAL_PLUGIN_CHANNEL_NAME;
// Public release assets published only from verified plugin release tags, so every
// install reads it without a GitHub identity. Override via CODETERM_SYSTEM_PLUGIN_CHANNEL_URL.
pub(super) const DEFAULT_SYSTEM_CHANNEL_URL: &str =
    "https://github.com/domios-dev/domios/releases/download/codeterm-core-latest/codeterm-core.tar.gz";
pub(super) const DEFAULT_PLUGIN_CHANNEL_URL: &str =
    "https://github.com/domios-dev/domios-plugins.git";
include!(concat!(env!("OUT_DIR"), "/bundled_plugins.rs"));

const EMBEDDED_SYSTEM_CHANNEL_MANIFEST: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../plugins/channel.json"
));

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(super) struct ChannelRegistry {
    #[serde(default)]
    pub(super) channels: BTreeMap<String, ChannelRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct ChannelRecord {
    pub(super) name: String,
    pub(super) url: String,
    pub(super) path: String,
    pub(super) kind: ChannelKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Local,
    Git,
    Archive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct InstallRecord {
    pub(super) id: String,
    pub(super) version: Option<String>,
    pub(super) source: InstallSource,
    pub(super) installed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) last_change: Option<LastChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(rename = "PluginInstallSource")]
pub enum InstallSource {
    Dir { path: String },
    Channel { channel: String, path: String },
    SystemChannel { channel: String, path: String },
}

#[derive(Debug, Deserialize)]
pub(super) struct PluginManifest {
    pub(super) id: String,
    #[serde(default)]
    pub(super) version: Option<String>,
    #[serde(default, rename = "dataPaths")]
    pub(super) data_paths: Vec<String>,
    #[serde(default, rename = "displayName")]
    pub(super) display_name: Option<String>,
    #[serde(default, rename = "minCodeterm")]
    pub(super) min_codeterm: Option<String>,
    /// §1.8: capability can't hot-activate; install/config tell the agent to
    /// reload CodeTerm to activate.
    #[serde(default, rename = "requiresReload")]
    pub(super) requires_reload: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAppEntry {
    pub slug: String,
    pub title: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<String>,
    #[serde(default, alias = "has_backend")]
    pub has_backend: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChannelManifest {
    pub name: String,
    pub plugins: Vec<ChannelPlugin>,
    #[serde(default)]
    pub retired: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChannelPlugin {
    pub id: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub source: Option<serde_json::Value>,
    #[serde(default, rename = "minCodeterm")]
    pub min_codeterm: Option<String>,
    #[serde(default)]
    pub apps: Vec<ChannelAppEntry>,
}

#[derive(Debug, Clone)]
pub struct CachedChannelSnapshot {
    pub channel_dir: std::path::PathBuf,
    pub has_cache: bool,
    pub unreadable: bool,
    pub updated_at_ms: Option<u64>,
    pub manifest: Option<ChannelManifest>,
    pub last_refresh_failed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
#[serde(default)]
#[ts(rename = "InstalledPlugin")]
pub struct InstalledPluginRow {
    pub id: String,
    pub state: String,
    pub system: bool,
    pub removable: bool,
    #[serde(flatten)]
    pub metadata: crate::snapshot_contracts::Metadata,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub update: Option<crate::snapshot_contracts::PluginUpdate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dev: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pending_reload: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::snapshot_contracts::present_nullable"
    )]
    #[ts(optional)]
    pub install_path: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::snapshot_contracts::present_nullable"
    )]
    #[ts(optional)]
    pub install_time: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::snapshot_contracts::present_nullable"
    )]
    #[ts(optional)]
    pub manifest_hash: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::snapshot_contracts::present_nullable"
    )]
    #[ts(optional)]
    pub last_change: Option<Option<LastChange>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::snapshot_contracts::present_nullable"
    )]
    #[ts(optional)]
    pub source: Option<Option<InstallSource>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::snapshot_contracts::present_nullable"
    )]
    #[ts(optional)]
    pub load_error: Option<Option<crate::snapshot_contracts::PluginLoadError>>,
    /// Set while the bundled copy runs because this host cannot load the installed one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fallback: Option<crate::system_fallback::PluginFallback>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct LastChange {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    pub time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(rename = "PluginDiffRow")]
pub struct ChannelDiffRow {
    pub availability: super::AvailabilityItem,
    pub payload_version: Option<String>,
    pub channel: String,
    pub id: String,
    pub local_version: Option<String>,
    pub remote_version: Option<String>,
    pub local_manifest_hash: Option<String>,
    pub remote_manifest_hash: Option<String>,
    pub drift: String,
    pub compatible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(rename = "PluginChannelRecord")]
pub struct ChannelListRow {
    pub name: String,
    pub url: String,
    pub path: String,
    pub kind: ChannelKind,
    pub system: bool,
    pub removable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct PluginEvent {
    pub(super) ts: String,
    pub(super) kind: String,
    pub(super) actor: String,
    pub(super) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) plugin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) error: Option<String>,
}
struct EmbeddedSystemIds {
    plugins: Vec<String>,
    retired: Vec<String>,
}

fn embedded_system_ids() -> &'static EmbeddedSystemIds {
    static IDS: OnceLock<EmbeddedSystemIds> = OnceLock::new();
    IDS.get_or_init(|| {
        let manifest: ChannelManifest = serde_json::from_str(EMBEDDED_SYSTEM_CHANNEL_MANIFEST)
            .expect("embedded system channel manifest must parse");
        assert_eq!(manifest.name, SYSTEM_CHANNEL_NAME);

        let mut plugins: Vec<String> = manifest.plugins.into_iter().map(|p| p.id).collect();
        plugins.sort();
        let current_ids: BTreeSet<_> = plugins.iter().map(String::as_str).collect();
        assert_eq!(current_ids.len(), plugins.len());
        for id in &plugins {
            PluginId::parse(id.clone()).expect("system plugin ids must be valid");
        }

        let mut retired = manifest.retired;
        let unique_ids: BTreeSet<_> = retired.iter().map(String::as_str).collect();
        assert_eq!(unique_ids.len(), retired.len());
        for id in &retired {
            PluginId::parse(id.clone()).expect("retired system plugin ids must be valid");
            assert!(!current_ids.contains(id.as_str()));
        }
        retired.sort();
        EmbeddedSystemIds { plugins, retired }
    })
}

pub fn is_reserved_system_id(id: &str) -> bool {
    let embedded = embedded_system_ids();
    SYSTEM_PLUGIN_IDS
        .iter()
        .any(|reserved| canonical_identifier_eq(id, reserved))
        || embedded
            .plugins
            .iter()
            .any(|plugin| canonical_identifier_eq(id, plugin))
        || embedded
            .retired
            .iter()
            .any(|retired| canonical_identifier_eq(id, retired))
}

pub(super) fn retired_system_plugin_ids() -> &'static [String] {
    &embedded_system_ids().retired
}

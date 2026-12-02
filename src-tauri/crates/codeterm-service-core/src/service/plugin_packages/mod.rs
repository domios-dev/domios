pub mod format;
pub mod ops;

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::service::package_container::{
    PackageError, PACKAGE_FORMAT_VERSION, PACKAGE_MAX_ARCHIVE_BYTES, PACKAGE_MAX_UPLOAD_BODY_BYTES,
    PACKAGE_SKILL_FILE,
};
use crate::service::workspace_apps::DomappImportConsent;

pub const DOMPL_FORMAT_VERSION: &str = PACKAGE_FORMAT_VERSION;
pub const DOMPL_SKILL_FILE: &str = PACKAGE_SKILL_FILE;
pub const DOMPL_MAX_ARCHIVE_BYTES: usize = PACKAGE_MAX_ARCHIVE_BYTES;
pub const DOMPL_MAX_UPLOAD_BODY_BYTES: usize = PACKAGE_MAX_UPLOAD_BODY_BYTES;

/// Plugin-specific metadata stored inside `manifest.json#meta` of a `domios.package/1` (`kind: "plugin"`) archive.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginPackageMeta {
    pub id: String,
    pub version: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_codeterm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_api: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bundled_apps: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DomplPackage {
    pub format: String,
    pub meta: PluginPackageMeta,
    pub content_hash: String,
    pub exported_by: String,
    /// Relative paths inside `files/` (without the `files/` prefix), sorted by path.
    pub files: Vec<(String, Vec<u8>)>,
    /// Optional root `SKILL.md` bytes carried alongside `files/`.
    pub skill_md: Option<Vec<u8>>,
    /// SHA-256 of the raw `.dompl` archive bytes (`sha256:<hex>`).
    pub file_hash: String,
    pub total_bytes: u64,
}

#[derive(Clone, Debug)]
pub struct PluginPackageExportedBytes {
    pub meta: PluginPackageMeta,
    pub content_hash: String,
    pub exported_by: String,
    pub filename: String,
    pub bytes: Vec<u8>,
    pub file_hash: String,
    pub file_count: usize,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct PluginPackageExportRequest {
    pub id: String,
    #[serde(default)]
    pub out: Option<String>,
    #[serde(default)]
    pub inline_base64: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PluginPackageExportResponse {
    pub id: String,
    pub version: String,
    pub filename: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub content_hash: String,
    pub file_hash: String,
    pub exported_by: String,
    pub size_bytes: usize,
    pub file_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_base64: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginPermissionSummary {
    /// One of `network`, `secrets`, `receivers`, `agent_runtime`, `host_io`.
    pub category: String,
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub details: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginBundledAppPreview {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub entry: String,
    pub has_backend: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_command: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginPackageImportPreview {
    pub format: String,
    pub id: String,
    pub version: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_api: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_codeterm: Option<String>,
    pub host_version: String,
    pub compatible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility_error: Option<String>,
    pub already_installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    pub requires_reload: bool,
    pub unsigned: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_verbs: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sensitive_permissions: Vec<PluginPermissionSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bundled_apps: Vec<PluginBundledAppPreview>,
    pub content_hash: String,
    pub file_hash: String,
    pub exported_by: String,
    pub file_count: usize,
    pub total_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    pub consent: DomappImportConsent,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct PluginPackageImportRequest {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub archive_base64: Option<String>,
    #[serde(default)]
    pub decision_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PluginPackageImportResponse {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub path: String,
    pub content_hash: String,
    pub file_hash: String,
    pub exported_by: String,
    pub reload_required: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bundled_apps: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_verbs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PluginPackageError {
    ConsentRequired {
        reasons: Vec<String>,
        message: String,
    },
    InvalidPackage(String),
    PayloadTooLarge(String),
    Forbidden(String),
    NotFound(String),
    BadRequest(String),
    Internal(String),
}

impl fmt::Display for PluginPackageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ConsentRequired { message, .. }
            | Self::InvalidPackage(message)
            | Self::PayloadTooLarge(message)
            | Self::Forbidden(message)
            | Self::NotFound(message)
            | Self::BadRequest(message)
            | Self::Internal(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for PluginPackageError {}

impl From<PackageError> for PluginPackageError {
    fn from(error: PackageError) -> Self {
        match error {
            PackageError::InvalidPackage(msg) => Self::InvalidPackage(msg),
            PackageError::PayloadTooLarge(msg) => Self::PayloadTooLarge(msg),
            PackageError::BadRequest(msg) => Self::BadRequest(msg),
            PackageError::NotFound(msg) => Self::NotFound(msg),
            PackageError::Forbidden(msg) => Self::Forbidden(msg),
            PackageError::Internal(msg) => Self::Internal(msg),
        }
    }
}

#[cfg(test)]
mod tests;

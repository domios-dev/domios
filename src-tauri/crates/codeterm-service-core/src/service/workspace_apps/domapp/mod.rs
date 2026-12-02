pub mod format;
pub mod ops;

use serde::{Deserialize, Serialize};

use super::types::{
    ActiveAppInstance, AppBackendSpec, AppCliSpec, AppForkProvenance, AppScope, CoreAppAudience,
    SavedWorkspaceApp,
};
use crate::service::team_template_payload::AppSetupSpec;

pub const DOMAPP_FORMAT_VERSION: &str = "domios.domapp/1";
pub const DOMAPP_MANIFEST_FILE: &str = "domapp.json";
pub const DOMAPP_SKILL_FILE: &str = "SKILL.md";
pub const DOMAPP_APP_PREFIX: &str = "app/";
/// 50 MiB unpacked app files + 1 MiB envelope headroom.
pub const DOMAPP_MAX_ARCHIVE_BYTES: usize = 51 * 1024 * 1024;
/// Base64 JSON upload envelope cap (~51 MiB * 4/3 + 1 MiB).
pub const DOMAPP_MAX_UPLOAD_BODY_BYTES: usize = 70 * 1024 * 1024;

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DomappSecretAsk {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default = "default_true")]
    pub required: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DomappManifest {
    pub format: String,
    pub slug: String,
    pub title: String,
    pub icon: String,
    pub description: String,
    pub protocol_version: u32,
    pub entry: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub open_handles: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<AppBackendSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<AppSetupSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<DomappSecretAsk>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AppForkProvenance>,
    pub content_hash: String,
    pub exported_by: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DomappPackage {
    pub manifest: DomappManifest,
    /// Relative paths inside `app/` (without the `app/` prefix), sorted by path.
    pub files: Vec<(String, Vec<u8>)>,
    /// Optional root `SKILL.md` bytes carried alongside `app/`.
    pub skill_md: Option<Vec<u8>>,
    /// SHA-256 of the raw `.domapp` archive bytes (`sha256:<hex>`).
    pub file_hash: String,
    pub total_bytes: u64,
}

#[derive(Clone, Debug)]
pub struct DomappExportedBytes {
    pub manifest: DomappManifest,
    pub filename: String,
    pub bytes: Vec<u8>,
    pub file_hash: String,
    pub file_count: usize,
    pub secrets_stripped: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct DomappExportRequest {
    pub slug: String,
    #[serde(default)]
    pub out: Option<String>,
    #[serde(default)]
    pub inline_base64: bool,
    #[serde(default)]
    pub workspace_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomappExportResponse {
    pub slug: String,
    pub filename: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub content_hash: String,
    pub file_hash: String,
    pub exported_by: String,
    pub size_bytes: usize,
    pub file_count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets_stripped: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AppForkProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_base64: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DomappImportConsent {
    pub required: bool,
    pub accepted: bool,
    pub reasons: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DomappImportPreview {
    pub format: String,
    pub slug: String,
    pub resolved_slug: String,
    pub slug_collision: bool,
    pub title: String,
    pub icon: String,
    pub description: String,
    pub protocol_version: u32,
    pub entry: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub open_handles: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<AppCliSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<CoreAppAudience>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<AppForkProvenance>,
    pub content_hash: String,
    pub file_hash: String,
    pub exported_by: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub has_skill_md: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_md_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<AppSetupSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<AppBackendSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<DomappSecretAsk>,
    pub consent: DomappImportConsent,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct DomappImportRequest {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub archive_base64: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub scope: Option<AppScope>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub launch: bool,
    #[serde(default)]
    pub decision_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DomappImportResponse {
    pub saved_app: SavedWorkspaceApp,
    pub dir: String,
    pub slug: String,
    pub requested_slug: String,
    pub slug_disambiguated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<DomappSecretAsk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<ActiveAppInstance>,
}

#[cfg(test)]
mod tests;

pub mod format;
pub mod fs_io;

use std::fmt;

use serde::{Deserialize, Serialize};

pub const PACKAGE_FORMAT_VERSION: &str = "domios.package/1";
pub const PACKAGE_MANIFEST_FILE: &str = "manifest.json";
pub const PACKAGE_SKILL_FILE: &str = "SKILL.md";
pub const PACKAGE_FILES_PREFIX: &str = "files/";

pub const PACKAGE_MAX_FILES: usize = 500;
pub const PACKAGE_MAX_UNPACKED_BYTES: u64 = 50 * 1024 * 1024;
pub const PACKAGE_MAX_MANIFEST_BYTES: usize = 256 * 1024;
pub const PACKAGE_MAX_ENTRY_BYTES: usize = 16 * 1024 * 1024;
/// 50 MiB unpacked payload files + 1 MiB archive/manifest envelope headroom.
pub const PACKAGE_MAX_ARCHIVE_BYTES: usize = 51 * 1024 * 1024;
/// Base64 JSON upload envelope cap (~51 MiB * 4/3 + 1 MiB).
pub const PACKAGE_MAX_UPLOAD_BODY_BYTES: usize = 70 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageKind {
    App,
    Plugin,
}

impl PackageKind {
    pub fn extension(self) -> &'static str {
        match self {
            Self::App => ".domapp",
            Self::Plugin => ".dompl",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Plugin => "plugin",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PackageManifest<M> {
    pub format: String,
    pub kind: PackageKind,
    pub content_hash: String,
    pub exported_by: String,
    pub meta: M,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackedPackage<M> {
    pub manifest: PackageManifest<M>,
    /// Relative payload paths inside `files/` (without the `files/` prefix), sorted by path.
    pub files: Vec<(String, Vec<u8>)>,
    /// Optional root `SKILL.md` bytes carried alongside `files/`.
    pub skill_md: Option<Vec<u8>>,
    /// SHA-256 of the raw archive bytes (`sha256:<hex>`).
    pub file_hash: String,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PackageError {
    InvalidPackage(String),
    PayloadTooLarge(String),
    BadRequest(String),
    NotFound(String),
    Forbidden(String),
    Internal(String),
}

impl fmt::Display for PackageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPackage(msg)
            | Self::PayloadTooLarge(msg)
            | Self::BadRequest(msg)
            | Self::NotFound(msg)
            | Self::Forbidden(msg)
            | Self::Internal(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for PackageError {}

impl From<PackageError> for crate::service::workspace_apps::WorkspaceAppError {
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
pub(crate) mod tests;

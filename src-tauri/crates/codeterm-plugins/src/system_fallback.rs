//! Which copy of a system plugin runs: the installed one, or the one bundled with the app
//! when this host cannot load the installed one (the state an app rollback leaves behind).
//!
//! Startup decides once and records the choice beside the bundled copy. The installed folder is
//! never touched, and the record names its manifest, so any later install supersedes the choice.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const INSTALLED_ROOT: &str = "plugins";
const BUNDLED_ROOT: &str = "plugins-bundled";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct PluginFallback {
    pub installed_version: Option<String>,
    pub running_version: String,
    pub reason: String,
}

#[derive(Serialize, Deserialize)]
struct FallbackRecord {
    manifest_hash: String,
    fallback: PluginFallback,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SystemCopy {
    Installed,
    Bundled { reason: String },
}

/// `load_installed` yields the installed manifest's `minCodeterm`, or why the host cannot parse it.
/// Only a copy newer than the bundle can be set aside: bootstrap repairs every other one in place.
pub fn select_system_copy(
    bundled_version: &str,
    installed_version: Option<&str>,
    host_version: Option<&str>,
    load_installed: impl FnOnce() -> Result<Option<String>, String>,
) -> SystemCopy {
    let newer = installed_version
        .and_then(|version| semver::Version::parse(version).ok())
        .zip(semver::Version::parse(bundled_version).ok())
        .is_some_and(|(installed, bundled)| installed.cmp_precedence(&bundled).is_gt());
    if !newer {
        return SystemCopy::Installed;
    }
    let refusal = match load_installed() {
        Err(reason) => Some(reason),
        Ok(min) => min
            .zip(host_version)
            .and_then(|(min, host)| crate::util::compat_against(&min, host).err()),
    };
    match refusal {
        Some(reason) => SystemCopy::Bundled { reason },
        None => SystemCopy::Installed,
    }
}

fn sibling(bundle_dir: &Path, from: &str, to: &str) -> Option<PathBuf> {
    let root = bundle_dir.parent()?;
    if root.file_name()? != from {
        return None;
    }
    Some(root.parent()?.join(to).join(bundle_dir.file_name()?))
}

/// The root the bundled stand-ins live in, beside `<data-dir>/plugins`.
pub fn bundled_root(data_root: &Path) -> PathBuf {
    data_root.join(BUNDLED_ROOT)
}

/// Where the bundled stand-in for an installed plugin folder goes.
pub fn bundled_dir(installed_dir: &Path) -> Option<PathBuf> {
    sibling(installed_dir, INSTALLED_ROOT, BUNDLED_ROOT)
}

/// The folder owning a plugin's user state (grants): a stand-in uses the installed plugin's own.
pub fn state_dir(bundle_dir: &Path) -> PathBuf {
    sibling(bundle_dir, BUNDLED_ROOT, INSTALLED_ROOT).unwrap_or_else(|| bundle_dir.to_path_buf())
}

fn record_path(installed_dir: &Path) -> Option<PathBuf> {
    let bundled = bundled_dir(installed_dir)?;
    let id = bundled.file_name()?.to_str()?;
    Some(bundled.with_file_name(format!("{id}.json")))
}

/// The fallback in force for an installed plugin folder, if any.
pub fn active(installed_dir: &Path) -> Option<PluginFallback> {
    let text = std::fs::read_to_string(record_path(installed_dir)?).ok()?;
    let record: FallbackRecord = serde_json::from_str(&text).ok()?;
    let current = crate::install::manifest_hash(installed_dir).ok()?;
    let usable = bundled_dir(installed_dir)?.join("plugin.json").is_file();
    (usable && current == record.manifest_hash).then_some(record.fallback)
}

/// True for the copy that must not run: an installed one that was set aside, or a stand-in no
/// longer needed.
pub fn is_set_aside(bundle_dir: &Path) -> bool {
    match sibling(bundle_dir, BUNDLED_ROOT, INSTALLED_ROOT) {
        Some(installed) => active(&installed).is_none(),
        None => active(bundle_dir).is_some(),
    }
}

/// The folder the host runs for an installed plugin folder.
pub fn running_dir(installed_dir: &Path) -> PathBuf {
    active(installed_dir)
        .and_then(|_| bundled_dir(installed_dir))
        .unwrap_or_else(|| installed_dir.to_path_buf())
}

pub(crate) fn running_version(installed_dir: &Path) -> Option<String> {
    crate::install::manifest_version(&running_dir(installed_dir))
        .ok()
        .flatten()
}

pub fn record(installed_dir: &Path, fallback: &PluginFallback) -> Result<(), String> {
    let path = record_path(installed_dir).ok_or("plugin folder is outside the plugins root")?;
    let record = FallbackRecord {
        manifest_hash: crate::install::manifest_hash(installed_dir)?,
        fallback: fallback.clone(),
    };
    let text = serde_json::to_string_pretty(&record).map_err(|error| error.to_string())?;
    codeterm_util::atomic_write::write_atomic(&path, text)
        .map_err(|error| format!("write {}: {error}", path.display()))
}

/// Drops the record first, so an interrupted cleanup leaves the installed copy in charge.
pub fn clear(installed_dir: &Path) -> std::io::Result<()> {
    let (Some(record), Some(bundled)) = (record_path(installed_dir), bundled_dir(installed_dir))
    else {
        return Ok(());
    };
    if record.exists() {
        std::fs::remove_file(record)?;
    }
    if bundled.exists() {
        std::fs::remove_dir_all(bundled)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;

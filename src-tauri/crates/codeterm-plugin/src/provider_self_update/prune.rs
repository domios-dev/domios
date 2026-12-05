//! Standalone installers keep every release under `<standalone>/releases/<version>-<target>`.

use std::path::{Path, PathBuf};

use super::ProviderSelfUpdateCapability;

const DOOMED_PREFIX: &str = ".pruned-";

fn release(name: &str) -> Option<([u64; 3], &str)> {
    let (version, target) = name.split_once('-').unwrap_or((name, ""));
    let mut parts = version.split('.').map(|part| part.parse::<u64>().ok());
    let version = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some((version, target))
}

/// Everything older than the current release and the one before it, for the current target only.
pub(super) fn superseded<'a>(current: &str, names: &[&'a str]) -> Vec<&'a str> {
    let Some((version, target)) = release(current) else {
        return Vec::new();
    };
    let mut older: Vec<_> = names
        .iter()
        .filter_map(|name| {
            let (candidate, candidate_target) = release(name)?;
            (candidate_target == target && candidate < version).then_some((candidate, *name))
        })
        .collect();
    older.sort();
    older.pop();
    older.into_iter().map(|(_, name)| name).collect()
}

/// Removes superseded releases beside the one `resolved` runs from; returns what was removed.
pub fn prune_standalone_releases(
    capability: &ProviderSelfUpdateCapability,
    resolved: &Path,
) -> Result<Vec<PathBuf>, String> {
    let directory = capability.standalone_directory.trim_matches('/');
    if directory.is_empty() {
        return Ok(Vec::new());
    }
    let executable = resolved.canonicalize().map_err(|error| error.to_string())?;
    let Some((current, releases, standalone)) = executable.ancestors().find_map(|current| {
        let releases = current.parent()?;
        let standalone = releases.parent()?;
        (releases.file_name()? == "releases" && standalone.ends_with(directory))
            .then_some((current, releases, standalone))
    }) else {
        return Ok(Vec::new());
    };
    let current = current.file_name().and_then(|name| name.to_str());
    let Some(mut current) = current.map(str::to_owned) else {
        return Ok(Vec::new());
    };
    // The installer's own pointer may lag the binary on PATH; the older of the two anchors retention.
    if let Some(linked) = standalone
        .join("current")
        .canonicalize()
        .ok()
        .and_then(|path| Some(path.file_name()?.to_str()?.to_owned()))
    {
        if release(&linked).map(|(version, _)| version)
            < release(&current).map(|(version, _)| version)
            && release(&linked).is_some()
        {
            current = linked;
        }
    }
    let mut names = Vec::new();
    for entry in std::fs::read_dir(releases).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            if let Ok(name) = entry.file_name().into_string() {
                names.push(name);
            }
        }
    }
    let borrowed: Vec<&str> = names.iter().map(String::as_str).collect();
    let mut removed = Vec::new();
    for name in superseded(&current, &borrowed) {
        let path = releases.join(name);
        let doomed = releases.join(format!("{DOOMED_PREFIX}{name}"));
        // Windows refuses to rename a release a process still runs from, so it stays whole.
        match std::fs::rename(&path, &doomed) {
            Ok(()) => removed.push(path),
            Err(error) => log::warn!("[provider-cli] release {name} kept: {error}"),
        }
    }
    for entry in std::fs::read_dir(releases).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(DOOMED_PREFIX))
        {
            if let Err(error) = std::fs::remove_dir_all(entry.path()) {
                log::warn!("[provider-cli] pruned release removal deferred: {error}");
            }
        }
    }
    Ok(removed)
}

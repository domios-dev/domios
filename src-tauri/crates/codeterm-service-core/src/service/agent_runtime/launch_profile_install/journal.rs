use super::{
    fingerprint, receipt_path, remove_file_if_present, snapshot_receipt, InstallReceipt,
    MAX_RECEIPT_BYTES, RECEIPT_WRITES,
};
use codeterm_plugin::agent_runtime::{owner_profiles, RuntimeLaunchProfile};
use serde::{Deserialize, Serialize};
use std::{io::Read, path::Path};

const MAX_JOURNAL: u64 = 512 * 1024;

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    id: String,
    operation: String,
    profile: RuntimeLaunchProfile,
    declaration_sha256: String,
    previous: Option<Vec<u8>>,
}

fn path(root: &Path, id: &str) -> Result<std::path::PathBuf, String> {
    super::valid_id(id)?;
    Ok(root.join(format!(".{id}.install-pending.json")))
}

pub(in crate::service::agent_runtime) fn pending(root: &Path, id: &str) -> Result<bool, String> {
    match std::fs::symlink_metadata(path(root, id)?) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("Install publication state unavailable".into()),
    }
}

fn read(root: &Path, id: &str) -> Result<Journal, String> {
    let path = path(root, id)?;
    let metadata = std::fs::symlink_metadata(&path).map_err(|_| "Install journal unavailable")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > MAX_JOURNAL {
        return Err("Invalid install journal".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .map_err(|_| "Install journal unavailable")?
        .take(MAX_JOURNAL + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Install journal unavailable")?;
    if bytes.len() as u64 > MAX_JOURNAL {
        return Err("Oversized install journal".into());
    }
    let journal: Journal = serde_json::from_slice(&bytes).map_err(|_| "Invalid install journal")?;
    if journal.id != id
        || uuid::Uuid::parse_str(&journal.operation).is_err()
        || fingerprint(&journal.profile)? != journal.declaration_sha256
        || journal
            .previous
            .as_ref()
            .is_some_and(|bytes| bytes.len() as u64 > MAX_RECEIPT_BYTES)
    {
        return Err("Invalid install journal identity".into());
    }
    Ok(journal)
}

pub(in crate::service::agent_runtime) fn begin(
    root: &Path,
    id: &str,
    profile: &RuntimeLaunchProfile,
) -> Result<String, String> {
    std::fs::create_dir_all(root).map_err(|_| "Profile directory unavailable")?;
    super::durable::sync_parents(root)?;
    let _writes = RECEIPT_WRITES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut profile = profile.clone();
    profile.icon_svg = None;
    let operation = uuid::Uuid::new_v4().to_string();
    let journal = Journal {
        id: id.into(),
        operation: operation.clone(),
        declaration_sha256: fingerprint(&profile)?,
        previous: snapshot_receipt(root, id)?,
        profile,
    };
    let bytes = serde_json::to_vec(&journal).map_err(|_| "Invalid install journal")?;
    if bytes.len() as u64 > MAX_JOURNAL {
        return Err("Oversized install journal".into());
    }
    super::durable::write(&path(root, id)?, &bytes, false)
        .map_err(|error| format!("Install journal publication failed: {error}"))?;
    Ok(operation)
}

pub(super) fn matches_operation(root: &Path, id: &str, operation: &str) -> Result<(), String> {
    if read(root, id)?.operation != operation {
        return Err("Install operation superseded".into());
    }
    Ok(())
}

pub(in crate::service::agent_runtime) fn recover(
    provider: &str,
    root: &Path,
    id: &str,
) -> Result<bool, String> {
    if !pending(root, id)? {
        return Ok(false);
    }
    let journal = read(root, id)?;
    owner_profiles::inspect_locked(provider, |profiles| {
        recover_locked(root, id, &journal, profiles)
    })
}

fn owned_receipt(root: &Path, journal: &Journal, receipt: &InstallReceipt) -> bool {
    let Some(spec) = journal.profile.install.as_ref() else {
        return false;
    };
    let Some(executable) = spec.executable.as_deref() else {
        return false;
    };
    let Ok((_, version)) = super::exact_package(&spec.package) else {
        return false;
    };
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let expected = root
        .join(&journal.id)
        .join(format!("install-{}", journal.operation))
        .join("tree")
        .join(executable.trim_start_matches("./"));
    receipt.profile_id == journal.id
        && receipt.operation_id.as_deref() == Some(journal.operation.as_str())
        && receipt.declaration_sha256 == journal.declaration_sha256
        && receipt.package == spec.package
        && receipt.version == version
        && std::path::Path::new(&receipt.command.binary) == expected
}

fn exact_receipt(root: &Path, journal: &Journal, receipt: &InstallReceipt) -> bool {
    let Some(spec) = journal.profile.install.as_ref() else {
        return false;
    };
    let Some(executable) = spec.executable.as_deref() else {
        return false;
    };
    let Ok((_, version)) = super::exact_package(&spec.package) else {
        return false;
    };
    let profile_dir = root.join(&journal.id);
    let stage = profile_dir.join(format!("install-{}", journal.operation));
    let tree = stage.join("tree");
    for path in [&profile_dir, &stage, &tree] {
        if std::fs::symlink_metadata(path).map_or(true, |metadata| {
            !metadata.is_dir() || metadata.file_type().is_symlink()
        }) {
            return false;
        }
    }
    let (Ok(root), Ok(profile_dir), Ok(stage), Ok(tree)) = (
        root.canonicalize(),
        profile_dir.canonicalize(),
        stage.canonicalize(),
        tree.canonicalize(),
    ) else {
        return false;
    };
    if profile_dir.parent() != Some(root.as_path())
        || stage.parent() != Some(profile_dir.as_path())
        || tree.parent() != Some(stage.as_path())
    {
        return false;
    }
    let expected = tree.join(executable.trim_start_matches("./"));
    let Ok(actual) = std::path::Path::new(&receipt.command.binary).canonicalize() else {
        return false;
    };
    if actual != expected {
        return false;
    }

    receipt.profile_id == journal.id
        && receipt.operation_id.as_deref() == Some(journal.operation.as_str())
        && receipt.declaration_sha256 == journal.declaration_sha256
        && receipt.package == spec.package
        && receipt.version == version
}

fn recover_locked(
    root: &Path,
    id: &str,
    journal: &Journal,
    profiles: &owner_profiles::Profiles,
) -> Result<bool, String> {
    if super::distribution::stage_active(&journal.operation) {
        return Err("Install staging cleanup is pending".into());
    }
    let current_profile = profiles.get(id).cloned().map(|mut p| {
        p.icon_svg = None;
        p
    });
    if current_profile
        .as_ref()
        .is_some_and(|profile| profile != &journal.profile)
    {
        return Err("Install recovery is uncertain: profile changed".into());
    }
    let _writes = RECEIPT_WRITES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if &read(root, id)? != journal {
        return Err("Install recovery is uncertain: operation changed".into());
    }
    let current = snapshot_receipt(root, id)?;
    let candidate = current
        .as_deref()
        .and_then(|bytes| serde_json::from_slice::<InstallReceipt>(bytes).ok());
    let owned = candidate
        .as_ref()
        .is_some_and(|receipt| owned_receipt(root, journal, receipt));
    let intact = candidate
        .as_ref()
        .is_some_and(|receipt| owned && exact_receipt(root, journal, receipt));
    if current_profile.is_some() {
        if !intact {
            return Err("Install recovery is uncertain: receipt changed".into());
        }
        let stage = root.join(id).join(format!("install-{}", journal.operation));
        super::durable::sync_tree(&stage.join("tree"))?;
        super::durable::sync_parents(&stage)?;
        super::durable::sync_file(&receipt_path(root, id)?)?;
        super::durable::sync_dir(root)?;
        let owner = root.join("owner-profiles.json");
        let metadata = std::fs::symlink_metadata(&owner)
            .map_err(|_| "Owner profile publication unavailable")?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("Owner profile publication is unsafe".into());
        }
        let mut on_disk = owner_profiles::read(&owner)?
            .remove(id)
            .ok_or("Owner profile publication changed")?;
        on_disk.icon_svg = None;
        if on_disk != journal.profile {
            return Err("Owner profile publication changed".into());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(&owner)
            .map_err(|_| "Owner profile publication unavailable")?
            .take(2 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Owner profile publication unavailable")?;
        if bytes.len() > 2 * 1024 * 1024 {
            return Err("Owner profile publication oversized".into());
        }
        super::durable::write(&owner, &bytes, true)?;
    } else {
        if owned {
            let receipt = receipt_path(root, id)?;
            match journal.previous.as_deref() {
                Some(bytes) => super::durable::write(&receipt, bytes, true)?,
                None => {
                    remove_file_if_present(&receipt)?;
                    super::durable::sync_dir(root)?;
                }
            }
        } else if current != journal.previous {
            return Err("Install recovery is uncertain: receipt changed".into());
        }
        let profile_dir = root.join(id);
        let stage = profile_dir.join(format!("install-{}", journal.operation));
        match std::fs::symlink_metadata(&profile_dir) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
                let canonical = profile_dir
                    .canonicalize()
                    .map_err(|_| "Install profile directory unavailable")?;
                let expected = root
                    .canonicalize()
                    .map_err(|_| "Install profile directory unavailable")?;
                if canonical.parent() != Some(expected.as_path()) {
                    return Err("Install recovery is uncertain: profile directory changed".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err("Install recovery is uncertain: profile directory changed".into()),
        }
        match std::fs::symlink_metadata(&stage) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
                std::fs::remove_dir_all(&stage).map_err(|_| "Install staging cleanup is pending")?
            }
            Ok(_) => return Err("Install recovery is uncertain: staging changed".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("Install staging cleanup is pending".into()),
        }
        if profile_dir.is_dir() {
            super::durable::sync_dir(&profile_dir)?;
        }
    }
    super::durable::clear_journal(&path(root, id)?, &journal.operation)?;
    crate::provider::invalidate_profile_readiness(root);
    Ok(current_profile.is_some())
}

#[cfg(test)]
mod tests;

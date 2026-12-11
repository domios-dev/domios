//! The folder left behind by a move stays as the kept original. Moving back onto it is allowed
//! only while its app storage still hashes to what was recorded at move time.

use std::fs;
use std::path::{Path, PathBuf};

use super::fs_ops::{self, PlannedCopyFile};
use super::AppsRootMoveError;
use crate::service::workspace_apps::paths::{clean_display_path, AppsPaths};

pub(super) const KEPT_MARKER_FILE: &str = ".domios-apps-kept";
const SET_ASIDE_TAG: &str = ".domios-replaced-";

fn fingerprint(files: &[PlannedCopyFile]) -> Result<String, AppsRootMoveError> {
    let mut hashed = Vec::with_capacity(files.len());
    for file in files {
        let (_, hash) = fs_ops::hash_file_on_disk(&file.src_path)?;
        hashed.push((file.rel_path.as_path(), hash));
    }
    Ok(fs_ops::tree_digest(hashed.into_iter()))
}

pub(super) fn is_untouched_original(root: &Path) -> bool {
    let Ok(recorded) = fs::read_to_string(root.join(KEPT_MARKER_FILE)) else {
        return false;
    };
    fs_ops::collect_source_snapshot(root)
        .and_then(|(files, ..)| fingerprint(&files))
        .is_ok_and(|actual| actual == recorded.trim())
}

pub(super) fn record_original(root: &Path, digest: &str) {
    if let Err(err) = fs::write(root.join(KEPT_MARKER_FILE), digest) {
        log::warn!(
            "[workspace-apps] cannot mark kept apps folder '{}', moving back will need it cleared: {err}",
            clean_display_path(root)
        );
    }
}

pub(super) fn forget_original(root: &Path) {
    let _ = fs::remove_file(root.join(KEPT_MARKER_FILE));
}

/// The target's old app storage, renamed aside until the switch succeeds.
#[derive(Default)]
pub(super) struct SetAside {
    moved: Vec<(PathBuf, PathBuf)>,
}

impl SetAside {
    pub(super) fn take(root: &Path) -> Result<Self, AppsRootMoveError> {
        let tag = format!("{SET_ASIDE_TAG}{}", uuid::Uuid::new_v4().simple());
        let mut aside = Self::default();
        for (_, dir) in AppsPaths::at(root).managed_subdirs() {
            if !dir.is_dir() {
                continue;
            }
            let mut name = dir.clone().into_os_string();
            name.push(&tag);
            let backup = PathBuf::from(name);
            if let Err(err) = fs::rename(&dir, &backup) {
                aside.restore();
                return Err(AppsRootMoveError::Io(format!(
                    "set aside kept apps folder '{}': {err}",
                    clean_display_path(&dir)
                )));
            }
            aside.moved.push((dir, backup));
        }
        Ok(aside)
    }

    pub(super) fn restore(self) {
        for (dir, backup) in self.moved {
            let restored = dir
                .parent()
                .map_or(Ok(()), fs::create_dir_all)
                .and_then(|()| fs::rename(&backup, &dir));
            if let Err(err) = restored {
                log::warn!(
                    "[workspace-apps] kept apps folder left at '{}': {err}",
                    clean_display_path(&backup)
                );
            }
        }
    }

    pub(super) fn discard(self) {
        for (_, backup) in self.moved {
            if let Err(err) = fs::remove_dir_all(&backup) {
                log::warn!(
                    "[workspace-apps] cannot remove replaced apps folder '{}': {err}",
                    clean_display_path(&backup)
                );
            }
        }
    }
}

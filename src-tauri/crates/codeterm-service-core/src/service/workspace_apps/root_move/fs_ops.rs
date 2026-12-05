use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::{kept, AppsRootMoveError};
use crate::service::workspace_apps::paths::{
    clean_display_path, is_strictly_inside, paths_equal, AppsPaths, APPS_DATA_DIR_NAME,
    RUNTIME_DIR_NAME, SAVED_APPS_DIR_NAME, WORKSPACES_DIR_NAME,
};
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{SavedWorkspaceApp, WorkspaceAppSource};

const COPY_CHUNK_BYTES: usize = 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);

#[derive(Clone, Debug)]
pub(super) struct PlannedCopyFile {
    pub(super) rel_path: PathBuf,
    pub(super) src_path: PathBuf,
}

fn dir_has_any_entry(dir: &Path) -> Result<bool, AppsRootMoveError> {
    let mut entries = fs::read_dir(dir).map_err(|e| {
        AppsRootMoveError::TargetNotWritable(format!(
            "Cannot inspect target folder '{}': {e}",
            clean_display_path(dir)
        ))
    })?;
    Ok(entries
        .next()
        .transpose()
        .map_err(|e| {
            AppsRootMoveError::TargetNotWritable(format!(
                "Cannot inspect target folder '{}': {e}",
                clean_display_path(dir)
            ))
        })?
        .is_some())
}

fn probe_dir_writable(dir: &Path) -> Result<(), AppsRootMoveError> {
    let probe_name = format!(".domios-write-probe-{}", uuid::Uuid::new_v4().simple());
    let probe_path = dir.join(probe_name);
    let mut file = File::create(&probe_path).map_err(|e| {
        AppsRootMoveError::TargetNotWritable(format!(
            "Target folder '{}' is not writable: {e}",
            clean_display_path(dir)
        ))
    })?;
    if let Err(e) = file.write_all(b"domios") {
        drop(file);
        let _ = fs::remove_file(&probe_path);
        return Err(AppsRootMoveError::TargetNotWritable(format!(
            "Target folder '{}' is not writable: {e}",
            clean_display_path(dir)
        )));
    }
    drop(file);
    let _ = fs::remove_file(&probe_path);
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetState {
    Missing,
    Free,
    /// Holds the untouched original kept by an earlier move; it gets replaced.
    KeptOriginal,
}

pub fn preflight_target_dir(
    from: &Path,
    to: &Path,
    to_is_default: bool,
) -> Result<TargetState, AppsRootMoveError> {
    if let (Ok(canon_from), Ok(canon_to)) = (from.canonicalize(), to.canonicalize()) {
        if paths_equal(&canon_from, &canon_to) {
            return Err(AppsRootMoveError::InvalidPath(
                "Target folder resolves to the current apps folder".into(),
            ));
        }
        if is_strictly_inside(&canon_to, &canon_from) || is_strictly_inside(&canon_from, &canon_to)
        {
            return Err(AppsRootMoveError::TargetInsideSource(format!(
                "Target folder '{}' overlaps the current apps folder '{}'",
                clean_display_path(to),
                clean_display_path(from)
            )));
        }
    }

    if to.exists() {
        let meta = fs::metadata(to).map_err(|e| {
            AppsRootMoveError::TargetNotWritable(format!(
                "Cannot access target folder '{}': {e}",
                clean_display_path(to)
            ))
        })?;
        if !meta.is_dir() {
            return Err(AppsRootMoveError::InvalidPath(format!(
                "Target path '{}' exists and is not a directory",
                clean_display_path(to)
            )));
        }
        let mut occupied = None;
        if to_is_default {
            for (_, subdir) in AppsPaths::at(to).managed_subdirs() {
                if !subdir.exists() {
                    continue;
                }
                if !subdir.is_dir() || dir_has_any_entry(&subdir)? {
                    occupied = Some(format!(
                        "Default apps folder '{}' has files at '{}' that are not an unchanged kept original; delete or clear it first",
                        clean_display_path(to),
                        clean_display_path(&subdir)
                    ));
                    break;
                }
            }
        } else if dir_has_any_entry(to)? {
            occupied = Some(format!(
                "Target folder '{}' is not empty; choose an empty or new folder",
                clean_display_path(to)
            ));
        }
        let state = match occupied {
            None => TargetState::Free,
            Some(_) if kept::is_untouched_original(to) => TargetState::KeptOriginal,
            Some(message) => return Err(AppsRootMoveError::TargetNotEmpty(message)),
        };
        probe_dir_writable(to)?;
        return Ok(state);
    }

    let mut nearest_existing = None;
    for ancestor in to.ancestors().skip(1) {
        if ancestor.exists() {
            nearest_existing = Some(ancestor.to_path_buf());
            break;
        }
    }
    let Some(parent) = nearest_existing else {
        return Err(AppsRootMoveError::TargetNotWritable(format!(
            "Target folder '{}' has no existing parent directory",
            clean_display_path(to)
        )));
    };
    if !parent.is_dir() {
        return Err(AppsRootMoveError::InvalidPath(format!(
            "Parent path '{}' is not a directory",
            clean_display_path(&parent)
        )));
    }
    if let (Ok(canon_from), Ok(canon_parent)) = (from.canonicalize(), parent.canonicalize()) {
        if paths_equal(&canon_parent, &canon_from) || is_strictly_inside(&canon_parent, &canon_from)
        {
            return Err(AppsRootMoveError::TargetInsideSource(format!(
                "Target folder '{}' cannot be inside the current apps folder '{}'",
                clean_display_path(to),
                clean_display_path(from)
            )));
        }
    }
    probe_dir_writable(&parent)?;
    Ok(TargetState::Missing)
}

fn is_transient_staging_dir(rel_root: &str, name: &str) -> bool {
    rel_root == SAVED_APPS_DIR_NAME
        && (name.starts_with(".tmp-save-")
            || name.starts_with(".tmp-old-")
            || name.starts_with(".tmp-domapp-")
            || name.starts_with(".tmp-fork-")
            || name.starts_with(".tmp-team-app-"))
}

#[allow(clippy::too_many_arguments)]
fn collect_tree_entries(
    canonical_root: &Path,
    subdir_label: &str,
    cur_src: &Path,
    cur_rel: &Path,
    is_subdir_top: bool,
    files: &mut Vec<PlannedCopyFile>,
    dirs: &mut Vec<PathBuf>,
    total_bytes: &mut u64,
) -> Result<(), AppsRootMoveError> {
    dirs.push(cur_rel.to_path_buf());
    let entries = fs::read_dir(cur_src).map_err(|e| {
        AppsRootMoveError::Io(format!(
            "read source directory '{}': {e}",
            cur_src.display()
        ))
    })?;
    let mut children: Vec<fs::DirEntry> = entries
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppsRootMoveError::Io(format!("read source entry: {e}")))?;
    children.sort_by_key(|e| e.file_name());

    for entry in children {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if is_subdir_top && is_transient_staging_dir(subdir_label, &name_str) {
            continue;
        }
        let src_path = entry.path();
        let rel_path = cur_rel.join(&name);
        let meta = fs::symlink_metadata(&src_path)
            .map_err(|e| AppsRootMoveError::Io(format!("inspect '{}': {e}", src_path.display())))?;
        if meta.file_type().is_symlink() {
            let resolved = src_path.canonicalize().map_err(|error| {
                AppsRootMoveError::Io(format!("resolve '{}': {error}", src_path.display()))
            })?;
            if !resolved.starts_with(canonical_root) {
                return Err(AppsRootMoveError::VerificationFailed(format!(
                    "Linked app path escapes source root: '{}'",
                    src_path.display()
                )));
            }
            let target_meta = fs::metadata(&resolved).map_err(|error| {
                AppsRootMoveError::Io(format!("inspect '{}': {error}", resolved.display()))
            })?;
            if !target_meta.is_file() {
                return Err(AppsRootMoveError::VerificationFailed(format!(
                    "Linked app path is not a regular file: '{}'",
                    src_path.display()
                )));
            }
            *total_bytes = total_bytes.saturating_add(target_meta.len());
            files.push(PlannedCopyFile {
                rel_path,
                src_path: resolved,
            });
            continue;
        }
        if meta.is_dir() {
            collect_tree_entries(
                canonical_root,
                subdir_label,
                &src_path,
                &rel_path,
                false,
                files,
                dirs,
                total_bytes,
            )?;
        } else if meta.is_file() {
            *total_bytes = total_bytes.saturating_add(meta.len());
            files.push(PlannedCopyFile { rel_path, src_path });
        } else {
            return Err(AppsRootMoveError::VerificationFailed(format!(
                "Unsupported app path: '{}'",
                src_path.display()
            )));
        }
    }
    Ok(())
}

pub(super) fn collect_source_snapshot(
    old_root: &Path,
) -> Result<(Vec<PlannedCopyFile>, Vec<PathBuf>, u64, bool), AppsRootMoveError> {
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut total_bytes = 0u64;
    let mut any_managed_exists = false;
    let paths = AppsPaths::at(old_root);

    let workspace_dirs = paths
        .try_existing_workspace_apps_dirs()
        .map_err(|error| AppsRootMoveError::Io(error.to_string()))?;
    let mut managed = vec![
        (SAVED_APPS_DIR_NAME.to_string(), paths.saved_apps_dir()),
        (APPS_DATA_DIR_NAME.to_string(), paths.apps_data_root()),
        (
            format!("{RUNTIME_DIR_NAME}/{SAVED_APPS_DIR_NAME}"),
            paths.ephemeral_apps_root(),
        ),
    ];
    managed.extend(workspace_dirs.into_iter().map(|(id, dir)| {
        (
            format!("{WORKSPACES_DIR_NAME}/{id}/{SAVED_APPS_DIR_NAME}"),
            dir,
        )
    }));
    for (label, subdir) in managed {
        match fs::symlink_metadata(&subdir) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(AppsRootMoveError::Io(format!(
                    "inspect '{}': {error}",
                    subdir.display()
                )))
            }
            Ok(metadata) if metadata.file_type().is_dir() => {}
            Ok(_) => {
                return Err(AppsRootMoveError::VerificationFailed(format!(
                    "App root is not a directory: '{}'",
                    subdir.display()
                )))
            }
        }
        any_managed_exists = true;
        let canonical_root = subdir.canonicalize().map_err(|error| {
            AppsRootMoveError::Io(format!("resolve '{}': {error}", subdir.display()))
        })?;
        collect_tree_entries(
            &canonical_root,
            &label,
            &subdir,
            Path::new(&label),
            true,
            &mut files,
            &mut dirs,
            &mut total_bytes,
        )?;
    }

    Ok((files, dirs, total_bytes, any_managed_exists))
}

pub(super) fn copy_and_hash_all(
    files: &[PlannedCopyFile],
    dirs: &[PathBuf],
    to_root: &Path,
    total_bytes: u64,
    mut on_progress: impl FnMut(usize, u64),
) -> Result<Vec<(PathBuf, u64, [u8; 32])>, AppsRootMoveError> {
    fs::create_dir_all(to_root).map_err(|e| {
        AppsRootMoveError::TargetNotWritable(format!(
            "Create target apps folder '{}': {e}",
            clean_display_path(to_root)
        ))
    })?;
    for rel_dir in dirs {
        fs::create_dir_all(to_root.join(rel_dir)).map_err(|e| {
            AppsRootMoveError::Io(format!("create target subdir '{}': {e}", rel_dir.display()))
        })?;
    }

    let mut copied = Vec::with_capacity(files.len());
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];
    let mut bytes_done = 0u64;
    let mut last_emit = Instant::now();

    for (index, item) in files.iter().enumerate() {
        let dest_path = to_root.join(&item.rel_path);
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                AppsRootMoveError::Io(format!("create parent '{}': {e}", parent.display()))
            })?;
        }
        let mut src = File::open(&item.src_path).map_err(|e| {
            AppsRootMoveError::Io(format!("open source '{}': {e}", item.src_path.display()))
        })?;
        let mut dst = File::create(&dest_path).map_err(|e| {
            AppsRootMoveError::Io(format!("create target '{}': {e}", dest_path.display()))
        })?;

        let mut hasher = Sha256::new();
        let mut file_bytes = 0u64;
        loop {
            let n = src.read(&mut buffer).map_err(|e| {
                AppsRootMoveError::Io(format!("read source '{}': {e}", item.src_path.display()))
            })?;
            if n == 0 {
                break;
            }
            dst.write_all(&buffer[..n]).map_err(|e| {
                AppsRootMoveError::Io(format!("write target '{}': {e}", dest_path.display()))
            })?;
            hasher.update(&buffer[..n]);
            file_bytes = file_bytes.saturating_add(n as u64);
            bytes_done = bytes_done.saturating_add(n as u64);
        }
        dst.flush().map_err(|e| {
            AppsRootMoveError::Io(format!("flush target '{}': {e}", dest_path.display()))
        })?;

        let digest: [u8; 32] = hasher.finalize().into();
        copied.push((item.rel_path.clone(), file_bytes, digest));

        if index + 1 == files.len()
            || bytes_done >= total_bytes
            || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL
        {
            last_emit = Instant::now();
            on_progress(index + 1, bytes_done);
        }
    }

    Ok(copied)
}

fn count_regular_files_under(dir: &Path) -> Result<usize, AppsRootMoveError> {
    if !dir.is_dir() {
        return Ok(0);
    }
    let mut count = 0usize;
    for entry in fs::read_dir(dir).map_err(|e| {
        AppsRootMoveError::VerificationFailed(format!("read '{}': {e}", dir.display()))
    })? {
        let entry = entry.map_err(|e| {
            AppsRootMoveError::VerificationFailed(format!(
                "read entry under '{}': {e}",
                dir.display()
            ))
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| {
            AppsRootMoveError::VerificationFailed(format!("stat '{}': {e}", path.display()))
        })?;
        if meta.is_dir() {
            count = count.saturating_add(count_regular_files_under(&path)?);
        } else if meta.is_file() {
            count = count.saturating_add(1);
        }
    }
    Ok(count)
}

pub(super) fn hash_file_on_disk(path: &Path) -> Result<(u64, [u8; 32]), AppsRootMoveError> {
    let mut file = File::open(path).map_err(|e| {
        AppsRootMoveError::VerificationFailed(format!("open '{}': {e}", path.display()))
    })?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];
    let mut len = 0u64;
    loop {
        let n = file.read(&mut buffer).map_err(|e| {
            AppsRootMoveError::VerificationFailed(format!("read '{}': {e}", path.display()))
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
        len = len.saturating_add(n as u64);
    }
    Ok((len, hasher.finalize().into()))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub(super) fn tree_digest<'a>(files: impl Iterator<Item = (&'a Path, [u8; 32])>) -> String {
    let mut outer = Sha256::new();
    for (rel_path, hash) in files {
        outer.update(rel_path.to_string_lossy().replace('\\', "/").as_bytes());
        outer.update([0u8]);
        outer.update(hash);
    }
    hex_encode(&outer.finalize())
}

pub fn verify_copied_tree(
    to_root: &Path,
    expected: &[(PathBuf, u64, [u8; 32])],
) -> Result<String, AppsRootMoveError> {
    let paths = AppsPaths::at(to_root);
    let mut actual_count = 0usize;
    for (_, subdir) in paths.managed_subdirs() {
        actual_count = actual_count.saturating_add(count_regular_files_under(&subdir)?);
    }
    if actual_count != expected.len() {
        return Err(AppsRootMoveError::VerificationFailed(format!(
            "Copied file count mismatch: expected {}, found {}",
            expected.len(),
            actual_count
        )));
    }

    for (rel_path, expected_size, expected_hash) in expected {
        let dest = to_root.join(rel_path);
        let (actual_size, actual_hash) = hash_file_on_disk(&dest)?;
        if actual_size != *expected_size {
            return Err(AppsRootMoveError::VerificationFailed(format!(
                "Size mismatch for '{}': expected {} bytes, got {} bytes",
                rel_path.display(),
                expected_size,
                actual_size
            )));
        }
        if actual_hash != *expected_hash {
            return Err(AppsRootMoveError::VerificationFailed(format!(
                "Content hash mismatch for '{}'",
                rel_path.display()
            )));
        }
    }
    Ok(tree_digest(
        expected
            .iter()
            .map(|(rel_path, _, hash)| (rel_path.as_path(), *hash)),
    ))
}

/// Where `path` belongs after the move, if it lies in app storage under the old root.
pub(super) fn planned_rebase(
    path: &Path,
    old_root: &Path,
    old_canonical: Option<&Path>,
    new_root: &Path,
) -> Option<PathBuf> {
    AppsPaths::at(old_root)
        .managed_relative(path)
        .or_else(|| old_canonical.and_then(|canon| AppsPaths::at(canon).managed_relative(path)))
        .map(|relative| new_root.join(relative))
}

/// A reference is only repointed at a destination that exists.
pub(super) fn rebase_under_root(
    path: &Path,
    old_root: &Path,
    old_canonical: Option<&Path>,
    new_root: &Path,
) -> Option<PathBuf> {
    planned_rebase(path, old_root, old_canonical, new_root).filter(|rebased| rebased.exists())
}

pub(super) fn rewrite_source_paths(
    source: &mut WorkspaceAppSource,
    old_root: &Path,
    old_canonical: Option<&Path>,
    new_root: &Path,
) -> bool {
    match source {
        WorkspaceAppSource::Dir { path, .. } => {
            if let Some(rebased) =
                rebase_under_root(Path::new(path.as_str()), old_root, old_canonical, new_root)
            {
                *path = clean_display_path(&rebased);
                return true;
            }
            false
        }
        WorkspaceAppSource::Url {
            watch_path: Some(watch_path),
            ..
        } => {
            if let Some(rebased) = rebase_under_root(
                Path::new(watch_path.as_str()),
                old_root,
                old_canonical,
                new_root,
            ) {
                *watch_path = clean_display_path(&rebased);
                return true;
            }
            false
        }
        _ => false,
    }
}

pub(super) fn rewrite_copied_manifests(
    old_root: &Path,
    new_root: &Path,
) -> Result<(), AppsRootMoveError> {
    let old_canonical = old_root.canonicalize().ok();
    let paths = AppsPaths::at(new_root);
    let workspace_dirs = paths.existing_workspace_apps_dirs();
    for saved_root in
        std::iter::once(paths.saved_apps_dir()).chain(workspace_dirs.into_iter().map(|(_, d)| d))
    {
        rewrite_catalog_manifests(&saved_root, old_root, old_canonical.as_deref(), new_root)?;
    }
    Ok(())
}

fn rewrite_catalog_manifests(
    saved_root: &Path,
    old_root: &Path,
    old_canonical: Option<&Path>,
    new_root: &Path,
) -> Result<(), AppsRootMoveError> {
    if !saved_root.is_dir() {
        return Ok(());
    }
    let entries = fs::read_dir(saved_root).map_err(|e| {
        AppsRootMoveError::Io(format!(
            "read copied apps catalog '{}': {e}",
            saved_root.display()
        ))
    })?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let manifest_path = dir.join(store::MANIFEST_FILE);
        if !manifest_path.is_file() {
            continue;
        }
        let raw = fs::read_to_string(&manifest_path).map_err(|e| {
            AppsRootMoveError::Io(format!("read manifest '{}': {e}", manifest_path.display()))
        })?;
        let mut manifest: SavedWorkspaceApp = serde_json::from_str(&raw).map_err(|e| {
            AppsRootMoveError::Io(format!("parse manifest '{}': {e}", manifest_path.display()))
        })?;
        let mut changed =
            rewrite_source_paths(&mut manifest.source, old_root, old_canonical, new_root);
        if let Some(backend) = manifest.backend.as_mut() {
            if let Some(cwd) = backend.cwd.as_deref() {
                let cwd_path = Path::new(cwd);
                if cwd_path.is_absolute() {
                    if let Some(rebased) =
                        rebase_under_root(cwd_path, old_root, old_canonical, new_root)
                    {
                        backend.cwd = Some(clean_display_path(&rebased));
                        changed = true;
                    }
                }
            }
        }
        if changed {
            store::write_manifest(&dir, &manifest)
                .map_err(|e| AppsRootMoveError::Io(format!("update manifest: {e}")))?;
        }
    }
    Ok(())
}

pub(super) fn remove_managed_subdirs(
    root: &Path,
    remove_empty_root: bool,
) -> Result<usize, AppsRootMoveError> {
    let paths = AppsPaths::at(root);
    let mut removed = 0usize;
    for (_, subdir) in paths.managed_subdirs() {
        if !subdir.exists() {
            continue;
        }
        fs::remove_dir_all(&subdir).map_err(|e| {
            AppsRootMoveError::Io(format!(
                "remove previous apps folder '{}': {e}",
                clean_display_path(&subdir)
            ))
        })?;
        removed += 1;
    }
    let runtime_dir = root.join(RUNTIME_DIR_NAME);
    if runtime_dir.is_dir() {
        let _ = fs::remove_dir(&runtime_dir);
    }
    if remove_empty_root {
        // remove_dir only succeeds on empty folders.
        if let Ok(entries) = fs::read_dir(paths.workspaces_root()) {
            for entry in entries.flatten() {
                let _ = fs::remove_dir(entry.path());
            }
        }
        let _ = fs::remove_dir(paths.workspaces_root());
    }
    if remove_empty_root && root.is_dir() {
        match fs::remove_dir(root) {
            Ok(()) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(_) => {}
        }
    }
    Ok(removed)
}

pub(super) fn rollback_target(to_root: &Path, to_is_default: bool, created_target_root: bool) {
    let _ = remove_managed_subdirs(to_root, !to_is_default && created_target_root);
}

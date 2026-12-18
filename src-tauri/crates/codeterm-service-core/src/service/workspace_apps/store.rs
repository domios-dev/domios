use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use super::paths::AppsPaths;
use super::types::{AppEmbedSpec, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource};
use super::validation::{validate_embeds, validate_slug};

mod manifest;

pub const MANIFEST_FILE: &str = "domios-app.json";
pub const MAX_SAVE_FILES: usize = 500;
pub const MAX_SAVE_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_RUNTIME_DEP_FILES: usize = 10_000;
pub const MAX_RUNTIME_DEP_BYTES: u64 = 250 * 1024 * 1024;

pub(crate) const PORTABLE_STRIPPED_DIRS: &[&str] = &[
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "target",
    ".git",
    ".next",
    ".nuxt",
    ".turbo",
    ".parcel-cache",
    ".cache",
    "dist-cache",
    ".domios-inbox",
];

pub(crate) const PORTABLE_STRIPPED_FILES: &[&str] = &[".ds_store", "thumbs.db", ".env"];

pub(crate) const PORTABLE_STRIPPED_EXTENSIONS: &[&str] = &[
    ".pyc",
    ".pyo",
    ".db",
    ".db-wal",
    ".db-shm",
    ".db-journal",
    ".sqlite",
    ".sqlite3",
    ".sqlite-wal",
    ".sqlite-shm",
    ".sqlite3-wal",
    ".sqlite3-shm",
    ".sqlite3-journal",
    ".log",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
];

pub(crate) fn is_portable_stripped_dir(name: &str) -> bool {
    PORTABLE_STRIPPED_DIRS
        .iter()
        .any(|skip| name.eq_ignore_ascii_case(skip))
}

pub(crate) fn is_portable_stripped_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    PORTABLE_STRIPPED_FILES.contains(&lower.as_str())
        || lower.starts_with(".env.")
        || PORTABLE_STRIPPED_EXTENSIONS
            .iter()
            .any(|ext| lower.ends_with(ext))
}

pub fn ephemeral_apps_root(apps_root: &Path) -> PathBuf {
    AppsPaths::at(apps_root).ephemeral_apps_root()
}

pub fn allocate_ephemeral_dir(
    apps_root: &Path,
    app_id: &str,
) -> Result<PathBuf, WorkspaceAppError> {
    let paths = AppsPaths::at(apps_root);
    let root = paths.ephemeral_apps_root();
    let dir = paths.ephemeral_app_dir(app_id)?;
    fs::create_dir_all(&root).map_err(|e| {
        WorkspaceAppError::Internal(format!("create runtime workspace apps root: {e}"))
    })?;
    fs::create_dir_all(&dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("create ephemeral app directory: {e}")))?;
    Ok(dir)
}

pub fn is_ephemeral_app_dir(data_dir: &Path, candidate: &Path) -> bool {
    let root = ephemeral_apps_root(data_dir);
    let Ok(canonical_root) = root.canonicalize() else {
        return false;
    };
    let Ok(canonical_candidate) = candidate.canonicalize() else {
        return false;
    };
    canonical_candidate.parent() == Some(canonical_root.as_path())
}

pub fn cleanup_ephemeral_dir(data_dir: &Path, dir: &Path) {
    let root = ephemeral_apps_root(data_dir);
    let Ok(canonical_root) = root.canonicalize() else {
        return;
    };
    let Ok(canonical_dir) = dir.canonicalize() else {
        return;
    };
    if canonical_dir.parent() != Some(canonical_root.as_path()) {
        return;
    }
    if let Err(error) = fs::remove_dir_all(&canonical_dir) {
        log::warn!(
            "[workspace-apps] failed to remove ephemeral dir {}: {error}",
            canonical_dir.display()
        );
    }
}

pub fn global_saved_apps_root(apps_root: &Path) -> PathBuf {
    AppsPaths::at(apps_root).saved_apps_dir()
}

pub fn global_saved_app_dir(apps_root: &Path, slug: &str) -> Result<PathBuf, WorkspaceAppError> {
    AppsPaths::at(apps_root).saved_app_dir(slug)
}

pub fn legacy_saved_apps_root(
    data_dir: &Path,
    workspace_id: &str,
) -> Result<PathBuf, WorkspaceAppError> {
    AppsPaths::at(data_dir).workspace_apps_dir(workspace_id)
}

pub fn legacy_saved_app_dir(
    data_dir: &Path,
    workspace_id: &str,
    slug: &str,
) -> Result<PathBuf, WorkspaceAppError> {
    validate_slug(slug)?;
    Ok(legacy_saved_apps_root(data_dir, workspace_id)?.join(slug))
}

fn read_manifest(path: &Path) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    let raw = fs::read_to_string(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            WorkspaceAppError::NotFound("Saved workspace app not found".into())
        } else {
            WorkspaceAppError::Internal(format!("read app manifest: {e}"))
        }
    })?;
    manifest::parse_manifest(path, &raw)
}

#[derive(serde::Deserialize)]
struct DirManifestEmbeds {
    #[serde(default)]
    embeds: Option<Vec<AppEmbedSpec>>,
}

/// Reads and validates optional `"embeds"` from `<dir>/domios-app.json` when present.
pub fn read_embeds_from_dir(dir: &Path) -> Result<Option<Vec<AppEmbedSpec>>, WorkspaceAppError> {
    let manifest_path = dir.join(MANIFEST_FILE);
    if !manifest_path.is_file() {
        return Ok(None);
    }
    let raw = match fs::read_to_string(&manifest_path) {
        Ok(text) => text,
        Err(_) => return Ok(None),
    };
    let parsed: DirManifestEmbeds = serde_json::from_str(&raw).map_err(|e| {
        WorkspaceAppError::BadRequest(format!("Invalid domios-app.json embeds: {e}"))
    })?;
    match parsed.embeds {
        Some(embeds) => validate_embeds(&embeds).map(Some),
        None => Ok(None),
    }
}

pub fn write_manifest(dir: &Path, manifest: &SavedWorkspaceApp) -> Result<(), WorkspaceAppError> {
    let bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|e| WorkspaceAppError::Internal(format!("serialize app manifest: {e}")))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("create manifest temp file: {e}")))?;
    tmp.write_all(&bytes)
        .map_err(|e| WorkspaceAppError::Internal(format!("write manifest temp file: {e}")))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| WorkspaceAppError::Internal(format!("sync manifest temp file: {e}")))?;
    tmp.persist(dir.join(MANIFEST_FILE))
        .map_err(|e| WorkspaceAppError::Internal(format!("persist app manifest: {e}")))?;
    Ok(())
}

pub(super) fn read_saved_candidate(
    dir: &Path,
    slug: &str,
) -> Result<Option<SavedWorkspaceApp>, WorkspaceAppError> {
    let metadata = match fs::symlink_metadata(dir) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(WorkspaceAppError::Internal(format!(
                "inspect saved app: {error}"
            )))
        }
    };
    if !metadata.file_type().is_dir() {
        return Err(WorkspaceAppError::Internal(
            "Saved app path is not a directory".into(),
        ));
    }
    let path = dir.join(MANIFEST_FILE);
    let metadata = fs::symlink_metadata(&path)
        .map_err(|error| WorkspaceAppError::Internal(format!("inspect app manifest: {error}")))?;
    if !metadata.file_type().is_file() {
        return Err(WorkspaceAppError::Internal(
            "App manifest is not a regular file".into(),
        ));
    }
    let manifest = read_manifest(&path)?;
    if manifest.slug != slug {
        return Err(manifest::invalid_manifest_field(
            &path,
            "slug",
            &format!(
                "field 'slug' ('{}') does not match storage directory '{slug}'",
                manifest.slug
            ),
        ));
    }
    Ok(Some(manifest))
}

pub fn load_saved_app_with_dir(
    data_dir: &Path,
    slug: &str,
    preferred_workspace_id: Option<&str>,
) -> Result<(PathBuf, SavedWorkspaceApp), WorkspaceAppError> {
    validate_slug(slug)?;
    let data_metadata = fs::symlink_metadata(data_dir)
        .map_err(|error| WorkspaceAppError::Internal(format!("inspect app root: {error}")))?;
    if !data_metadata.file_type().is_dir() {
        return Err(WorkspaceAppError::Internal(
            "App root is not a directory".into(),
        ));
    }
    let global_root = global_saved_apps_root(data_dir);
    match fs::symlink_metadata(&global_root) {
        Ok(metadata) if metadata.file_type().is_dir() => {}
        Ok(_) => {
            return Err(WorkspaceAppError::Internal(
                "Saved apps root is not a directory".into(),
            ))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(WorkspaceAppError::Internal(format!(
                "inspect saved apps root: {error}"
            )))
        }
    }
    let global_dir = global_saved_app_dir(data_dir, slug)?;
    if let Some(manifest) = read_saved_candidate(&global_dir, slug)? {
        return Ok((global_dir, manifest));
    }

    if let Some(ws) = preferred_workspace_id.filter(|ws| !ws.is_empty()) {
        let legacy_dir = legacy_saved_app_dir(data_dir, ws, slug)?;
        if let Some(manifest) = read_saved_candidate(&legacy_dir, slug)? {
            return Ok((legacy_dir, manifest));
        }
    }

    for (_, apps_dir) in AppsPaths::at(data_dir).try_existing_workspace_apps_dirs()? {
        let legacy_dir = apps_dir.join(slug);
        if let Some(manifest) = read_saved_candidate(&legacy_dir, slug)? {
            return Ok((legacy_dir, manifest));
        }
    }

    Err(WorkspaceAppError::NotFound(format!(
        "Saved workspace app '{slug}' not found"
    )))
}

pub fn load_saved_app_by_slug(
    data_dir: &Path,
    slug: &str,
    preferred_workspace_id: Option<&str>,
) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    load_saved_app_with_dir(data_dir, slug, preferred_workspace_id).map(|(_, manifest)| manifest)
}

fn scan_apps_root(apps_root: &Path, by_slug: &mut HashMap<String, SavedWorkspaceApp>) {
    let Ok(entries) = fs::read_dir(apps_root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') || !entry.path().is_dir() {
            continue;
        }
        let manifest_path = entry.path().join(MANIFEST_FILE);
        if !manifest_path.is_file() {
            continue;
        }
        match read_manifest(&manifest_path) {
            Ok(app) => {
                by_slug.entry(app.slug.clone()).or_insert(app);
            }
            Err(error) => {
                log::warn!(
                    "[workspace-apps] skipping invalid manifest {}: {error}",
                    manifest_path.display()
                );
            }
        }
    }
}

pub fn list_all_saved_apps(data_dir: &Path) -> Vec<SavedWorkspaceApp> {
    let mut by_slug: HashMap<String, SavedWorkspaceApp> = HashMap::new();
    scan_apps_root(&global_saved_apps_root(data_dir), &mut by_slug);

    for (_, apps_dir) in AppsPaths::at(data_dir).existing_workspace_apps_dirs() {
        scan_apps_root(&apps_dir, &mut by_slug);
    }

    let mut apps: Vec<SavedWorkspaceApp> = by_slug.into_values().collect();
    apps.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.slug.cmp(&b.slug))
    });
    apps
}

fn inventory_directory(path: &Path) -> Result<fs::ReadDir, String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("cannot inspect {}: {error}", path.display()))?;
    if !metadata.file_type().is_dir() {
        return Err(format!("not a directory: {}", path.display()));
    }
    fs::read_dir(path).map_err(|error| format!("cannot inspect {}: {error}", path.display()))
}

fn inventory_apps_root(path: &Path, apps: &mut Vec<SavedWorkspaceApp>) -> Result<(), String> {
    let entries = inventory_directory(path)?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("read {}: {error}", path.display()))?;
        let kind = entry
            .file_type()
            .map_err(|error| format!("inspect {}: {error}", entry.path().display()))?;
        if kind.is_symlink() {
            return Err(format!("linked app entry {}", entry.path().display()));
        }
        if kind.is_dir() {
            let manifest = entry.path().join(MANIFEST_FILE);
            let metadata = fs::symlink_metadata(&manifest)
                .map_err(|error| format!("inspect {}: {error}", manifest.display()))?;
            if !metadata.file_type().is_file() {
                return Err(format!("not a regular manifest: {}", manifest.display()));
            }
            let app = read_manifest(&manifest)
                .map_err(|error| format!("inspect app manifest {}: {error}", manifest.display()))?;
            for scope in std::iter::once(&app.scope).chain(app.installed_scopes.iter()) {
                super::scope::validate_inventory_scope(scope)?;
            }
            super::scope::validate_inventory_team(app.bundled_by_team.as_deref())
                .map_err(|error| format!("{}: {error}", manifest.display()))?;
            apps.push(app);
        } else if !kind.is_file() {
            return Err(format!("unsupported app entry {}", entry.path().display()));
        }
    }
    Ok(())
}

/// Requires the caller to hold app-root and Team admission throughout the lifecycle decision.
pub fn inventory_saved_apps(data_dir: &Path) -> Result<Vec<SavedWorkspaceApp>, String> {
    let _root = inventory_directory(data_dir)?;
    let paths = AppsPaths::at(data_dir);
    let mut apps = Vec::new();
    inventory_apps_root(&paths.saved_apps_dir(), &mut apps)?;
    for workspace in inventory_directory(&paths.workspaces_root())? {
        let workspace = workspace.map_err(|error| format!("read workspaces: {error}"))?;
        let kind = workspace.file_type().map_err(|error| {
            format!("inspect workspace {}: {error}", workspace.path().display())
        })?;
        if kind.is_symlink() {
            return Err(format!("linked workspace {}", workspace.path().display()));
        }
        if kind.is_dir() {
            let apps_dir = workspace.path().join(super::paths::SAVED_APPS_DIR_NAME);
            match fs::symlink_metadata(&apps_dir) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(format!("inspect {}: {error}", apps_dir.display())),
                Ok(_) => inventory_apps_root(&apps_dir, &mut apps)?,
            }
        } else if !kind.is_file() {
            return Err(format!(
                "unsupported workspace entry {}",
                workspace.path().display()
            ));
        }
    }
    Ok(apps)
}

#[derive(Default)]
struct CopyStats {
    preserve_runtime_deps: bool,
    files: usize,
    bytes: u64,
    runtime_dep_files: usize,
    runtime_dep_bytes: u64,
}

const ALWAYS_SKIPPED_SAVE_DIR_NAMES: &[&str] = &["__pycache__", ".git", "target", ".domios-inbox"];
const RUNTIME_DEP_DIR_NAMES: &[&str] = &["node_modules", ".venv", "venv"];
const SKIPPED_SAVE_FILE_NAMES: &[&str] = &[".ds_store", "thumbs.db", ".git"];

fn matches_name_ignore_ascii_case(name: &std::ffi::OsStr, names: &[&str]) -> bool {
    name.to_str()
        .is_some_and(|text| names.iter().any(|skip| text.eq_ignore_ascii_case(skip)))
}

fn is_runtime_dep_dir(name: &std::ffi::OsStr) -> bool {
    matches_name_ignore_ascii_case(name, RUNTIME_DEP_DIR_NAMES)
}

fn should_skip_save_dir(name: &std::ffi::OsStr, preserve_runtime_deps: bool) -> bool {
    matches_name_ignore_ascii_case(name, ALWAYS_SKIPPED_SAVE_DIR_NAMES)
        || (!preserve_runtime_deps && is_runtime_dep_dir(name))
}

fn should_skip_save_file(name: &std::ffi::OsStr) -> bool {
    matches_name_ignore_ascii_case(name, SKIPPED_SAVE_FILE_NAMES)
}

fn copy_dir_bounded(
    canonical_root: &Path,
    src_dir: &Path,
    dst_dir: &Path,
    in_runtime_deps: bool,
    stats: &mut CopyStats,
) -> Result<(), WorkspaceAppError> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("create saved app dir: {e}")))?;
    let entries = fs::read_dir(src_dir)
        .map_err(|e| WorkspaceAppError::Internal(format!("read source app dir: {e}")))?;
    for entry in entries {
        let entry = entry
            .map_err(|e| WorkspaceAppError::Internal(format!("read source app entry: {e}")))?;
        let name = entry.file_name();
        if src_dir == canonical_root && name == MANIFEST_FILE {
            continue;
        }
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path)
            .map_err(|e| WorkspaceAppError::Internal(format!("inspect source app entry: {e}")))?;
        if meta.file_type().is_symlink() {
            if should_skip_save_dir(&name, stats.preserve_runtime_deps)
                || should_skip_save_file(&name)
            {
                continue;
            }
            let Ok(resolved) = src_path.canonicalize() else {
                continue;
            };
            if !resolved.starts_with(canonical_root) {
                continue;
            }
            let Ok(target_meta) = fs::metadata(&resolved) else {
                continue;
            };
            // Skip directory symlinks to prevent traversal loops during save.
            if !target_meta.is_file() {
                continue;
            }
            copy_regular_file(
                &resolved,
                &dst_dir.join(&name),
                target_meta.len(),
                in_runtime_deps,
                stats,
            )?;
            continue;
        }
        if meta.is_dir() {
            if should_skip_save_dir(&name, stats.preserve_runtime_deps) {
                continue;
            }
            let child_in_runtime_deps = in_runtime_deps || is_runtime_dep_dir(&name);
            copy_dir_bounded(
                canonical_root,
                &src_path,
                &dst_dir.join(&name),
                child_in_runtime_deps,
                stats,
            )?;
        } else if meta.is_file() {
            if should_skip_save_file(&name) {
                continue;
            }
            copy_regular_file(
                &src_path,
                &dst_dir.join(&name),
                meta.len(),
                in_runtime_deps,
                stats,
            )?;
        }
    }
    Ok(())
}

fn copy_regular_file(
    src: &Path,
    dst: &Path,
    len: u64,
    in_runtime_deps: bool,
    stats: &mut CopyStats,
) -> Result<(), WorkspaceAppError> {
    if in_runtime_deps {
        stats.runtime_dep_files = stats.runtime_dep_files.saturating_add(1);
        if stats.runtime_dep_files > MAX_RUNTIME_DEP_FILES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Saved app runtime dependencies exceed the {MAX_RUNTIME_DEP_FILES}-file limit"
            )));
        }
        stats.runtime_dep_bytes = stats.runtime_dep_bytes.saturating_add(len);
        if stats.runtime_dep_bytes > MAX_RUNTIME_DEP_BYTES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Saved app runtime dependencies exceed the {} MiB size limit",
                MAX_RUNTIME_DEP_BYTES / (1024 * 1024)
            )));
        }
    } else {
        stats.files = stats.files.saturating_add(1);
        if stats.files > MAX_SAVE_FILES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Saved app exceeds the {MAX_SAVE_FILES}-file limit"
            )));
        }
        stats.bytes = stats.bytes.saturating_add(len);
        if stats.bytes > MAX_SAVE_BYTES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Saved app exceeds the {} MiB size limit",
                MAX_SAVE_BYTES / (1024 * 1024)
            )));
        }
    }
    fs::copy(src, dst).map_err(|e| {
        WorkspaceAppError::Internal(format!("copy app file {}: {e}", src.display()))
    })?;
    Ok(())
}

fn clean_display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

pub fn save_dir_app(
    data_dir: &Path,
    source_dir: &Path,
    entry: &str,
    manifest: SavedWorkspaceApp,
) -> Result<(PathBuf, SavedWorkspaceApp), WorkspaceAppError> {
    save_dir_app_with_hooks(data_dir, source_dir, entry, manifest, || {}, || {})
}

pub fn save_dir_app_with_before_commit(
    data_dir: &Path,
    source_dir: &Path,
    entry: &str,
    manifest: SavedWorkspaceApp,
    before_commit: impl FnOnce(),
) -> Result<(PathBuf, SavedWorkspaceApp), WorkspaceAppError> {
    save_dir_app_with_hooks(data_dir, source_dir, entry, manifest, before_commit, || {})
}

pub fn save_dir_app_with_hooks(
    data_dir: &Path,
    source_dir: &Path,
    entry: &str,
    manifest: SavedWorkspaceApp,
    before_commit: impl FnOnce(),
    on_commit_failed: impl FnOnce(),
) -> Result<(PathBuf, SavedWorkspaceApp), WorkspaceAppError> {
    save_dir_app_with_admission(
        data_dir,
        source_dir,
        entry,
        manifest,
        before_commit,
        on_commit_failed,
        |commit| commit(),
    )
}

pub(super) fn save_dir_app_with_admission(
    data_dir: &Path,
    source_dir: &Path,
    entry: &str,
    mut manifest: SavedWorkspaceApp,
    before_commit: impl FnOnce(),
    on_commit_failed: impl FnOnce(),
    admit: impl FnOnce(
        &mut dyn FnMut() -> Result<(), WorkspaceAppError>,
    ) -> Result<(), WorkspaceAppError>,
) -> Result<(PathBuf, SavedWorkspaceApp), WorkspaceAppError> {
    let apps_root = global_saved_apps_root(data_dir);
    let target_dir = global_saved_app_dir(data_dir, &manifest.slug)?;
    fs::create_dir_all(&apps_root)
        .map_err(|e| WorkspaceAppError::Internal(format!("create saved apps root: {e}")))?;

    let canonical_source = source_dir.canonicalize().map_err(|e| {
        WorkspaceAppError::BadRequest(format!("App source directory is unreadable: {e}"))
    })?;
    if !canonical_source.is_dir() {
        return Err(WorkspaceAppError::BadRequest(
            "App source path is not a directory".into(),
        ));
    }

    let same_dir = target_dir
        .canonicalize()
        .is_ok_and(|canonical_target| canonical_target == canonical_source);

    manifest.source = WorkspaceAppSource::Dir {
        path: clean_display_path(&target_dir),
        entry: entry.to_string(),
    };

    if same_dir {
        before_commit();
        let mut attempted = false;
        let result = {
            let mut commit = || {
                if std::mem::replace(&mut attempted, true) {
                    return Err(WorkspaceAppError::Internal(
                        "App commit attempted twice".into(),
                    ));
                }
                write_manifest(&target_dir, &manifest)
            };
            admit(&mut commit)
        };
        let result = if result.is_ok() && !attempted {
            Err(WorkspaceAppError::Internal(
                "App commit was not attempted".into(),
            ))
        } else {
            result
        };
        if let Err(error) = result {
            on_commit_failed();
            return Err(error);
        }
        return Ok((target_dir, manifest));
    }

    let staging = apps_root.join(format!(".tmp-save-{}", uuid::Uuid::new_v4()));
    let mut stats = CopyStats {
        preserve_runtime_deps: manifest.backend.is_some(),
        ..CopyStats::default()
    };
    if let Err(error) = copy_dir_bounded(
        &canonical_source,
        &canonical_source,
        &staging,
        false,
        &mut stats,
    ) {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }
    if let Err(error) = write_manifest(&staging, &manifest) {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }

    // Stop any backends holding directory/file handles inside target_dir before swapping.
    before_commit();

    let mut backup = None;
    let mut attempted = false;
    let result = {
        let mut commit = || {
            if std::mem::replace(&mut attempted, true) {
                return Err(WorkspaceAppError::Internal(
                    "App commit attempted twice".into(),
                ));
            }
            match fs::symlink_metadata(&target_dir) {
                Ok(_) => {
                    let backup_path = apps_root.join(format!(".tmp-old-{}", uuid::Uuid::new_v4()));
                    fs::rename(&target_dir, &backup_path).map_err(|error| {
                        WorkspaceAppError::Internal(format!("stage previous saved app: {error}"))
                    })?;
                    backup = Some(backup_path);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(WorkspaceAppError::Internal(format!(
                        "inspect saved app target: {error}"
                    )))
                }
            }
            if let Err(error) = fs::rename(&staging, &target_dir) {
                if let Some(backup_path) = backup.take() {
                    if let Err(rollback) = fs::rename(&backup_path, &target_dir) {
                        return Err(WorkspaceAppError::Internal(format!(
                        "commit saved app directory: {error}; restore previous directory: {rollback}"
                    )));
                    }
                }
                return Err(WorkspaceAppError::Internal(format!(
                    "commit saved app directory: {error}"
                )));
            }
            Ok(())
        };
        admit(&mut commit)
    };
    let result = if result.is_ok() && !attempted {
        Err(WorkspaceAppError::Internal(
            "App commit was not attempted".into(),
        ))
    } else {
        result
    };
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&staging);
        on_commit_failed();
        return Err(error);
    }
    if let Some(backup_path) = backup {
        let _ = fs::remove_dir_all(&backup_path);
    }
    Ok((target_dir, manifest))
}

pub fn save_url_app(
    data_dir: &Path,
    manifest: SavedWorkspaceApp,
) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    save_url_app_with_admission(data_dir, manifest, |commit| commit())
}

pub(super) fn save_url_app_with_admission(
    data_dir: &Path,
    manifest: SavedWorkspaceApp,
    admit: impl FnOnce(
        &mut dyn FnMut() -> Result<(), WorkspaceAppError>,
    ) -> Result<(), WorkspaceAppError>,
) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    let target_dir = global_saved_app_dir(data_dir, &manifest.slug)?;
    let mut attempted = false;
    let result = {
        let mut commit = || {
            if std::mem::replace(&mut attempted, true) {
                return Err(WorkspaceAppError::Internal(
                    "App commit attempted twice".into(),
                ));
            }
            fs::create_dir_all(&target_dir)
                .map_err(|e| WorkspaceAppError::Internal(format!("create saved app dir: {e}")))?;
            write_manifest(&target_dir, &manifest)
        };
        admit(&mut commit)
    };
    result?;
    if !attempted {
        return Err(WorkspaceAppError::Internal(
            "App commit was not attempted".into(),
        ));
    }
    Ok(manifest)
}

pub(super) fn contained_app_dir(
    apps_root: &Path,
    target_dir: &Path,
) -> Result<Option<PathBuf>, WorkspaceAppError> {
    match fs::symlink_metadata(target_dir) {
        Ok(metadata) if metadata.file_type().is_dir() => {}
        Ok(_) => {
            return Err(WorkspaceAppError::Forbidden(
                "Saved app path is not a directory".into(),
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(WorkspaceAppError::Internal(format!(
                "inspect app directory: {error}"
            )));
        }
    }
    let canonical_root = apps_root
        .canonicalize()
        .map_err(|e| WorkspaceAppError::Internal(format!("canonicalize saved apps root: {e}")))?;
    let canonical_target = target_dir
        .canonicalize()
        .map_err(|e| WorkspaceAppError::Internal(format!("canonicalize saved app dir: {e}")))?;
    if canonical_target.parent() != Some(canonical_root.as_path()) {
        return Err(WorkspaceAppError::Forbidden(
            "Saved app path escaped apps directory".into(),
        ));
    }
    Ok(Some(canonical_target))
}

fn remove_contained_app_dir(
    apps_root: &Path,
    target_dir: &Path,
) -> Result<bool, WorkspaceAppError> {
    let Some(canonical_target) = contained_app_dir(apps_root, target_dir)? else {
        return Ok(false);
    };
    fs::remove_dir_all(&canonical_target)
        .map_err(|e| WorkspaceAppError::Internal(format!("delete saved app directory: {e}")))?;
    Ok(true)
}

/// Removes the data and ephemeral directories a deleted app owned.
pub fn delete_app_runtime_dirs(
    data_dir: &Path,
    slug: Option<&str>,
    app_ids: &[&str],
) -> Result<(), WorkspaceAppError> {
    let paths = AppsPaths::at(data_dir);
    let data_root = paths.apps_data_root();
    if let Some(slug) = slug {
        validate_slug(slug)?;
        remove_contained_app_dir(&data_root, &data_root.join(slug))?;
    }
    for id in app_ids {
        // Legacy ids that are not one plain path segment never named a directory.
        let Ok(ephemeral) = paths.ephemeral_app_dir(id) else {
            continue;
        };
        remove_contained_app_dir(&data_root, &data_root.join(id))?;
        remove_contained_app_dir(&paths.ephemeral_apps_root(), &ephemeral)?;
    }
    Ok(())
}

pub(super) fn saved_app_delete_candidates(
    data_dir: &Path,
    slug: &str,
    preferred_workspace_id: Option<&str>,
) -> Result<Vec<(PathBuf, PathBuf)>, WorkspaceAppError> {
    validate_slug(slug)?;
    let mut candidates = vec![(
        global_saved_apps_root(data_dir),
        global_saved_app_dir(data_dir, slug)?,
    )];
    if let Some(ws) = preferred_workspace_id.filter(|s| !s.is_empty()) {
        candidates.push((
            legacy_saved_apps_root(data_dir, ws)?,
            legacy_saved_app_dir(data_dir, ws, slug)?,
        ));
    }
    for (_, root) in AppsPaths::at(data_dir).existing_workspace_apps_dirs() {
        let target = root.join(slug);
        if !candidates.iter().any(|(_, known)| known == &target) {
            candidates.push((root, target));
        }
    }
    Ok(candidates)
}

pub fn delete_saved_app_by_slug(
    data_dir: &Path,
    slug: &str,
    preferred_workspace_id: Option<&str>,
) -> Result<bool, WorkspaceAppError> {
    let mut removed = false;
    for (root, target) in saved_app_delete_candidates(data_dir, slug, preferred_workspace_id)? {
        removed |= remove_contained_app_dir(&root, &target)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests;

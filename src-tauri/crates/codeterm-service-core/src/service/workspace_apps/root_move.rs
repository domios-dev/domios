use std::fmt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::backend::{start_backend_for_app, ManagedBackend};
use super::paths::{
    clean_display_path, expand_tilde, is_strictly_inside, normalize_lexical, paths_equal, AppsPaths,
};
use super::registry::{
    emit_app_updated, emit_apps_changed, refresh_controller_title, WorkspaceAppsRegistry,
};
use super::types::{AppBackendRuntimeInfo, AppBackendStatus, WorkspaceAppSource};
use super::validation::is_windows_reserved_name;
use crate::config::{self, ConfigState};
use crate::service::team_lifecycle_admission::AppRootEpoch;
use crate::service::ServiceContext;

mod fs_ops;
mod kept;
pub use fs_ops::{preflight_target_dir, verify_copied_tree, TargetState};

const MAX_ROOT_PATH_LEN: usize = 4096;

pub const APPS_ROOT_MOVE_PROGRESS_EVENT: &str = "workspace-app-root-move-progress";
pub const APPS_ROOT_CHANGED_EVENT: &str = "workspace-app-root-changed";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AppsRootMoveError {
    InvalidPath(String),
    TargetInsideSource(String),
    TargetNotEmpty(String),
    TargetNotWritable(String),
    MoveInProgress(String),
    VerificationFailed(String),
    NotFound(String),
    Forbidden(String),
    Io(String),
}

impl AppsRootMoveError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPath(_) => "invalid_path",
            Self::TargetInsideSource(_) => "target_inside_source",
            Self::TargetNotEmpty(_) => "target_not_empty",
            Self::TargetNotWritable(_) => "target_not_writable",
            Self::MoveInProgress(_) => "move_in_progress",
            Self::VerificationFailed(_) => "verification_failed",
            Self::NotFound(_) => "not_found",
            Self::Forbidden(_) => "apps_root_forbidden",
            Self::Io(_) => "io_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::InvalidPath(msg)
            | Self::TargetInsideSource(msg)
            | Self::TargetNotEmpty(msg)
            | Self::TargetNotWritable(msg)
            | Self::MoveInProgress(msg)
            | Self::VerificationFailed(msg)
            | Self::NotFound(msg)
            | Self::Forbidden(msg)
            | Self::Io(msg) => msg,
        }
    }
}

impl fmt::Display for AppsRootMoveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for AppsRootMoveError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AppsRootMovePlan {
    Noop {
        root: PathBuf,
    },
    Move {
        from: PathBuf,
        to: PathBuf,
        to_is_default: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppsRootStatus {
    pub root: String,
    pub default_root: String,
    pub is_default: bool,
    pub saved_dir: String,
    pub data_dir: String,
    pub runtime_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_root: Option<String>,
    pub move_in_progress: bool,
    /// Diagnostics for the Workspace App origin port (`apps.origin_port`).
    #[serde(default)]
    pub origin_port: super::app_server::OriginPortStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppsRootMoveProgress {
    pub phase: String,
    pub from_root: String,
    pub to_root: String,
    pub files_copied: usize,
    pub total_files: usize,
    pub bytes_copied: u64,
    pub total_bytes: u64,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoveAppsRootResponse {
    pub changed: bool,
    pub root: String,
    pub default_root: String,
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_root: Option<String>,
    pub files_copied: usize,
    pub bytes_copied: u64,
    pub verified_sha256: String,
    pub backends_restarted: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backends_failed: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeletePreviousAppsRootResponse {
    pub ok: bool,
    pub deleted_root: String,
    pub removed_entries: usize,
}

pub fn parse_and_validate_target_path(
    raw: Option<&str>,
    default_root: &Path,
    home_dir: Option<&Path>,
) -> Result<(PathBuf, bool), AppsRootMoveError> {
    let clean_default = normalize_lexical(default_root);
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((clean_default, true));
    };
    if trimmed.len() > MAX_ROOT_PATH_LEN
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        return Err(AppsRootMoveError::InvalidPath(
            "Apps folder path must be valid without control characters".into(),
        ));
    }
    for segment in trimmed.split(['/', '\\']) {
        if segment == ".." {
            return Err(AppsRootMoveError::InvalidPath(
                "Apps folder path must not contain '..' traversal segments".into(),
            ));
        }
        let cleaned_seg = segment.trim_end_matches([' ', '.']);
        if !cleaned_seg.is_empty() && is_windows_reserved_name(cleaned_seg) {
            return Err(AppsRootMoveError::InvalidPath(format!(
                "Apps folder path contains reserved device name '{segment}'"
            )));
        }
    }
    let expanded = expand_tilde(trimmed, home_dir);
    if !expanded.is_absolute() {
        return Err(AppsRootMoveError::InvalidPath(
            "Apps folder path must be an absolute directory path".into(),
        ));
    }
    let normalized = normalize_lexical(&expanded);
    if normalized
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(AppsRootMoveError::InvalidPath(
            "Apps folder path must not contain '..' traversal segments".into(),
        ));
    }
    let is_default = paths_equal(&normalized, &clean_default);
    Ok((
        if is_default {
            clean_default
        } else {
            normalized
        },
        is_default,
    ))
}

pub fn plan_apps_root_move(
    current_root: &Path,
    target_root: &Path,
    default_root: &Path,
) -> Result<AppsRootMovePlan, AppsRootMoveError> {
    let from = normalize_lexical(current_root);
    let to = normalize_lexical(target_root);
    let default_norm = normalize_lexical(default_root);

    if paths_equal(&from, &to) {
        return Ok(AppsRootMovePlan::Noop { root: from });
    }
    if is_strictly_inside(&to, &from) {
        return Err(AppsRootMoveError::TargetInsideSource(format!(
            "Target folder '{}' cannot be inside the current apps folder '{}'",
            clean_display_path(&to),
            clean_display_path(&from)
        )));
    }
    if is_strictly_inside(&from, &to) {
        return Err(AppsRootMoveError::TargetInsideSource(format!(
            "Target folder '{}' overlaps the current apps folder '{}'",
            clean_display_path(&to),
            clean_display_path(&from)
        )));
    }
    Ok(AppsRootMovePlan::Move {
        from,
        to_is_default: paths_equal(&to, &default_norm),
        to,
    })
}

struct MoveFlagGuard<'a>(&'a AtomicBool);

impl Drop for MoveFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn persist_apps_config(
    svc: &ServiceContext,
    config_path: Option<&Path>,
    update: impl FnOnce(&mut codeterm_types::config::schema::AppConfig) -> Result<(), String>,
) -> Result<codeterm_types::config::schema::AppConfig, AppsRootMoveError> {
    let config_state = svc.try_ext::<ConfigState>().ok_or_else(|| {
        AppsRootMoveError::Io("Configuration state is unavailable on this daemon".into())
    })?;
    let updated = match config_path {
        Some(path) => config::update_config_and_apply_at(path, config_state, update),
        None => config::update_config_and_apply(config_state, update),
    }
    .map_err(AppsRootMoveError::Io)?;
    Ok(updated)
}

fn with_valid_root_cutover<T>(
    svc: &ServiceContext,
    epoch: &AppRootEpoch,
    cutover: impl FnOnce() -> Result<T, AppsRootMoveError>,
) -> Result<T, AppsRootMoveError> {
    svc.with_app_root_write(|write| {
        if !write.unchanged_since(epoch) {
            return Err(AppsRootMoveError::VerificationFailed(
                "Apps changed while the folder was being copied".into(),
            ));
        }
        cutover()
    })
    .map_err(AppsRootMoveError::Io)?
}

fn emit_progress(svc: &ServiceContext, progress: &AppsRootMoveProgress) {
    if let Ok(value) = serde_json::to_value(progress) {
        svc.ui.emit(APPS_ROOT_MOVE_PROGRESS_EVENT, value);
    }
}

impl WorkspaceAppsRegistry {
    pub fn apps_root_status(&self, svc: &ServiceContext) -> AppsRootStatus {
        let paths = AppsPaths::from_service(svc);
        let previous_root = svc
            .try_ext::<ConfigState>()
            .and_then(|cfg| cfg.lock().apps.previous_root().map(str::to_owned));
        AppsRootStatus {
            root: clean_display_path(paths.root()),
            default_root: clean_display_path(paths.default_root()),
            is_default: !paths.is_custom(),
            saved_dir: clean_display_path(&paths.saved_apps_dir()),
            data_dir: clean_display_path(&paths.apps_data_root()),
            runtime_dir: clean_display_path(&paths.ephemeral_apps_root()),
            previous_root,
            move_in_progress: self.move_in_progress.load(Ordering::Acquire),
            origin_port: self.origin_port_status(svc),
        }
    }

    fn stop_all_backends_for_root_move(&self) -> Vec<String> {
        let (all_ids, stopped_backend_ids, backends): (
            Vec<String>,
            Vec<String>,
            Vec<Arc<ManagedBackend>>,
        ) = {
            let mut guard = self.inner.lock();
            let mut all_ids = Vec::with_capacity(guard.active.len());
            let mut backend_ids = Vec::new();
            let mut backends = Vec::new();
            for (id, entry) in guard.active.iter_mut() {
                entry.watch_generation = entry.watch_generation.saturating_add(1);
                all_ids.push(id.clone());
                if let Some(backend) = entry.backend.take() {
                    backend_ids.push(id.clone());
                    backends.push(backend);
                }
            }
            (all_ids, backend_ids, backends)
        };
        for id in &all_ids {
            self.unregister_app_watch(id);
        }
        for backend in backends {
            backend.stop();
        }
        stopped_backend_ids
    }

    /// Fails when a running instance uses an existing path that the new root lacks.
    fn check_active_instance_paths(
        &self,
        old_root: &Path,
        new_root: &Path,
    ) -> Result<(), AppsRootMoveError> {
        let old_canonical = old_root.canonicalize().ok();
        let used: Vec<(String, PathBuf)> = {
            let guard = self.inner.lock();
            let mut used = Vec::new();
            for (id, entry) in guard.active.iter() {
                let source = match &entry.instance.source {
                    WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
                    WorkspaceAppSource::Url { watch_path, .. } => {
                        watch_path.as_deref().map(PathBuf::from)
                    }
                    _ => None,
                };
                let cwd = entry
                    .instance
                    .backend
                    .as_ref()
                    .and_then(|spec| spec.cwd.as_deref())
                    .map(PathBuf::from)
                    .filter(|path| path.is_absolute());
                let paths = [
                    source,
                    cwd,
                    entry.ephemeral_dir.clone(),
                    entry.backend_base_dir.clone(),
                ];
                used.extend(paths.into_iter().flatten().map(|path| (id.clone(), path)));
            }
            used
        };
        for (id, path) in used {
            let Some(next) =
                fs_ops::planned_rebase(&path, old_root, old_canonical.as_deref(), new_root)
            else {
                continue;
            };
            if path.exists() && !next.exists() {
                return Err(AppsRootMoveError::VerificationFailed(format!(
                    "Running app '{id}' would lose '{}': '{}' does not exist after the move",
                    clean_display_path(&path),
                    clean_display_path(&next)
                )));
            }
        }
        Ok(())
    }

    fn rebase_active_instances(
        &self,
        old_root: &Path,
        new_root: &Path,
    ) -> Vec<(String, WorkspaceAppSource)> {
        let old_canonical = old_root.canonicalize().ok();
        {
            let mut guard = self.inner.lock();
            let mut changed = Vec::new();
            for (id, entry) in guard.active.iter_mut() {
                let mut touched = fs_ops::rewrite_source_paths(
                    &mut entry.instance.source,
                    old_root,
                    old_canonical.as_deref(),
                    new_root,
                );
                if let Some(eph) = entry.ephemeral_dir.as_mut() {
                    if let Some(rebased) =
                        fs_ops::rebase_under_root(eph, old_root, old_canonical.as_deref(), new_root)
                    {
                        *eph = rebased;
                        touched = true;
                    }
                }
                if let Some(base) = entry.backend_base_dir.as_mut() {
                    if let Some(rebased) = fs_ops::rebase_under_root(
                        base,
                        old_root,
                        old_canonical.as_deref(),
                        new_root,
                    ) {
                        *base = rebased;
                        touched = true;
                    }
                }
                if let Some(spec) = entry.instance.backend.as_mut() {
                    if let Some(cwd) = spec.cwd.as_deref() {
                        let cwd_path = Path::new(cwd);
                        if cwd_path.is_absolute() {
                            if let Some(rebased) = fs_ops::rebase_under_root(
                                cwd_path,
                                old_root,
                                old_canonical.as_deref(),
                                new_root,
                            ) {
                                spec.cwd = Some(clean_display_path(&rebased));
                                touched = true;
                            }
                        }
                    }
                }
                if touched {
                    entry.instance.revision = entry.instance.revision.saturating_add(1);
                    changed.push((id.clone(), entry.instance.source.clone()));
                }
            }
            changed
        }
    }

    fn restart_backends_after_root_move(
        &self,
        svc: &ServiceContext,
        stopped_ids: &[String],
    ) -> (usize, Vec<String>) {
        let apps_paths = AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();
        let all_watch_sources: Vec<(String, WorkspaceAppSource)> = {
            let guard = self.inner.lock();
            guard
                .active
                .iter()
                .map(|(id, entry)| (id.clone(), entry.instance.source.clone()))
                .collect()
        };
        for (id, source) in all_watch_sources {
            self.sync_app_watch(svc, &id, &source);
        }

        let mut restarted = 0usize;
        let mut failed = Vec::new();
        let mut touched_workspaces = Vec::new();

        for id in stopped_ids {
            let launch_info = {
                let guard = self.inner.lock();
                guard.active.get(id).and_then(|entry| {
                    let spec = entry.instance.backend.clone()?;
                    let app_dir = match &entry.instance.source {
                        WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
                        WorkspaceAppSource::Backend => entry.backend_base_dir.clone(),
                        _ => None,
                    };
                    Some((
                        entry.instance.slug.clone(),
                        spec,
                        app_dir,
                        entry.backend_base_dir.clone(),
                        entry.instance.serve_url.clone(),
                    ))
                })
            };
            let Some((slug, spec, app_dir, fallback_base, serve_url)) = launch_info else {
                continue;
            };
            match start_backend_for_app(
                &spec,
                id,
                slug.as_deref(),
                app_dir.as_deref(),
                fallback_base.as_deref(),
                apps_root,
                Some(&serve_url),
            ) {
                Ok((backend, resolved_base)) => {
                    let runtime = backend.runtime_info();
                    let updated = {
                        let mut guard = self.inner.lock();
                        if let Some(entry) = guard.active.get_mut(id) {
                            entry.backend = Some(Arc::clone(&backend));
                            entry.backend_base_dir = Some(resolved_base);
                            entry.instance.backend_runtime = Some(runtime);
                            Some(entry.instance.clone())
                        } else {
                            None
                        }
                    };
                    if let Some(mut inst) = updated {
                        self.attach_backend_exit_listener(svc, id, &backend);
                        self.persist_app(svc, id);
                        refresh_controller_title(svc, &mut inst);
                        if !touched_workspaces.contains(&inst.workspace_id) {
                            touched_workspaces.push(inst.workspace_id.clone());
                        }
                        emit_app_updated(svc, &inst);
                        restarted += 1;
                    } else {
                        backend.stop();
                    }
                }
                Err(err) => {
                    log::warn!(
                        "[workspace-apps] failed to restart backend for '{id}' after apps folder move: {err}"
                    );
                    let mut guard = self.inner.lock();
                    if let Some(entry) = guard.active.get_mut(id) {
                        entry.instance.backend_runtime = Some(AppBackendRuntimeInfo {
                            status: AppBackendStatus::Failed,
                            requirement: None,
                            port: None,
                            exit_code: None,
                            error: Some(err.to_string()),
                        });
                        if !touched_workspaces.contains(&entry.instance.workspace_id) {
                            touched_workspaces.push(entry.instance.workspace_id.clone());
                        }
                    }
                    failed.push(format!("{id}: {err}"));
                }
            }
        }

        for ws_id in touched_workspaces {
            emit_apps_changed(svc, &ws_id);
        }
        (restarted, failed)
    }

    pub fn move_apps_root(
        &self,
        svc: &ServiceContext,
        target_path: Option<&str>,
    ) -> Result<MoveAppsRootResponse, AppsRootMoveError> {
        self.move_apps_root_at(svc, None, target_path)
    }

    pub fn move_apps_root_at(
        &self,
        svc: &ServiceContext,
        config_path: Option<&Path>,
        target_path: Option<&str>,
    ) -> Result<MoveAppsRootResponse, AppsRootMoveError> {
        if self
            .move_in_progress
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(AppsRootMoveError::MoveInProgress(
                "An apps folder move is already in progress".into(),
            ));
        }
        let _flag_guard = MoveFlagGuard(&self.move_in_progress);

        let root_epoch = svc
            .with_app_root_write(|write| write.epoch())
            .map_err(AppsRootMoveError::Io)?;

        let current_paths = AppsPaths::from_service(svc);
        let default_root = current_paths.default_root().to_path_buf();
        let (target_root, _) = parse_and_validate_target_path(
            target_path,
            &default_root,
            dirs::home_dir().as_deref(),
        )?;
        let plan = plan_apps_root_move(current_paths.root(), &target_root, &default_root)?;

        let (from, to, to_is_default) = match plan {
            AppsRootMovePlan::Noop { root } => {
                let previous_root = svc
                    .try_ext::<ConfigState>()
                    .and_then(|cfg| cfg.lock().apps.previous_root().map(str::to_owned));
                return Ok(MoveAppsRootResponse {
                    changed: false,
                    root: clean_display_path(&root),
                    default_root: clean_display_path(&default_root),
                    is_default: paths_equal(&root, &default_root),
                    previous_root,
                    files_copied: 0,
                    bytes_copied: 0,
                    verified_sha256: String::new(),
                    backends_restarted: 0,
                    backends_failed: Vec::new(),
                });
            }
            AppsRootMovePlan::Move {
                from,
                to,
                to_is_default,
            } => (from, to, to_is_default),
        };

        let from_display = clean_display_path(&from);
        let to_display = clean_display_path(&to);

        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "validating".into(),
                from_root: from_display.clone(),
                to_root: to_display.clone(),
                files_copied: 0,
                total_files: 0,
                bytes_copied: 0,
                total_bytes: 0,
                message: "Checking target folder…".into(),
            },
        );

        let target_state = preflight_target_dir(&from, &to, to_is_default)?;
        let created_target_root = target_state == TargetState::Missing;

        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "stopping_backends".into(),
                from_root: from_display.clone(),
                to_root: to_display.clone(),
                files_copied: 0,
                total_files: 0,
                bytes_copied: 0,
                total_bytes: 0,
                message: "Stopping running app backends…".into(),
            },
        );
        let stopped_ids = self.stop_all_backends_for_root_move();

        let (files, dirs, total_bytes, any_managed_exists) =
            match fs_ops::collect_source_snapshot(&from) {
                Ok(snapshot) => snapshot,
                Err(err) => {
                    let _ = self.restart_backends_after_root_move(svc, &stopped_ids);
                    return Err(err);
                }
            };
        let total_files = files.len();

        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "copying".into(),
                from_root: from_display.clone(),
                to_root: to_display.clone(),
                files_copied: 0,
                total_files,
                bytes_copied: 0,
                total_bytes,
                message: format!("Copying {total_files} file(s)…"),
            },
        );

        let aside = if target_state == TargetState::KeptOriginal {
            match kept::SetAside::take(&to) {
                Ok(aside) => aside,
                Err(err) => {
                    let _ = self.restart_backends_after_root_move(svc, &stopped_ids);
                    return Err(err);
                }
            }
        } else {
            kept::SetAside::default()
        };
        let abort = |aside: kept::SetAside, err: AppsRootMoveError| {
            fs_ops::rollback_target(&to, to_is_default, created_target_root);
            aside.restore();
            let _ = self.restart_backends_after_root_move(svc, &stopped_ids);
            err
        };

        let copied =
            match fs_ops::copy_and_hash_all(&files, &dirs, &to, total_bytes, |done, bytes| {
                emit_progress(
                    svc,
                    &AppsRootMoveProgress {
                        phase: "copying".into(),
                        from_root: from_display.clone(),
                        to_root: to_display.clone(),
                        files_copied: done,
                        total_files,
                        bytes_copied: bytes,
                        total_bytes,
                        message: format!("Copying files ({done}/{total_files})…"),
                    },
                );
            }) {
                Ok(copied) => copied,
                Err(err) => return Err(abort(aside, err)),
            };

        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "verifying".into(),
                from_root: from_display.clone(),
                to_root: to_display.clone(),
                files_copied: total_files,
                total_files,
                bytes_copied: total_bytes,
                total_bytes,
                message: format!("Verifying {total_files} file(s)…"),
            },
        );

        let verified_sha256 = match verify_copied_tree(&to, &copied) {
            Ok(hash) => hash,
            Err(err) => return Err(abort(aside, err)),
        };

        if let Err(err) = fs_ops::rewrite_copied_manifests(&from, &to)
            .and_then(|()| self.check_active_instance_paths(&from, &to))
        {
            return Err(abort(aside, err));
        }

        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "switching".into(),
                from_root: from_display.clone(),
                to_root: to_display.clone(),
                files_copied: total_files,
                total_files,
                bytes_copied: total_bytes,
                total_bytes,
                message: "Switching apps folder…".into(),
            },
        );

        let next_previous = if any_managed_exists {
            Some(from_display.clone())
        } else {
            None
        };
        let next_config_root = (!to_is_default).then(|| to_display.clone());

        let switched = with_valid_root_cutover(svc, &root_epoch, || {
            if !paths_equal(AppsPaths::from_service(svc).root(), &from) {
                return Err(AppsRootMoveError::VerificationFailed(
                    "Apps root changed while the folder was being copied".into(),
                ));
            }
            let cfg = persist_apps_config(svc, config_path, |cfg| {
                cfg.apps.root = next_config_root.clone();
                if let Some(prev) = next_previous.clone() {
                    cfg.apps.previous_root = Some(prev);
                }
                Ok(())
            })?;
            Ok((cfg, self.rebase_active_instances(&from, &to)))
        });
        let (updated_cfg, rebased) = match switched {
            Ok(result) => result,
            Err(err) => return Err(abort(aside, err)),
        };

        aside.discard();
        kept::forget_original(&to);
        if any_managed_exists {
            kept::record_original(&from, &verified_sha256);
        }

        for (id, source) in rebased {
            self.sync_app_watch(svc, &id, &source);
            self.persist_app(svc, &id);
        }

        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "restarting_backends".into(),
                from_root: from_display.clone(),
                to_root: to_display.clone(),
                files_copied: total_files,
                total_files,
                bytes_copied: total_bytes,
                total_bytes,
                message: "Restarting app backends…".into(),
            },
        );

        let (backends_restarted, backends_failed) =
            self.restart_backends_after_root_move(svc, &stopped_ids);

        svc.ui.emit(
            "config-changed",
            serde_json::to_value(&updated_cfg).unwrap_or_default(),
        );
        emit_apps_changed(svc, "");
        svc.ui.emit(
            APPS_ROOT_CHANGED_EVENT,
            json!({
                "root": to_display,
                "default_root": clean_display_path(&default_root),
                "is_default": to_is_default,
                "previous_root": updated_cfg.apps.previous_root(),
            }),
        );
        emit_progress(
            svc,
            &AppsRootMoveProgress {
                phase: "done".into(),
                from_root: from_display,
                to_root: to_display.clone(),
                files_copied: total_files,
                total_files,
                bytes_copied: total_bytes,
                total_bytes,
                message: "Apps folder moved.".into(),
            },
        );

        Ok(MoveAppsRootResponse {
            changed: true,
            root: to_display,
            default_root: clean_display_path(&default_root),
            is_default: to_is_default,
            previous_root: updated_cfg.apps.previous_root().map(str::to_owned),
            files_copied: total_files,
            bytes_copied: total_bytes,
            verified_sha256,
            backends_restarted,
            backends_failed,
        })
    }

    pub fn delete_previous_apps_root(
        &self,
        svc: &ServiceContext,
    ) -> Result<DeletePreviousAppsRootResponse, AppsRootMoveError> {
        self.delete_previous_apps_root_at(svc, None)
    }

    pub fn delete_previous_apps_root_at(
        &self,
        svc: &ServiceContext,
        config_path: Option<&Path>,
    ) -> Result<DeletePreviousAppsRootResponse, AppsRootMoveError> {
        if self
            .move_in_progress
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(AppsRootMoveError::MoveInProgress(
                "An apps folder move is already in progress".into(),
            ));
        }
        let _flag_guard = MoveFlagGuard(&self.move_in_progress);

        let previous_raw = svc
            .try_ext::<ConfigState>()
            .and_then(|cfg| cfg.lock().apps.previous_root().map(str::to_owned))
            .ok_or_else(|| {
                AppsRootMoveError::NotFound(
                    "No previous apps folder is waiting for deletion".into(),
                )
            })?;

        let current_paths = AppsPaths::from_service(svc);
        let prev_path = normalize_lexical(Path::new(&previous_raw));
        if paths_equal(&prev_path, current_paths.root()) {
            return Err(AppsRootMoveError::Forbidden(
                "Refusing to delete the active apps folder".into(),
            ));
        }
        if let (Ok(canon_prev), Ok(canon_curr)) = (
            prev_path.canonicalize(),
            current_paths.root().canonicalize(),
        ) {
            if paths_equal(&canon_prev, &canon_curr) {
                return Err(AppsRootMoveError::Forbidden(
                    "Refusing to delete the active apps folder".into(),
                ));
            }
        }

        let is_default_data_dir = paths_equal(&prev_path, current_paths.default_root());
        kept::forget_original(&prev_path);
        let removed_entries = fs_ops::remove_managed_subdirs(&prev_path, !is_default_data_dir)?;

        let updated_cfg = persist_apps_config(svc, config_path, |cfg| {
            cfg.apps.previous_root = None;
            Ok(())
        })?;

        let deleted_display = clean_display_path(&prev_path);
        svc.ui.emit(
            "config-changed",
            serde_json::to_value(&updated_cfg).unwrap_or_default(),
        );
        svc.ui.emit(
            APPS_ROOT_CHANGED_EVENT,
            json!({
                "root": clean_display_path(current_paths.root()),
                "default_root": clean_display_path(current_paths.default_root()),
                "is_default": !current_paths.is_custom(),
                "previous_root": serde_json::Value::Null,
            }),
        );

        Ok(DeletePreviousAppsRootResponse {
            ok: true,
            deleted_root: deleted_display,
            removed_entries,
        })
    }
}

#[cfg(test)]
mod tests;

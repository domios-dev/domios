use std::collections::VecDeque;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use wait_timeout::ChildExt;

use super::backend::ManagedBackend;
use super::core_apps;
use super::plugin_apps;
use super::registry::{emit_apps_changed, new_app_id, now_epoch_ms, WorkspaceAppsRegistry};
use super::scope;
use super::store;
use super::types::{
    AppScope, LaunchWorkspaceAppRequest, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
    WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    is_windows_reserved_name, normalize_title, resolve_safe_file, validate_backend_spec,
    validate_cli_spec, validate_entry, validate_open_handles, validate_opens,
    validate_optional_skill, validate_required_description, validate_required_icon, validate_slug,
    validate_when,
};
use crate::service::team_template_payload::domios_apps::validate_setup_spec;
use crate::service::team_template_payload::{AppSetupSpec, TeamBundledAppSpec};
use crate::service::ServiceContext;

const SETUP_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_SETUP_OUTPUT_BYTES: usize = 16 * 1024;
const MAX_SLUG_LEN: usize = 64;

pub(super) struct StagingGuard {
    path: PathBuf,
    armed: bool,
}

impl StagingGuard {
    pub(super) fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub(super) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn clean_display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

#[cfg(windows)]
fn is_windows_apps_stub(path: &Path) -> bool {
    path.to_string_lossy()
        .to_ascii_lowercase()
        .contains("\\windowsapps\\")
}

#[cfg(not(windows))]
fn is_windows_apps_stub(_path: &Path) -> bool {
    false
}

fn find_executable_skipping_stubs(name: &str) -> Option<PathBuf> {
    if let Ok(paths) = which::which_all(name) {
        for candidate in paths {
            if !is_windows_apps_stub(&candidate) {
                return Some(candidate);
            }
        }
    }
    which::which(name).ok().filter(|p| !is_windows_apps_stub(p))
}

fn resolve_setup_command(command: &str, cwd: &Path) -> PathBuf {
    let path = Path::new(command);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    if command.contains(['/', '\\']) {
        let candidate = cwd.join(path);
        if candidate.exists() {
            return candidate;
        }
        return path.to_path_buf();
    }
    if command.eq_ignore_ascii_case("python3") {
        if let Some(found) = find_executable_skipping_stubs("python3")
            .or_else(|| find_executable_skipping_stubs("python"))
        {
            return found;
        }
    } else if command.eq_ignore_ascii_case("python") {
        if let Some(found) = find_executable_skipping_stubs("python")
            .or_else(|| find_executable_skipping_stubs("python3"))
        {
            return found;
        }
    }
    which::which(command).unwrap_or_else(|_| path.to_path_buf())
}

fn build_setup_command(program: &Path, app_dir: &Path, args: &[String]) -> Command {
    let mut cmd = Command::new(program);
    crate::process_util::no_window_std(&mut cmd);
    cmd.args(args)
        .current_dir(app_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, _) in std::env::vars_os() {
        if key
            .to_str()
            .is_some_and(|name| name.to_ascii_uppercase().starts_with("CODETERM_"))
        {
            cmd.env_remove(&key);
        }
    }
    cmd
}

/// Continuously drains a child pipe until EOF into a bounded tail ring so noisy commands
/// like `npm` never die with EPIPE/SIGPIPE after 16 KiB.
fn spawn_bounded_pipe_drainer<R: Read + Send + 'static>(
    mut reader: R,
    max_bytes: usize,
) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut ring: VecDeque<u8> = VecDeque::with_capacity(max_bytes.min(4096));
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let slice = &chunk[..n];
                    if slice.len() >= max_bytes {
                        ring.clear();
                        ring.extend(&slice[slice.len() - max_bytes..]);
                    } else {
                        let overflow = ring
                            .len()
                            .saturating_add(slice.len())
                            .saturating_sub(max_bytes);
                        if overflow > 0 {
                            ring.drain(..overflow);
                        }
                        ring.extend(slice);
                    }
                }
            }
        }
        let bytes: Vec<u8> = ring.into_iter().collect();
        String::from_utf8_lossy(&bytes).trim().to_string()
    })
}

#[cfg(windows)]
fn spawn_setup_process(
    program: &Path,
    app_dir: &Path,
    setup: &AppSetupSpec,
) -> Result<(Child, Option<codeterm_util::windows_job::Job>), WorkspaceAppError> {
    let mut cmd = build_setup_command(program, app_dir, &setup.args);
    crate::process_util::no_window_std_suspended(&mut cmd);
    let mut child = cmd.spawn().map_err(|error| {
        WorkspaceAppError::Internal(format!(
            "failed to run bundled app setup `{}`: {error}",
            setup.command
        ))
    })?;

    match codeterm_util::windows_job::Job::attach_std(&child) {
        Ok(job) => Ok((child, Some(job))),
        Err(job_err) => {
            log::warn!(
                "[workspace-apps] setup Job Object attach failed for `{}` ({job_err}); falling back to taskkill teardown",
                setup.command
            );
            let _ = child.kill();
            let _ = child.wait();
            let mut fallback = build_setup_command(program, app_dir, &setup.args);
            crate::process_util::no_window_std(&mut fallback);
            let fallback_child = fallback.spawn().map_err(|error| {
                WorkspaceAppError::Internal(format!(
                    "failed to run bundled app setup `{}`: {error}",
                    setup.command
                ))
            })?;
            Ok((fallback_child, None))
        }
    }
}

#[cfg(unix)]
fn spawn_setup_process(
    program: &Path,
    app_dir: &Path,
    setup: &AppSetupSpec,
) -> Result<(Child, i32), WorkspaceAppError> {
    use std::os::unix::process::CommandExt;

    let mut cmd = build_setup_command(program, app_dir, &setup.args);
    // Isolate setup into its own process group so timeout kills the entire subtree.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            #[cfg(target_os = "linux")]
            {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            }
            Ok(())
        });
    }
    let child = cmd.spawn().map_err(|error| {
        WorkspaceAppError::Internal(format!(
            "failed to run bundled app setup `{}`: {error}",
            setup.command
        ))
    })?;
    let pgid = i32::try_from(child.id()).unwrap_or(0);
    Ok((child, pgid))
}

#[cfg(windows)]
fn kill_setup_tree(child: &mut Child, job: Option<codeterm_util::windows_job::Job>) {
    if let Some(job) = job {
        if job.terminate_and_wait(Duration::from_millis(1500)).is_err() {
            job.terminate();
        }
        let _ = child.wait_timeout(Duration::from_millis(500));
        let _ = child.kill();
        let _ = child.wait();
        drop(job);
        return;
    }

    let pid = child.id();
    let mut kill_cmd = Command::new("taskkill");
    crate::process_util::no_window_std(&mut kill_cmd);
    let _ = kill_cmd
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(unix)]
fn kill_setup_tree(child: &mut Child, pgid: i32) {
    if pgid > 0 {
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
    }
    if matches!(child.wait_timeout(Duration::from_millis(500)), Ok(Some(_))) {
        return;
    }
    if pgid > 0 {
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub(crate) fn run_bundled_app_setup_with_timeout(
    app_dir: &Path,
    setup: &AppSetupSpec,
    timeout: Duration,
) -> Result<(), WorkspaceAppError> {
    let program = resolve_setup_command(&setup.command, app_dir);
    let (mut child, tree_guard) = spawn_setup_process(&program, app_dir, setup)?;

    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| spawn_bounded_pipe_drainer(stdout, MAX_SETUP_OUTPUT_BYTES));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| spawn_bounded_pipe_drainer(stderr, MAX_SETUP_OUTPUT_BYTES));

    let status = match child.wait_timeout(timeout) {
        Ok(Some(status)) => {
            #[cfg(windows)]
            drop(tree_guard);
            status
        }
        Ok(None) => {
            kill_setup_tree(&mut child, tree_guard);
            if let Some(handle) = stdout_handle {
                let _ = handle.join();
            }
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }
            return Err(WorkspaceAppError::Internal(format!(
                "bundled app setup `{}` timed out after {}s",
                setup.command,
                timeout.as_secs()
            )));
        }
        Err(error) => {
            kill_setup_tree(&mut child, tree_guard);
            if let Some(handle) = stdout_handle {
                let _ = handle.join();
            }
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }
            return Err(WorkspaceAppError::Internal(format!(
                "failed while waiting for bundled app setup `{}`: {error}",
                setup.command
            )));
        }
    };

    let stdout = stdout_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    if !status.success() {
        let code = status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".to_string());
        let output = if !stderr.is_empty() { stderr } else { stdout };
        let detail = if output.is_empty() {
            String::new()
        } else {
            format!(": {output}")
        };
        return Err(WorkspaceAppError::Internal(format!(
            "bundled app setup `{}` exited with {code}{detail}",
            setup.command
        )));
    }
    Ok(())
}

pub(super) fn run_bundled_app_setup(
    app_dir: &Path,
    setup: &AppSetupSpec,
) -> Result<(), WorkspaceAppError> {
    run_bundled_app_setup_with_timeout(app_dir, setup, SETUP_TIMEOUT)
}

pub(crate) fn safe_stage_path(root: &Path, relative: &str) -> Result<PathBuf, WorkspaceAppError> {
    if relative.is_empty()
        || relative.starts_with('/')
        || relative.ends_with('/')
        || relative.contains(['\\', ':', '\0'])
        || relative.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(format!(
            "Bundled app file path '{relative}' is not a safe relative path"
        )));
    }
    let mut target = root.to_path_buf();
    for segment in relative.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Bundled app file path '{relative}' contains a forbidden segment"
            )));
        }
        target.push(segment);
    }
    Ok(target)
}

fn resolve_team_workspace(svc: &ServiceContext, team_id: &str) -> String {
    let mux = svc.mux.read();
    mux.team_workspace(team_id)
        .or_else(|| {
            mux.get_team(team_id)
                .map(|team| team.workspace_id.clone())
                .filter(|id| !id.is_empty())
        })
        .unwrap_or_default()
}

fn team_short_suffix(team_id: &str) -> String {
    let trimmed = team_id
        .strip_prefix("team_")
        .or_else(|| team_id.strip_prefix("team-"))
        .unwrap_or(team_id);
    let mut suffix: String = trimmed
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .take(8)
        .collect();
    if suffix.is_empty() {
        suffix.push('t');
    }
    suffix
}

fn disambiguated_team_slug(slug: &str, team_id: &str) -> Result<String, WorkspaceAppError> {
    let suffix = team_short_suffix(team_id);
    let max_base = MAX_SLUG_LEN.saturating_sub(suffix.len() + 1);
    let mut base: String = slug.chars().take(max_base).collect();
    while base.ends_with('-') {
        base.pop();
    }
    let candidate = if base.is_empty() {
        format!("app-{suffix}")
    } else {
        format!("{base}-{suffix}")
    };
    validate_slug(&candidate)?;
    Ok(candidate)
}

fn is_owned_by_team(existing: &SavedWorkspaceApp, team_id: &str) -> bool {
    existing.bundled_by_plugin.is_none() && existing.bundled_by_team.as_deref() == Some(team_id)
}

/// Resolves the catalog slug for a Team-bundled app without ever overwriting another owner's or
/// another Team's saved app.
fn resolve_bundled_slug(
    svc: &ServiceContext,
    data_dir: &Path,
    team_id: &str,
    requested_slug: &str,
) -> Result<(String, Option<SavedWorkspaceApp>), WorkspaceAppError> {
    core_apps::forbid_core_mutation(requested_slug, "overwrite")?;
    if let Some((_, _, desc)) = plugin_apps::find_plugin_app_by_slug(svc, requested_slug) {
        return Err(WorkspaceAppError::AppBundledWithPlugin {
            bundled_by_plugin: desc.plugin_id,
            message: format!(
                "Cannot overwrite an app bundled with installed plugin '{}'",
                desc.plugin_display_name
            ),
        });
    }

    match store::load_saved_app_by_slug(data_dir, requested_slug, None) {
        Ok(existing) if is_owned_by_team(&existing, team_id) => {
            return Ok((requested_slug.to_string(), Some(existing)));
        }
        Err(WorkspaceAppError::NotFound(_)) => {
            return Ok((requested_slug.to_string(), None));
        }
        Ok(_) => {}
        Err(err) => return Err(err),
    }

    let candidate = disambiguated_team_slug(requested_slug, team_id)?;
    core_apps::forbid_core_mutation(&candidate, "overwrite")?;
    if let Some((_, _, desc)) = plugin_apps::find_plugin_app_by_slug(svc, &candidate) {
        return Err(WorkspaceAppError::AppBundledWithPlugin {
            bundled_by_plugin: desc.plugin_id,
            message: format!(
                "Cannot install bundled app '{requested_slug}': disambiguated slug '{candidate}' is owned by plugin '{}'",
                desc.plugin_display_name
            ),
        });
    }

    match store::load_saved_app_by_slug(data_dir, &candidate, None) {
        Ok(existing) if is_owned_by_team(&existing, team_id) => Ok((candidate, Some(existing))),
        Err(WorkspaceAppError::NotFound(_)) => Ok((candidate, None)),
        Ok(_) => Err(WorkspaceAppError::Forbidden(format!(
            "Cannot install bundled app '{requested_slug}': both '{requested_slug}' and '{candidate}' are already owned by another app"
        ))),
        Err(err) => Err(err),
    }
}

/// Removes Team-bundled saved apps owned by `team_id` when no other scopes remain installed;
/// if another scope still installed the app, detaches `team_id` and clears `bundled_by_team`.
pub fn cleanup_team_bundled_apps(data_dir: &Path, team_id: &str) -> Result<usize, String> {
    let safe = !team_id.is_empty()
        && team_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if !safe {
        return Err(format!("`{team_id}` is not a Team id"));
    }

    let team_scope = AppScope::Team {
        team_id: team_id.to_string(),
    };
    let mut cleaned = 0usize;
    for app in store::list_all_saved_apps(data_dir) {
        if app.bundled_by_plugin.is_some() || app.bundled_by_team.as_deref() != Some(team_id) {
            continue;
        }
        let other_scopes: Vec<AppScope> = app
            .installed_scopes
            .iter()
            .filter(|scope| **scope != team_scope)
            .cloned()
            .collect();
        if other_scopes.is_empty() {
            store::delete_saved_app_by_slug(data_dir, &app.slug, Some(&app.workspace_id))
                .map_err(|error| format!("delete bundled app `{}`: {error}", app.slug))?;
            cleaned += 1;
        } else {
            let (dir, mut updated) =
                store::load_saved_app_with_dir(data_dir, &app.slug, Some(&app.workspace_id))
                    .map_err(|error| format!("load bundled app `{}`: {error}", app.slug))?;
            updated
                .installed_scopes
                .retain(|scope| *scope != team_scope);
            if updated.scope == team_scope {
                updated.scope = other_scopes[0].clone();
            }
            updated.bundled_by_team = None;
            updated.updated_at = now_epoch_ms();
            store::write_manifest(&dir, &updated)
                .map_err(|error| format!("update bundled app `{}`: {error}", app.slug))?;
            cleaned += 1;
        }
    }
    Ok(cleaned)
}

impl WorkspaceAppsRegistry {
    /// Removes Team-bundled saved apps owned by `team_id` when no other scopes remain installed;
    /// if another scope still installed the app, detaches `team_id` and clears `bundled_by_team`.
    pub fn cleanup_team_bundled_apps(data_dir: &Path, team_id: &str) -> Result<usize, String> {
        cleanup_team_bundled_apps(data_dir, team_id)
    }

    /// Closes active app instances belonging to `team_id`, stops their managed backends, and
    /// removes unshared Team-bundled saved apps on disk.
    pub fn close_and_cleanup_team_bundled_apps(
        &self,
        svc: &ServiceContext,
        team_id: &str,
    ) -> Result<usize, String> {
        let team_scope = AppScope::Team {
            team_id: team_id.to_string(),
        };
        let (closed_ids, backends, ephemeral_dirs, workspaces): (
            Vec<String>,
            Vec<Arc<ManagedBackend>>,
            Vec<PathBuf>,
            Vec<String>,
        ) = {
            let mut guard = self.inner.lock();
            let to_close: Vec<String> = guard
                .active
                .iter()
                .filter_map(|(id, entry)| {
                    let matches = entry.instance.scope == team_scope
                        || entry.instance.bundled_by_team.as_deref() == Some(team_id);
                    matches.then(|| id.clone())
                })
                .collect();
            let mut backends = Vec::new();
            let mut ephemerals = Vec::new();
            let mut workspaces = Vec::new();
            for id in &to_close {
                if let Some(entry) = guard.active.remove(id) {
                    if let Some(backend) = entry.backend {
                        backends.push(backend);
                    }
                    if let Some(dir) = entry.ephemeral_dir {
                        ephemerals.push(dir);
                    }
                    if !workspaces.contains(&entry.instance.workspace_id) {
                        workspaces.push(entry.instance.workspace_id);
                    }
                }
                guard.order.retain(|item| item != id);
            }
            (to_close, backends, ephemerals, workspaces)
        };
        for id in &closed_ids {
            self.unregister_app_watch(id);
        }
        for backend in backends {
            backend.stop();
        }
        let apps_paths = super::paths::AppsPaths::from_service(svc);
        for dir in ephemeral_dirs {
            store::cleanup_ephemeral_dir(apps_paths.root(), &dir);
        }
        for id in &closed_ids {
            self.persist_delete(svc, id);
            self.release_app_site(id);
        }
        let cleaned = cleanup_team_bundled_apps(apps_paths.root(), team_id)?;
        for ws_id in workspaces {
            emit_apps_changed(svc, &ws_id);
        }
        if cleaned > 0 {
            emit_apps_changed(svc, "");
            super::mem_index::refresh(svc);
        }
        Ok(cleaned)
    }

    pub fn register_team_bundled_app(
        &self,
        svc: &ServiceContext,
        team_id: &str,
        spec: &TeamBundledAppSpec,
        files: &[(String, Vec<u8>)],
    ) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
        self.register_team_bundled_app_with_hook(svc, team_id, spec, files, || {})
    }

    pub(super) fn register_team_bundled_app_with_hook(
        &self,
        svc: &ServiceContext,
        team_id: &str,
        spec: &TeamBundledAppSpec,
        files: &[(String, Vec<u8>)],
        before_commit: impl FnOnce(),
    ) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
        validate_slug(&spec.slug)?;
        let title = normalize_title(Some(spec.title.clone()))?;
        let description = validate_required_description(Some(spec.description.clone()))?;
        let icon = validate_required_icon(Some(spec.icon.clone()))?;
        let entry = validate_entry(&spec.entry)?;
        let open_handles = validate_open_handles(&spec.open_handles)?;
        let opens = validate_opens(&spec.opens)?;
        let when = validate_when(&spec.when)?;
        let cli = spec.cli.as_ref().map(validate_cli_spec).transpose()?;
        let skill = validate_optional_skill(spec.skill.clone())?;
        let backend = spec
            .backend
            .as_ref()
            .map(validate_backend_spec)
            .transpose()?;
        let setup = spec
            .setup
            .as_ref()
            .map(validate_setup_spec)
            .transpose()
            .map_err(WorkspaceAppError::BadRequest)?;

        let apps_paths = super::paths::AppsPaths::from_service(svc);
        let data_dir = apps_paths.root();
        let (effective_slug, existing) = resolve_bundled_slug(svc, data_dir, team_id, &spec.slug)?;
        let original = existing.clone();
        let team_scope = AppScope::Team {
            team_id: team_id.to_string(),
        };
        let team_ids = scope::app_team_ids(svc, existing.as_ref(), &team_scope)?;
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;

        if files.len() > store::MAX_SAVE_FILES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Bundled app '{}' exceeds the {}-file limit",
                spec.slug,
                store::MAX_SAVE_FILES
            )));
        }
        let total_bytes: u64 = files.iter().fold(0u64, |acc, (_, bytes)| {
            acc.saturating_add(bytes.len() as u64)
        });
        if total_bytes > store::MAX_SAVE_BYTES {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Bundled app '{}' exceeds the {} MiB size limit",
                spec.slug,
                store::MAX_SAVE_BYTES / (1024 * 1024)
            )));
        }

        let apps_root = store::global_saved_apps_root(data_dir);
        fs::create_dir_all(&apps_root).map_err(|error| {
            WorkspaceAppError::Internal(format!("create saved apps root: {error}"))
        })?;
        let staging_dir = apps_root.join(format!(".tmp-team-app-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&staging_dir).map_err(|error| {
            WorkspaceAppError::Internal(format!("create bundled app staging dir: {error}"))
        })?;
        let mut staging_guard = StagingGuard::new(staging_dir.clone());
        let staging_root = staging_dir
            .canonicalize()
            .unwrap_or_else(|_| staging_dir.clone());

        for (rel_path, bytes) in files {
            if rel_path == store::MANIFEST_FILE {
                continue;
            }
            let target = safe_stage_path(&staging_root, rel_path)?;
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| {
                    WorkspaceAppError::Internal(format!("create bundled app parent dir: {error}"))
                })?;
                codeterm_util::safe_tree::refuse_linked_ancestors(parent)
                    .map_err(WorkspaceAppError::Forbidden)?;
            }
            codeterm_util::atomic_write::write_atomic(&target, bytes).map_err(|error| {
                WorkspaceAppError::Internal(format!("write bundled app file '{rel_path}': {error}"))
            })?;
        }

        resolve_safe_file(&staging_root, &entry).map_err(|_| {
            WorkspaceAppError::BadRequest(format!(
                "Bundled app '{}' is missing entry file '{entry}'",
                spec.slug
            ))
        })?;

        // Run setup inside staging BEFORE touching the existing saved app so a failed setup
        // never deletes or corrupts the previous working install.
        if let Some(setup_spec) = setup.as_ref() {
            run_bundled_app_setup(&staging_root, setup_spec)?;
            resolve_safe_file(&staging_root, &entry).map_err(|_| {
                WorkspaceAppError::Internal(format!(
                    "Bundled app '{}' entry file '{entry}' is missing after setup",
                    spec.slug
                ))
            })?;
        }

        let workspace_id = resolve_team_workspace(svc, team_id);
        let now = now_epoch_ms();
        let (saved_id, created_at, mut installed_scopes, revision) = match existing {
            Some(app) => (
                app.id,
                app.created_at,
                app.installed_scopes,
                app.revision.max(1).saturating_add(1),
            ),
            None => (new_app_id(), now, Vec::new(), 1),
        };
        if !installed_scopes.contains(&team_scope) {
            installed_scopes.push(team_scope.clone());
        }

        let saved_dir = store::global_saved_app_dir(data_dir, &effective_slug)?;
        let saved_app = SavedWorkspaceApp {
            id: saved_id,
            slug: effective_slug.clone(),
            workspace_id: workspace_id.clone(),
            scope: team_scope.clone(),
            installed_scopes,
            bundled_by_team: Some(team_id.to_string()),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: None,
            title,
            description,
            icon,
            open_handles,
            opens,
            embeds: Vec::new(),
            when,
            cli,
            skill,
            forked_from: None,
            imported_from: None,
            revision,
            source: WorkspaceAppSource::Dir {
                path: clean_display_path(&saved_dir),
                entry: entry.clone(),
            },
            backend,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at,
            updated_at: now,
        };
        store::write_manifest(&staging_root, &saved_app)?;

        before_commit();
        self.stop_backends_for_saved_dir(&effective_slug, &saved_dir, None);

        let committed = scope::with_app_lifecycle_commit(
            svc,
            &identities,
            None,
            Some(&team_scope),
            || {
                let current_paths = super::paths::AppsPaths::from_service(svc);
                if !super::paths::paths_equal(current_paths.root(), data_dir) {
                    return Err(WorkspaceAppError::Forbidden("Apps root changed".into()));
                }
                let (current_slug, current) =
                    resolve_bundled_slug(svc, current_paths.root(), team_id, &spec.slug)?;
                if current_slug != effective_slug
                    || current != original
                    || scope::app_team_ids(svc, current.as_ref(), &team_scope)? != team_ids
                    || resolve_team_workspace(svc, team_id) != workspace_id
                {
                    return Err(WorkspaceAppError::Forbidden(
                        "Bundled app target changed".into(),
                    ));
                }
                let backup = match fs::symlink_metadata(&saved_dir) {
                    Ok(_) => {
                        let backup = apps_root.join(format!(".tmp-old-{}", uuid::Uuid::new_v4()));
                        fs::rename(&saved_dir, &backup).map_err(|error| {
                            WorkspaceAppError::Internal(format!(
                                "stage previous saved app: {error}"
                            ))
                        })?;
                        Some(backup)
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                    Err(error) => {
                        return Err(WorkspaceAppError::Internal(format!(
                            "inspect bundled app target: {error}"
                        )))
                    }
                };
                if let Err(error) = fs::rename(&staging_dir, &saved_dir) {
                    if let Some(backup_path) = backup {
                        if let Err(rollback) = fs::rename(&backup_path, &saved_dir) {
                            return Err(WorkspaceAppError::Internal(format!(
                            "commit bundled app directory: {error}; restore previous directory: {rollback}"
                        )));
                        }
                    }
                    return Err(WorkspaceAppError::Internal(format!(
                        "commit bundled app directory: {error}"
                    )));
                }
                Ok(backup)
            },
        );
        let backup = match committed {
            Ok(backup) => backup,
            Err(error) => {
                self.recover_stopped_backends_for_saved_dir(svc, &effective_slug, &saved_dir, None);
                return Err(error);
            }
        };
        staging_guard.disarm();
        if let Some(backup_path) = backup {
            let _ = fs::remove_dir_all(&backup_path);
        }

        let active_ids: Vec<String> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter(|id| {
                    guard.active.get(*id).is_some_and(|e| {
                        e.instance.slug.as_deref() == Some(effective_slug.as_str())
                    })
                })
                .cloned()
                .collect()
        };
        if !active_ids.is_empty() {
            let _ = self.fan_out_upgrade_instances(svc, &saved_app, &saved_dir, &active_ids, None);
        }
        emit_apps_changed(svc, &workspace_id);
        super::mem_index::refresh(svc);

        if spec.auto_open {
            let already_running = {
                let guard = self.inner.lock();
                guard.active.values().any(|entry| {
                    entry.instance.slug.as_deref() == Some(saved_app.slug.as_str())
                        && entry.instance.scope == team_scope
                })
            };
            if !already_running {
                self.launch(
                    svc,
                    None,
                    LaunchWorkspaceAppRequest {
                        workspace_id: (!workspace_id.is_empty()).then_some(workspace_id),
                        scope: Some(team_scope),
                        slug: saved_app.slug.clone(),
                        url: None,
                    },
                    0,
                )?;
            }
        }

        Ok(saved_app)
    }
}

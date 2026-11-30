use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use wait_timeout::ChildExt;

use super::plugin_apps;
use super::registry::{emit_apps_changed, new_app_id, now_epoch_ms, WorkspaceAppsRegistry};
use super::store;
use super::types::{
    AppScope, LaunchWorkspaceAppRequest, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
    WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    is_windows_reserved_name, normalize_title, resolve_safe_file, validate_backend_spec,
    validate_entry, validate_open_handles, validate_required_description, validate_required_icon,
    validate_slug,
};
use crate::service::team_template_payload::domios_apps::validate_setup_spec;
use crate::service::team_template_payload::{AppSetupSpec, TeamBundledAppSpec};
use crate::service::ServiceContext;

const SETUP_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_SETUP_STDERR_BYTES: u64 = 16 * 1024;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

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
    which::which(command).unwrap_or_else(|_| path.to_path_buf())
}

fn run_bundled_app_setup(app_dir: &Path, setup: &AppSetupSpec) -> Result<(), WorkspaceAppError> {
    let program = resolve_setup_command(&setup.command, app_dir);
    let mut cmd = Command::new(&program);
    cmd.args(&setup.args)
        .current_dir(app_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|error| {
        WorkspaceAppError::Internal(format!(
            "failed to run bundled app setup `{}`: {error}",
            setup.command
        ))
    })?;

    let stderr_handle = child.stderr.take().map(|stderr| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.take(MAX_SETUP_STDERR_BYTES).read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).trim().to_string()
        })
    });

    let status = match child.wait_timeout(SETUP_TIMEOUT) {
        Ok(Some(status)) => status,
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }
            return Err(WorkspaceAppError::Internal(format!(
                "bundled app setup `{}` timed out after {}s",
                setup.command,
                SETUP_TIMEOUT.as_secs()
            )));
        }
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }
            return Err(WorkspaceAppError::Internal(format!(
                "failed while waiting for bundled app setup `{}`: {error}",
                setup.command
            )));
        }
    };

    let stderr = stderr_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    if !status.success() {
        let code = status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".to_string());
        let detail = if stderr.is_empty() {
            String::new()
        } else {
            format!(": {stderr}")
        };
        return Err(WorkspaceAppError::Internal(format!(
            "bundled app setup `{}` exited with {code}{detail}",
            setup.command
        )));
    }
    Ok(())
}

fn safe_stage_path(root: &Path, relative: &str) -> Result<PathBuf, WorkspaceAppError> {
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

impl WorkspaceAppsRegistry {
    pub fn register_team_bundled_app(
        &self,
        svc: &ServiceContext,
        team_id: &str,
        spec: &TeamBundledAppSpec,
        files: &[(String, Vec<u8>)],
    ) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
        validate_slug(&spec.slug)?;
        let title = normalize_title(Some(spec.title.clone()))?;
        let description = validate_required_description(Some(spec.description.clone()))?;
        let icon = validate_required_icon(Some(spec.icon.clone()))?;
        let entry = validate_entry(&spec.entry)?;
        let open_handles = validate_open_handles(&spec.open_handles)?;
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

        if let Some((_, _, desc)) = plugin_apps::find_plugin_app_by_slug(svc, &spec.slug) {
            return Err(WorkspaceAppError::AppBundledWithPlugin {
                bundled_by_plugin: desc.plugin_id,
                message: format!(
                    "Cannot overwrite an app bundled with installed plugin '{}'",
                    desc.plugin_display_name
                ),
            });
        }

        let staging = tempfile::tempdir().map_err(|error| {
            WorkspaceAppError::Internal(format!("create bundled app staging dir: {error}"))
        })?;
        let staging_root = staging
            .path()
            .canonicalize()
            .unwrap_or_else(|_| staging.path().to_path_buf());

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

        let data_dir = &svc.agent_pad_data_dir;
        let workspace_id = resolve_team_workspace(svc, team_id);
        let team_scope = AppScope::Team {
            team_id: team_id.to_string(),
        };
        let now = now_epoch_ms();
        let existing = store::load_saved_app_by_slug(data_dir, &spec.slug, None).ok();
        let (saved_id, created_at, mut installed_scopes) = match existing {
            Some(app) => (app.id, app.created_at, app.installed_scopes),
            None => (new_app_id(), now, Vec::new()),
        };
        if !installed_scopes.contains(&team_scope) {
            installed_scopes.push(team_scope.clone());
        }

        let manifest = SavedWorkspaceApp {
            id: saved_id,
            slug: spec.slug.clone(),
            workspace_id: workspace_id.clone(),
            scope: team_scope.clone(),
            installed_scopes,
            bundled_by_team: Some(team_id.to_string()),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            title,
            description,
            icon,
            open_handles,
            source: WorkspaceAppSource::Dir {
                path: String::new(),
                entry: entry.clone(),
            },
            backend,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at,
            updated_at: now,
        };

        let saved_dir = store::global_saved_app_dir(data_dir, &spec.slug)?;
        let (committed_dir, saved_app) = store::save_dir_app_with_before_commit(
            data_dir,
            &staging_root,
            &entry,
            manifest,
            || self.stop_backends_for_saved_dir(&spec.slug, &saved_dir, None),
        )?;

        if let Some(setup_spec) = setup.as_ref() {
            run_bundled_app_setup(&committed_dir, setup_spec)?;
        }

        let active_ids: Vec<String> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter(|id| {
                    guard
                        .active
                        .get(*id)
                        .is_some_and(|e| e.instance.slug.as_deref() == Some(spec.slug.as_str()))
                })
                .cloned()
                .collect()
        };
        if !active_ids.is_empty() {
            let _ = self.fan_out_upgrade_instances(svc, &saved_app, &saved_dir, &active_ids, None);
        }
        emit_apps_changed(svc, &workspace_id);

        if spec.auto_open {
            self.launch(
                svc,
                None,
                LaunchWorkspaceAppRequest {
                    workspace_id: (!workspace_id.is_empty()).then_some(workspace_id),
                    scope: Some(team_scope),
                    slug: saved_app.slug.clone(),
                },
                0,
            )?;
        }

        Ok(saved_app)
    }
}

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use codeterm_types::workspace_app::{infer_cli_runtime, validate_cli_entry, validate_cli_runtime};

use super::app_server::origin;
use super::backend::ManagedBackend;
use super::capabilities::{effective_visible_scopes, format_scope_label, CallerScopeVisibility};
use super::core_apps;
use super::node_runtime;
use super::paths::AppsPaths;
use super::registry::{clean_display_path, WorkspaceAppsRegistry};
use super::scope;
use super::store;
use super::types::{
    ActiveAppInstance, AmbiguousInstanceCandidate, AppScope, ResolveAppCliRequest,
    ResolvedAppCliPlan, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
};
use super::validation::{is_path_within, validate_slug};
use crate::service::ServiceContext;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunCallerContext {
    pub tab_id: Option<String>,
    pub team_id: Option<String>,
    pub agent_name: Option<String>,
    pub is_general: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunningInstanceCandidate {
    pub app_id: String,
    pub slug: Option<String>,
    pub scope: AppScope,
    pub controller_tab_id: Option<String>,
    pub controller_tab_title: Option<String>,
    pub authorized: bool,
}

pub fn resolve_contained_cli_entry(
    payload_dir: &Path,
    raw_entry: &str,
) -> Result<PathBuf, WorkspaceAppError> {
    let entry = validate_cli_entry(raw_entry).map_err(WorkspaceAppError::BadRequest)?;
    let canon_root = fs::canonicalize(payload_dir).map_err(|err| {
        WorkspaceAppError::NotFound(format!("App payload directory is not accessible: {err}"))
    })?;
    if !canon_root.is_dir() {
        return Err(WorkspaceAppError::BadRequest(
            "App payload path is not a directory".into(),
        ));
    }
    let candidate = payload_dir.join(&entry);
    let canon_entry = fs::canonicalize(&candidate).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            WorkspaceAppError::NotFound(format!(
                "App cli.entry '{entry}' does not exist in its payload directory"
            ))
        } else {
            WorkspaceAppError::BadRequest(format!(
                "App cli.entry '{entry}' is not accessible: {err}"
            ))
        }
    })?;
    if !is_path_within(&canon_entry, &canon_root) {
        return Err(WorkspaceAppError::Forbidden(format!(
            "App cli.entry '{entry}' escapes the app payload directory"
        )));
    }
    if !canon_entry.is_file() {
        return Err(WorkspaceAppError::BadRequest(format!(
            "App cli.entry '{entry}' is not a regular file"
        )));
    }
    Ok(canon_entry)
}

fn ambiguous_error(slug: &str, items: &[&RunningInstanceCandidate]) -> WorkspaceAppError {
    let candidates: Vec<AmbiguousInstanceCandidate> = items
        .iter()
        .map(|cand| AmbiguousInstanceCandidate {
            app_id: cand.app_id.clone(),
            scope: format_scope_label(&cand.scope),
        })
        .collect();
    let listed = candidates
        .iter()
        .map(|cand| format!("{} ({})", cand.app_id, cand.scope))
        .collect::<Vec<_>>()
        .join(", ");
    WorkspaceAppError::AmbiguousInstance {
        slug: slug.to_string(),
        candidates,
        message: format!(
            "Multiple running instances of '{slug}' match: {listed}. Pass --instance <app_id>."
        ),
    }
}

pub fn select_running_instance(
    slug: &str,
    all_active: &[RunningInstanceCandidate],
    caller: &RunCallerContext,
    explicit_instance: Option<&str>,
) -> Result<String, WorkspaceAppError> {
    if let Some(app_id) = explicit_instance.map(str::trim).filter(|s| !s.is_empty()) {
        let cand = all_active
            .iter()
            .find(|c| c.app_id == app_id)
            .ok_or_else(|| WorkspaceAppError::AppNotRunning {
                slug: slug.to_string(),
                message: format!(
                    "Running instance '{app_id}' of app '{slug}' not found. Launch one with `domios app launch {slug}`."
                ),
            })?;
        if cand.slug.as_deref() != Some(slug) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Running instance '{app_id}' does not belong to app '{slug}'"
            )));
        }
        if !cand.authorized {
            return Err(WorkspaceAppError::ControlledByAnotherTab {
                controller_tab_id: cand.controller_tab_id.clone(),
                controller_tab_title: cand.controller_tab_title.clone(),
            });
        }
        return Ok(cand.app_id.clone());
    }

    let eligible: Vec<&RunningInstanceCandidate> = all_active
        .iter()
        .filter(|cand| cand.slug.as_deref() == Some(slug) && cand.authorized)
        .collect();

    if let Some(caller_tab) = caller.tab_id.as_deref() {
        let mut tab_tier = Vec::new();
        let mut team_tier = Vec::new();
        let mut general_tier = Vec::new();
        for cand in eligible {
            let is_tab = matches!(&cand.scope, AppScope::Tab { tab_id } if tab_id == caller_tab)
                || cand.controller_tab_id.as_deref() == Some(caller_tab);
            if is_tab {
                tab_tier.push(cand);
            } else if matches!(
                &cand.scope,
                AppScope::Team { team_id } if caller.team_id.as_deref() == Some(team_id.as_str())
            ) {
                team_tier.push(cand);
            } else if matches!(&cand.scope, AppScope::General) {
                general_tier.push(cand);
            }
        }
        for tier in [tab_tier, team_tier, general_tier] {
            if tier.is_empty() {
                continue;
            }
            return match tier.as_slice() {
                [only] => Ok(only.app_id.clone()),
                many => Err(ambiguous_error(slug, many)),
            };
        }
        return Err(WorkspaceAppError::AppNotRunning {
            slug: slug.to_string(),
            message: format!(
                "No running instance of app '{slug}' found in your scope. Launch it with `domios app launch {slug}`."
            ),
        });
    }

    match eligible.as_slice() {
        [] => Err(WorkspaceAppError::AppNotRunning {
            slug: slug.to_string(),
            message: format!(
                "No running instance of app '{slug}' found. Launch it with `domios app launch {slug}`."
            ),
        }),
        [only] => Ok(only.app_id.clone()),
        many => Err(ambiguous_error(slug, many)),
    }
}

#[cfg(windows)]
fn canonical_dir_within(candidate_dir: &Path, root_dir: &Path) -> bool {
    let Ok(canon_cand) = fs::canonicalize(candidate_dir) else {
        return true;
    };
    let Ok(canon_root) = fs::canonicalize(root_dir) else {
        return false;
    };
    if canon_cand.starts_with(&canon_root) {
        return true;
    }
    let cand_norm = clean_display_path(&canon_cand).to_ascii_lowercase();
    let root_norm = clean_display_path(&canon_root).to_ascii_lowercase();
    cand_norm == root_norm
        || cand_norm
            .strip_prefix(&root_norm)
            .is_some_and(|rest| rest.starts_with('\\') || rest.starts_with('/'))
}

#[cfg(windows)]
fn is_windows_system_bash(candidate: &Path) -> bool {
    let Some(parent) = candidate.parent() else {
        return true;
    };
    let system_root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    if canonical_dir_within(parent, &system_root) {
        return true;
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let windows_apps = PathBuf::from(local_app_data)
            .join("Microsoft")
            .join("WindowsApps");
        if windows_apps.is_dir() && canonical_dir_within(parent, &windows_apps) {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn resolve_windows_posix_shell(shell: &str) -> Result<String, WorkspaceAppError> {
    let exe = if shell == "sh" { "sh.exe" } else { "bash.exe" };
    let git_candidates = [
        ("ProgramFiles", &["Git\\bin", "Git\\usr\\bin"][..]),
        ("ProgramFiles(x86)", &["Git\\bin", "Git\\usr\\bin"][..]),
        (
            "LOCALAPPDATA",
            &["Programs\\Git\\bin", "Programs\\Git\\usr\\bin"][..],
        ),
    ];
    for (env_key, rel_dirs) in git_candidates {
        if let Some(root) = std::env::var_os(env_key) {
            for rel in rel_dirs {
                let candidate = PathBuf::from(&root).join(rel).join(exe);
                if candidate.is_file() && !is_windows_system_bash(&candidate) {
                    return Ok(clean_display_path(&candidate));
                }
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        let dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();
        for dir in &dirs {
            if dir.join("git.exe").is_file() {
                if let Some(git_root) = dir.parent() {
                    for rel in ["bin", "usr\\bin"] {
                        let candidate = git_root.join(rel).join(exe);
                        if candidate.is_file() && !is_windows_system_bash(&candidate) {
                            return Ok(clean_display_path(&candidate));
                        }
                    }
                }
            }
        }
        for dir in &dirs {
            let candidate = dir.join(exe);
            if candidate.is_file() && !is_windows_system_bash(&candidate) {
                return Ok(clean_display_path(&candidate));
            }
        }
    }
    Err(WorkspaceAppError::BadRequest(
        "Git Bash not found; install Git for Windows to run bash/sh Workspace App CLIs".into(),
    ))
}

pub fn resolve_runtime_command(runtime: &str) -> Result<(String, Vec<String>), WorkspaceAppError> {
    match runtime {
        "node" => {
            let program = node_runtime::resolved_node()
                .ok()
                .flatten()
                .map(|path| clean_display_path(&path))
                .unwrap_or_else(|| "node".to_string());
            Ok((program, Vec::new()))
        }
        "python" | "python3" => {
            let program = if cfg!(windows) { "python" } else { "python3" };
            Ok((program.to_string(), Vec::new()))
        }
        "pwsh" => {
            let args = if cfg!(windows) {
                vec![
                    "-NoProfile".to_string(),
                    "-ExecutionPolicy".to_string(),
                    "Bypass".to_string(),
                    "-File".to_string(),
                ]
            } else {
                vec!["-NoProfile".to_string(), "-File".to_string()]
            };
            Ok(("pwsh".to_string(), args))
        }
        "bash" | "sh" => {
            #[cfg(windows)]
            {
                Ok((resolve_windows_posix_shell(runtime)?, Vec::new()))
            }
            #[cfg(not(windows))]
            {
                Ok((runtime.to_string(), Vec::new()))
            }
        }
        other => Ok((other.to_string(), Vec::new())),
    }
}

pub fn build_cli_env(
    instance: &ActiveAppInstance,
    slug: &str,
    payload_dir: &Path,
    data_dir: &Path,
    backend_port: Option<u16>,
    caller: &RunCallerContext,
) -> (BTreeMap<String, String>, Vec<String>) {
    let mut env = BTreeMap::new();
    let mut unset_env = Vec::new();

    if let Some(app_url) = origin::app_base_url(&instance.serve_url, &instance.app_id) {
        env.insert("DOMIOS_APP_URL".to_string(), app_url);
    } else {
        unset_env.push("DOMIOS_APP_URL".to_string());
    }

    if let Some(port) = backend_port {
        env.insert(
            "DOMIOS_APP_BACKEND_URL".to_string(),
            format!("http://127.0.0.1:{port}"),
        );
        env.insert("DOMIOS_APP_PORT".to_string(), port.to_string());
    } else {
        unset_env.push("DOMIOS_APP_BACKEND_URL".to_string());
        unset_env.push("DOMIOS_APP_PORT".to_string());
    }

    env.insert("DOMIOS_APP_ID".to_string(), instance.app_id.clone());
    env.insert("DOMIOS_APP_SLUG".to_string(), slug.to_string());
    env.insert(
        "DOMIOS_APP_DIR".to_string(),
        clean_display_path(payload_dir),
    );
    env.insert(
        "DOMIOS_APP_DATA_DIR".to_string(),
        clean_display_path(data_dir),
    );

    if let Some(tab_id) = caller.tab_id.as_deref().filter(|s| !s.is_empty()) {
        env.insert("DOMIOS_CALLER_TAB_ID".to_string(), tab_id.to_string());
    } else {
        unset_env.push("DOMIOS_CALLER_TAB_ID".to_string());
    }

    if let Some(agent_name) = caller.agent_name.as_deref().filter(|s| !s.is_empty()) {
        env.insert("DOMIOS_CALLER_AGENT".to_string(), agent_name.to_string());
    } else {
        unset_env.push("DOMIOS_CALLER_AGENT".to_string());
    }

    (env, unset_env)
}

fn resolve_caller_context(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
) -> Result<(RunCallerContext, CallerScopeVisibility), WorkspaceAppError> {
    let Some(raw_tab) = caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((
            RunCallerContext {
                tab_id: None,
                team_id: None,
                agent_name: None,
                is_general: true,
            },
            CallerScopeVisibility::Owner,
        ));
    };
    let mux = svc.mux.read();
    let resolved_id = mux
        .resolve_tab_id(raw_tab)
        .unwrap_or_else(|| raw_tab.to_string());
    let Some(tab) = mux.get_tab(&resolved_id) else {
        return Err(WorkspaceAppError::Forbidden(
            "Caller tab is no longer active".into(),
        ));
    };
    let team_id = tab
        .team_id
        .as_deref()
        .filter(|id| mux.get_team(id).is_some())
        .map(str::to_owned);
    let agent_name = {
        let trimmed = tab.title.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    };
    let is_general = scope::is_general_tab(&mux, &resolved_id);
    let visibility = CallerScopeVisibility::Agent {
        tab_id: resolved_id.clone(),
        team_id: team_id.clone(),
    };
    Ok((
        RunCallerContext {
            tab_id: Some(resolved_id),
            team_id,
            agent_name,
            is_general,
        },
        visibility,
    ))
}

fn payload_dir_for(
    instance: &ActiveAppInstance,
    saved: &SavedWorkspaceApp,
) -> Result<PathBuf, WorkspaceAppError> {
    if let WorkspaceAppSource::Dir { path, .. } = &instance.source {
        return Ok(PathBuf::from(path));
    }
    if let WorkspaceAppSource::Dir { path, .. } = &saved.source {
        return Ok(PathBuf::from(path));
    }
    Err(WorkspaceAppError::BadRequest(format!(
        "App '{}' does not have a local payload directory for cli.entry",
        saved.slug
    )))
}

impl WorkspaceAppsRegistry {
    pub fn resolve_cli_run(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: ResolveAppCliRequest,
    ) -> Result<ResolvedAppCliPlan, WorkspaceAppError> {
        let slug = req.slug.trim().to_ascii_lowercase();
        validate_slug(&slug)?;
        let (caller, visibility) = resolve_caller_context(svc, caller_tab_id)?;

        let all_saved = core_apps::collect_all_saved_apps(svc);
        let saved_from_disk;
        let saved = if let Some(app) = all_saved.iter().find(|app| app.slug == slug) {
            app
        } else {
            let apps_paths = AppsPaths::from_service(svc);
            match store::load_saved_app_by_slug(apps_paths.root(), &slug, None) {
                Ok(app) => {
                    saved_from_disk = app;
                    &saved_from_disk
                }
                Err(WorkspaceAppError::NotFound(_)) => {
                    return Err(WorkspaceAppError::NotFound(format!(
                        "App '{slug}' not found."
                    )));
                }
                Err(err) => return Err(err),
            }
        };
        if effective_visible_scopes(saved, &visibility).is_empty() {
            return Err(WorkspaceAppError::Forbidden(format!(
                "App '{slug}' is not visible in your scope."
            )));
        }

        let cli = saved
            .cli
            .as_ref()
            .ok_or_else(|| WorkspaceAppError::CliEntryMissing {
                slug: slug.clone(),
                message: format!("App '{slug}' does not declare cli.entry in its manifest."),
            })?;
        let raw_entry = cli.entry.as_deref().ok_or_else(|| {
            WorkspaceAppError::CliEntryMissing {
                slug: slug.clone(),
                message: format!(
                    "App '{slug}' declares cli '{}' without cli.entry; only apps with an app-shipped cli.entry can be invoked via `domios app run`.",
                    cli.command
                ),
            }
        })?;
        validate_cli_entry(raw_entry).map_err(WorkspaceAppError::BadRequest)?;
        let runtime = match cli.runtime.as_deref() {
            Some(declared) => {
                validate_cli_runtime(declared).map_err(WorkspaceAppError::BadRequest)?
            }
            None => infer_cli_runtime(raw_entry)
                .map_err(WorkspaceAppError::BadRequest)?
                .to_string(),
        };

        let active_snapshot: Vec<(ActiveAppInstance, Option<Arc<ManagedBackend>>)> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .map(|entry| (entry.instance.clone(), entry.backend.clone()))
                .collect()
        };
        let candidates: Vec<RunningInstanceCandidate> = {
            let mux = svc.mux.read();
            active_snapshot
                .iter()
                .map(|(inst, _)| RunningInstanceCandidate {
                    app_id: inst.app_id.clone(),
                    slug: inst.slug.clone(),
                    scope: inst.scope.clone(),
                    controller_tab_id: inst.controller_tab_id.clone(),
                    controller_tab_title: inst.controller_tab_title.clone(),
                    authorized: scope::has_full_control_locked(
                        &mux,
                        caller.tab_id.as_deref(),
                        inst,
                    ),
                })
                .collect()
        };
        let chosen_id =
            select_running_instance(&slug, &candidates, &caller, req.instance.as_deref())?;
        let (instance, backend_handle) = active_snapshot
            .into_iter()
            .find(|(inst, _)| inst.app_id == chosen_id)
            .ok_or_else(|| WorkspaceAppError::AppNotRunning {
                slug: slug.clone(),
                message: format!(
                    "No running instance of app '{slug}' found. Launch it with `domios app launch {slug}`."
                ),
            })?;

        // Query the live ManagedBackend handle after releasing the registry lock; never trust a stored status.
        let has_declared_backend = instance.backend.is_some()
            || backend_handle.is_some()
            || instance.backend_runtime.is_some();
        let backend_port = backend_handle
            .as_ref()
            .and_then(|backend| backend.active_port());
        if has_declared_backend && backend_port.is_none() {
            return Err(WorkspaceAppError::BackendNotRunning {
                slug: slug.clone(),
                app_id: instance.app_id.clone(),
                message: format!(
                    "Managed backend for app '{slug}' ({}) is not running. Reload it with `domios app reload {}` or relaunch with `domios app launch {slug}`.",
                    instance.app_id, instance.app_id
                ),
            });
        }

        let payload_dir = payload_dir_for(&instance, saved)?;
        let canon_entry = resolve_contained_cli_entry(&payload_dir, raw_entry)?;
        let canon_payload = fs::canonicalize(&payload_dir).unwrap_or(payload_dir);

        let paths = AppsPaths::from_service(svc);
        let data_dir = paths
            .primary_app_data_dir(&instance.app_id, Some(&slug))
            .unwrap_or_else(|| paths.apps_data_root().join(&slug));
        fs::create_dir_all(&data_dir).map_err(|err| {
            WorkspaceAppError::Internal(format!(
                "Failed to create app data directory '{}': {err}",
                clean_display_path(&data_dir)
            ))
        })?;

        let (program, prefix_args) = resolve_runtime_command(&runtime)?;
        let (env, unset_env) = build_cli_env(
            &instance,
            &slug,
            &canon_payload,
            &data_dir,
            backend_port,
            &caller,
        );

        svc.note_workspace_app_caller_activity(&instance.app_id, caller.tab_id.as_deref(), "cli");

        Ok(ResolvedAppCliPlan {
            app_id: instance.app_id,
            slug,
            scope: instance.scope,
            program,
            prefix_args,
            entry_path: clean_display_path(&canon_entry),
            payload_dir: clean_display_path(&canon_payload),
            env,
            unset_env,
        })
    }
}

#[cfg(test)]
#[path = "run_cli/tests.rs"]
mod tests;

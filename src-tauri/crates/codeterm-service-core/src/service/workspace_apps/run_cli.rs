use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use codeterm_types::workspace_app::{infer_cli_runtime, validate_cli_entry, validate_cli_runtime};

use super::capabilities::{effective_visible_scopes, format_scope_label, CallerScopeVisibility};
use super::core_apps;
use super::node_runtime;
use super::paths::AppsPaths;
use super::registry::{clean_display_path, WorkspaceAppsRegistry};
use super::scope;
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
}

impl From<&ActiveAppInstance> for RunningInstanceCandidate {
    fn from(inst: &ActiveAppInstance) -> Self {
        Self {
            app_id: inst.app_id.clone(),
            slug: inst.slug.clone(),
            scope: inst.scope.clone(),
            controller_tab_id: inst.controller_tab_id.clone(),
            controller_tab_title: inst.controller_tab_title.clone(),
        }
    }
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

fn can_control_candidate(caller: &RunCallerContext, cand: &RunningInstanceCandidate) -> bool {
    let Some(caller_tab) = caller.tab_id.as_deref() else {
        return true;
    };
    if cand.controller_tab_id.as_deref() == Some(caller_tab) {
        return true;
    }
    match &cand.scope {
        AppScope::Tab { tab_id } => tab_id == caller_tab,
        AppScope::Team { team_id } => caller.team_id.as_deref() == Some(team_id.as_str()),
        AppScope::General => caller.is_general,
    }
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
        if !can_control_candidate(caller, cand) {
            return Err(WorkspaceAppError::ControlledByAnotherTab {
                controller_tab_id: cand.controller_tab_id.clone(),
                controller_tab_title: cand.controller_tab_title.clone(),
            });
        }
        return Ok(cand.app_id.clone());
    }

    let eligible: Vec<&RunningInstanceCandidate> = all_active
        .iter()
        .filter(|cand| cand.slug.as_deref() == Some(slug) && can_control_candidate(caller, cand))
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

pub fn resolve_runtime_command(runtime: &str) -> (String, Vec<String>) {
    match runtime {
        "node" => {
            let program = node_runtime::resolved_node()
                .ok()
                .flatten()
                .map(|path| clean_display_path(&path))
                .unwrap_or_else(|| "node".to_string());
            (program, Vec::new())
        }
        "python" => {
            let program = if cfg!(windows) { "python" } else { "python3" };
            (program.to_string(), Vec::new())
        }
        "pwsh" => (
            "pwsh".to_string(),
            vec!["-NoProfile".to_string(), "-File".to_string()],
        ),
        "deno" => ("deno".to_string(), vec!["run".to_string()]),
        other => (other.to_string(), Vec::new()),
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

    let app_url = if let Some(port) = backend_port {
        format!("http://127.0.0.1:{port}")
    } else if let WorkspaceAppSource::Url { url, .. } = &instance.source {
        url.trim_end_matches('/').to_string()
    } else {
        instance.serve_url.trim_end_matches('/').to_string()
    };

    env.insert("DOMIOS_APP_URL".to_string(), app_url);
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

    if let Some(port) = backend_port {
        env.insert("DOMIOS_APP_PORT".to_string(), port.to_string());
    } else {
        unset_env.push("DOMIOS_APP_PORT".to_string());
    }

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
        let saved = all_saved
            .iter()
            .find(|app| app.slug == slug)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{slug}' not found.")))?;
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

        let active_snapshot: Vec<(ActiveAppInstance, Option<u16>)> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .map(|entry| {
                    let port = entry
                        .backend
                        .as_ref()
                        .and_then(|backend| backend.runtime_info().port)
                        .or_else(|| entry.instance.backend_runtime.as_ref().and_then(|r| r.port));
                    (entry.instance.clone(), port)
                })
                .collect()
        };
        let candidates: Vec<RunningInstanceCandidate> = active_snapshot
            .iter()
            .map(|(inst, _)| RunningInstanceCandidate::from(inst))
            .collect();
        let chosen_id =
            select_running_instance(&slug, &candidates, &caller, req.instance.as_deref())?;
        let (instance, backend_port) = active_snapshot
            .into_iter()
            .find(|(inst, _)| inst.app_id == chosen_id)
            .ok_or_else(|| WorkspaceAppError::AppNotRunning {
                slug: slug.clone(),
                message: format!(
                    "No running instance of app '{slug}' found. Launch it with `domios app launch {slug}`."
                ),
            })?;

        let payload_dir = payload_dir_for(&instance, saved)?;
        let canon_entry = resolve_contained_cli_entry(&payload_dir, raw_entry)?;
        let canon_payload = fs::canonicalize(&payload_dir).unwrap_or(payload_dir);

        let paths = AppsPaths::from_service(svc);
        let data_dir = paths
            .primary_app_data_dir(&instance.app_id, Some(&slug))
            .unwrap_or_else(|| paths.apps_data_root().join(&slug));
        let _ = fs::create_dir_all(&data_dir);

        let (program, prefix_args) = resolve_runtime_command(&runtime);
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

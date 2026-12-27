use codeterm_types::agent::role_kind::builtins::GENERAL_AGENT;

use super::types::{
    ActiveAppInstance, AppScope, BindWorkspaceAppRequest, ListAppsFilter, SavedWorkspaceApp,
    WorkspaceAppError,
};
use super::validation::validate_path_segment;
use crate::multiplexer::state::MultiplexerState;
use crate::service::ServiceContext;

pub struct ResolvedTarget {
    pub scope: AppScope,
    pub workspace_id: String,
    pub controller_tab_id: Option<String>,
    pub controller_tab_title: Option<String>,
    pub caller_tab_cwd: Option<String>,
    pub workspace_cwd: Option<String>,
}

pub(crate) fn validate_inventory_scope(scope: &AppScope) -> Result<(), String> {
    let id = match scope {
        AppScope::Team { team_id } => team_id,
        AppScope::Tab { tab_id } => tab_id,
        AppScope::General => return Ok(()),
    };
    if id.is_empty() || id.trim() != id {
        return Err("app scope has an invalid identity".into());
    }
    Ok(())
}

pub(crate) fn validate_inventory_team(team_id: Option<&str>) -> Result<(), String> {
    match team_id {
        Some(id) if id.is_empty() || id.trim() != id => {
            Err("app has an invalid bundled Team identity".into())
        }
        _ => Ok(()),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct AppTeamIdentity {
    id: String,
    workspace_id: String,
    created_at: u64,
}

pub(super) struct ActiveAppAdmission {
    pub team_ids: Vec<String>,
    pub identities: Vec<AppTeamIdentity>,
    pub apps_root: std::path::PathBuf,
}

pub(super) fn capture_active_app_admission(
    svc: &ServiceContext,
    app: &ActiveAppInstance,
) -> Result<ActiveAppAdmission, WorkspaceAppError> {
    let team_ids = active_app_team_ids(svc, app, &app.scope, app.controller_tab_id.as_deref())?;
    let identities = capture_app_team_identities(svc, &team_ids)?;
    Ok(ActiveAppAdmission {
        team_ids,
        identities,
        apps_root: super::paths::AppsPaths::from_service(svc)
            .root()
            .to_path_buf(),
    })
}

pub(super) fn extend_app_team_identities(
    svc: &ServiceContext,
    captured: &[AppTeamIdentity],
    team_ids: &[String],
) -> Result<Vec<AppTeamIdentity>, WorkspaceAppError> {
    let identities = capture_app_team_identities(svc, team_ids)?;
    if captured.iter().any(|old| !identities.contains(old)) {
        return Err(WorkspaceAppError::Forbidden(
            "App Team identity changed".into(),
        ));
    }
    Ok(identities)
}

pub(super) fn app_team_ids(
    svc: &ServiceContext,
    saved: Option<&SavedWorkspaceApp>,
    extra_scope: &AppScope,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mux = svc.mux.read();
    app_team_ids_locked(&mux, saved, extra_scope)
}

pub(super) fn app_team_ids_locked(
    mux: &MultiplexerState,
    saved: Option<&SavedWorkspaceApp>,
    extra_scope: &AppScope,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mut ids = collect_app_team_ids(mux, vec![extra_scope], None)?;
    if let Some(saved) = saved {
        let mut historical = vec![&saved.scope];
        historical.extend(saved.installed_scopes.iter());
        ids.extend(collect_app_team_ids_tolerant(
            mux,
            historical,
            saved.bundled_by_team.as_deref(),
        )?);
        ids.sort();
        ids.dedup();
    }
    Ok(ids)
}

pub(super) fn active_app_team_ids(
    svc: &ServiceContext,
    app: &ActiveAppInstance,
    next_scope: &AppScope,
    next_controller: Option<&str>,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mux = svc.mux.read();
    active_app_team_ids_locked(&mux, app, next_scope, next_controller)
}

pub(super) fn active_app_team_ids_locked(
    mux: &MultiplexerState,
    app: &ActiveAppInstance,
    next_scope: &AppScope,
    next_controller: Option<&str>,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mut scopes = vec![app.scope.clone(), next_scope.clone()];
    for tab_id in [app.controller_tab_id.as_deref(), next_controller]
        .into_iter()
        .flatten()
    {
        scopes.push(AppScope::Tab {
            tab_id: tab_id.to_string(),
        });
    }
    collect_app_team_ids(mux, scopes.iter().collect(), app.bundled_by_team.as_deref())
}

pub(super) fn stoppable_app_team_ids(
    mux: &MultiplexerState,
    app: &ActiveAppInstance,
) -> Result<Vec<String>, WorkspaceAppError> {
    let controller = app.controller_tab_id.as_ref().map(|tab_id| AppScope::Tab {
        tab_id: tab_id.clone(),
    });
    let scopes = std::iter::once(&app.scope)
        .chain(controller.as_ref())
        .collect();
    let mut ids = collect_app_team_ids_tolerant(mux, scopes, app.bundled_by_team.as_deref())?;
    ids.retain(|id| mux.get_team(id).is_some());
    Ok(ids)
}

pub(super) fn can_manage_orphaned_app(
    is_general: bool,
    live_owner_team: Option<&str>,
    caller_team: Option<&str>,
    caller_manages_team: bool,
) -> bool {
    is_general
        || (caller_manages_team && live_owner_team.is_some() && live_owner_team == caller_team)
}

pub(super) fn target_team_ids(
    svc: &ServiceContext,
    scope: &AppScope,
    controller: Option<&str>,
    bundled_team: Option<&str>,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mux = svc.mux.read();
    target_team_ids_locked(&mux, scope, controller, bundled_team)
}

pub(super) fn target_team_ids_locked(
    mux: &MultiplexerState,
    scope: &AppScope,
    controller: Option<&str>,
    bundled_team: Option<&str>,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mut scopes = vec![scope.clone()];
    if let Some(tab_id) = controller {
        scopes.push(AppScope::Tab {
            tab_id: tab_id.to_string(),
        });
    }
    collect_app_team_ids(mux, scopes.iter().collect(), bundled_team)
}

pub(super) fn active_and_saved_team_ids(
    svc: &ServiceContext,
    active: &ActiveAppInstance,
    saved: &SavedWorkspaceApp,
) -> Result<Vec<String>, WorkspaceAppError> {
    let mut ids = app_team_ids(svc, Some(saved), &active.scope)?;
    ids.extend(active_app_team_ids(
        svc,
        active,
        &active.scope,
        active.controller_tab_id.as_deref(),
    )?);
    ids.sort();
    ids.dedup();
    Ok(ids)
}

fn collect_app_team_ids(
    mux: &MultiplexerState,
    scopes: Vec<&AppScope>,
    bundled_team: Option<&str>,
) -> Result<Vec<String>, WorkspaceAppError> {
    collect_app_team_ids_inner(mux, scopes, bundled_team, true)
}

fn collect_app_team_ids_tolerant(
    mux: &MultiplexerState,
    scopes: Vec<&AppScope>,
    bundled_team: Option<&str>,
) -> Result<Vec<String>, WorkspaceAppError> {
    collect_app_team_ids_inner(mux, scopes, bundled_team, false)
}

fn collect_app_team_ids_inner(
    mux: &MultiplexerState,
    scopes: Vec<&AppScope>,
    bundled_team: Option<&str>,
    require_live_tabs: bool,
) -> Result<Vec<String>, WorkspaceAppError> {
    validate_inventory_team(bundled_team).map_err(WorkspaceAppError::Internal)?;
    let mut ids: Vec<String> = bundled_team.into_iter().map(str::to_owned).collect();
    for scope in scopes {
        validate_inventory_scope(scope).map_err(WorkspaceAppError::Internal)?;
        match scope {
            AppScope::Team { team_id } => ids.push(team_id.clone()),
            AppScope::Tab { tab_id } => {
                let Some(tab) = mux.get_tab(tab_id) else {
                    if require_live_tabs {
                        return Err(WorkspaceAppError::NotFound(format!(
                            "App scope tab '{tab_id}' not found"
                        )));
                    }
                    continue;
                };
                if let Some(team_id) = &tab.team_id {
                    ids.push(team_id.clone());
                }
            }
            AppScope::General => {}
        }
    }
    ids.sort();
    ids.dedup();
    if !require_live_tabs {
        ids.retain(|id| mux.get_team(id).is_some());
    }
    Ok(ids)
}

pub(super) fn capture_app_team_identities(
    svc: &ServiceContext,
    team_ids: &[String],
) -> Result<Vec<AppTeamIdentity>, WorkspaceAppError> {
    let mux = svc.mux.read();
    let mut ids = team_ids.to_vec();
    ids.sort();
    ids.dedup();
    ids.into_iter()
        .map(|id| {
            if id.is_empty() || id.trim() != id {
                return Err(WorkspaceAppError::BadRequest("Invalid Team id".into()));
            }
            let team = mux
                .get_team(&id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("Team '{id}' not found")))?;
            Ok(AppTeamIdentity {
                id,
                workspace_id: team.workspace_id.clone(),
                created_at: team.created_at,
            })
        })
        .collect()
}

pub(super) fn with_app_lifecycle_commit<T>(
    svc: &ServiceContext,
    identities: &[AppTeamIdentity],
    caller_tab_id: Option<&str>,
    target_scope: Option<&AppScope>,
    operation: impl FnOnce() -> Result<T, WorkspaceAppError>,
) -> Result<T, WorkspaceAppError> {
    let commit = || {
        {
            let mux = svc.mux.read();
            for identity in identities {
                let team = mux.get_team(&identity.id).ok_or_else(|| {
                    WorkspaceAppError::NotFound(format!("Team '{}' not found", identity.id))
                })?;
                if team.workspace_id != identity.workspace_id
                    || team.created_at != identity.created_at
                {
                    return Err(WorkspaceAppError::Forbidden("Team identity changed".into()));
                }
            }
            if let Some(scope) = target_scope {
                let resolved =
                    validate_and_resolve_scope(&mux, caller_tab_id, scope.clone(), true)?;
                if &resolved != scope {
                    return Err(WorkspaceAppError::Forbidden("App scope changed".into()));
                }
                let team_id = match scope {
                    AppScope::Team { team_id } => Some(team_id.as_str()),
                    AppScope::Tab { tab_id } => {
                        mux.get_tab(tab_id).and_then(|tab| tab.team_id.as_deref())
                    }
                    AppScope::General => None,
                };
                if team_id.is_some_and(|id| !identities.iter().any(|identity| identity.id == id)) {
                    return Err(WorkspaceAppError::Forbidden(
                        "App Team admission changed".into(),
                    ));
                }
            }
        }
        operation()
    };
    svc.with_app_root_read(|| {
        if identities.is_empty() {
            commit()
        } else {
            let ids: Vec<&str> = identities
                .iter()
                .map(|identity| identity.id.as_str())
                .collect();
            svc.with_team_lifecycle_admission(&ids, commit)
                .map_err(WorkspaceAppError::Internal)?
        }
    })
    .map_err(WorkspaceAppError::Internal)?
}

pub fn is_general_tab(mux: &MultiplexerState, tab_id: &str) -> bool {
    let Some(tab) = mux.get_tab(tab_id) else {
        return false;
    };
    if tab.role_profile.as_deref() == Some(GENERAL_AGENT) {
        return true;
    }
    mux.find_workspace_for_tab(tab_id)
        .and_then(|ws_id| mux.get_workspace(&ws_id))
        .is_some_and(|ws| ws.protected)
}

pub fn resolve_general_workspace_id(mux: &MultiplexerState) -> String {
    mux.list_workspaces()
        .iter()
        .find(|ws| ws.protected)
        .map(|ws| ws.id.clone())
        .unwrap_or_default()
}

fn resolve_team_workspace_id(
    mux: &MultiplexerState,
    team_id: &str,
    caller_ws: Option<&str>,
    requested_ws: Option<&str>,
) -> String {
    if let Some(ws) = mux.team_workspace(team_id) {
        return ws;
    }
    if let Some(team) = mux.get_team(team_id) {
        if !team.workspace_id.is_empty() {
            return team.workspace_id.clone();
        }
    }
    if let Some(ws) = caller_ws.filter(|s| !s.is_empty()) {
        return ws.to_string();
    }
    requested_ws
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_string()
}

pub fn validate_and_resolve_scope(
    mux: &MultiplexerState,
    caller_tab_id: Option<&str>,
    requested_scope: AppScope,
    enforce_agent_membership: bool,
) -> Result<AppScope, WorkspaceAppError> {
    match requested_scope {
        AppScope::Tab { tab_id } => {
            let trimmed = tab_id.trim();
            let resolved_id = if trimmed.is_empty() {
                caller_tab_id.map(str::to_owned).ok_or_else(|| {
                    WorkspaceAppError::BadRequest("tab_id is required for tab scope".into())
                })?
            } else {
                mux.resolve_tab_id(trimmed).ok_or_else(|| {
                    WorkspaceAppError::NotFound(format!("Tab '{trimmed}' not found"))
                })?
            };
            if mux.get_tab(&resolved_id).is_none() {
                return Err(WorkspaceAppError::NotFound(format!(
                    "Tab '{resolved_id}' not found"
                )));
            }
            if enforce_agent_membership {
                if let Some(caller) = caller_tab_id {
                    if resolved_id != caller {
                        return Err(WorkspaceAppError::Forbidden(
                            "Agent tabs can only scope apps to their own tab".into(),
                        ));
                    }
                }
            }
            Ok(AppScope::Tab {
                tab_id: resolved_id,
            })
        }
        AppScope::Team { team_id } => {
            let trimmed = team_id.trim();
            let resolved_team = if trimmed.is_empty() {
                let caller = caller_tab_id.ok_or_else(|| {
                    WorkspaceAppError::BadRequest("team_id is required for team scope".into())
                })?;
                mux.get_tab(caller)
                    .and_then(|t| t.team_id.clone())
                    .ok_or_else(|| {
                        WorkspaceAppError::BadRequest(
                            "Caller tab does not belong to a team; specify team_id".into(),
                        )
                    })?
            } else {
                trimmed.to_string()
            };
            if mux.get_team(&resolved_team).is_none() {
                return Err(WorkspaceAppError::NotFound(format!(
                    "Team '{resolved_team}' not found"
                )));
            }
            if enforce_agent_membership {
                if let Some(caller) = caller_tab_id {
                    let caller_team = mux.get_tab(caller).and_then(|t| t.team_id.as_deref());
                    if caller_team != Some(resolved_team.as_str()) {
                        return Err(WorkspaceAppError::Forbidden(
                            "Agent tabs can only scope apps to their own team".into(),
                        ));
                    }
                }
            }
            Ok(AppScope::Team {
                team_id: resolved_team,
            })
        }
        AppScope::General => {
            if enforce_agent_membership {
                if let Some(caller) = caller_tab_id {
                    if !is_general_tab(mux, caller) {
                        return Err(WorkspaceAppError::Forbidden(
                            "Only General tabs or the owner may scope apps to general".into(),
                        ));
                    }
                }
            }
            Ok(AppScope::General)
        }
    }
}

pub fn resolve_open_target(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    requested_scope: Option<AppScope>,
    requested_workspace_id: Option<&str>,
) -> Result<ResolvedTarget, WorkspaceAppError> {
    let mux = svc.mux.read();
    let (caller_ws, caller_tab_cwd) =
        validate_caller_workspace(&mux, caller_tab_id, requested_workspace_id)?;

    let scope = match requested_scope {
        Some(scope) => validate_and_resolve_scope(&mux, caller_tab_id, scope, true)?,
        None => match caller_tab_id {
            Some(tid) => AppScope::Tab {
                tab_id: tid.to_owned(),
            },
            None => {
                return Err(WorkspaceAppError::BadRequest(
                    "Apps must belong to a tab, team, or general — workspace-scoped apps are not supported".into(),
                ));
            }
        },
    };

    build_resolved_target(
        &mux,
        scope,
        caller_ws.as_deref(),
        caller_tab_cwd,
        requested_workspace_id,
    )
}

pub(super) fn revalidate_open_target(
    mux: &MultiplexerState,
    caller_tab_id: Option<&str>,
    requested_workspace_id: Option<&str>,
    expected_scope: &AppScope,
    expected_workspace_id: &str,
    expected_controller: Option<&str>,
) -> Result<(), WorkspaceAppError> {
    let (caller_ws, caller_cwd) =
        validate_caller_workspace(mux, caller_tab_id, requested_workspace_id)?;
    let scope = validate_and_resolve_scope(mux, caller_tab_id, expected_scope.clone(), true)?;
    let target = build_resolved_target(
        mux,
        scope,
        caller_ws.as_deref(),
        caller_cwd,
        requested_workspace_id,
    )?;
    if &target.scope != expected_scope
        || target.workspace_id != expected_workspace_id
        || target.controller_tab_id.as_deref() != expected_controller
    {
        return Err(WorkspaceAppError::Forbidden("App target changed".into()));
    }
    Ok(())
}

pub fn resolve_launch_target(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    requested_scope: Option<AppScope>,
    requested_workspace_id: Option<&str>,
    saved: &SavedWorkspaceApp,
) -> Result<ResolvedTarget, WorkspaceAppError> {
    let mux = svc.mux.read();
    let (caller_ws, caller_tab_cwd) =
        validate_caller_workspace(&mux, caller_tab_id, requested_workspace_id)?;

    let scope = match requested_scope {
        Some(scope) => validate_and_resolve_scope(&mux, caller_tab_id, scope, true)?,
        None => match caller_tab_id {
            Some(caller) => match &saved.scope {
                AppScope::Team { team_id }
                    if mux.get_tab(caller).and_then(|t| t.team_id.as_deref())
                        == Some(team_id.as_str()) =>
                {
                    AppScope::Team {
                        team_id: team_id.clone(),
                    }
                }
                AppScope::General if is_general_tab(&mux, caller) => AppScope::General,
                _ => AppScope::Tab {
                    tab_id: caller.to_owned(),
                },
            },
            None => match &saved.scope {
                AppScope::Team { team_id } if mux.get_team(team_id).is_some() => {
                    saved.scope.clone()
                }
                _ => AppScope::General,
            },
        },
    };

    build_resolved_target(
        &mux,
        scope,
        caller_ws.as_deref(),
        caller_tab_cwd,
        requested_workspace_id,
    )
}

pub(super) fn validate_caller_workspace(
    mux: &MultiplexerState,
    caller_tab_id: Option<&str>,
    requested_workspace_id: Option<&str>,
) -> Result<(Option<String>, Option<String>), WorkspaceAppError> {
    if let Some(tab_id) = caller_tab_id {
        let tab = mux
            .get_tab(tab_id)
            .ok_or_else(|| WorkspaceAppError::Forbidden("Caller tab is no longer active".into()))?;
        let tab_ws = mux.find_workspace_for_tab(tab_id).ok_or_else(|| {
            WorkspaceAppError::Forbidden("Caller tab has no live workspace".into())
        })?;
        if let Some(req_ws) = requested_workspace_id.filter(|ws| !ws.is_empty()) {
            if req_ws != tab_ws {
                return Err(WorkspaceAppError::Forbidden(
                    "Agent tabs cannot access apps in another workspace".into(),
                ));
            }
        }
        Ok((Some(tab_ws), tab.cwd.clone()))
    } else {
        if let Some(req_ws) = requested_workspace_id.filter(|ws| !ws.is_empty()) {
            validate_path_segment(req_ws, "workspace_id")?;
            if mux.get_workspace(req_ws).is_none() {
                return Err(WorkspaceAppError::NotFound(format!(
                    "Workspace '{req_ws}' not found"
                )));
            }
        }
        Ok((None, None))
    }
}

fn build_resolved_target(
    mux: &MultiplexerState,
    scope: AppScope,
    caller_ws: Option<&str>,
    caller_tab_cwd: Option<String>,
    requested_workspace_id: Option<&str>,
) -> Result<ResolvedTarget, WorkspaceAppError> {
    let (workspace_id, controller_tab_id, controller_tab_title) = match &scope {
        AppScope::Tab { tab_id } => {
            let tab = mux
                .get_tab(tab_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("Tab '{tab_id}' not found")))?;
            let ws_id = mux
                .find_workspace_for_tab(tab_id)
                .or_else(|| requested_workspace_id.map(str::to_owned))
                .unwrap_or_default();
            (ws_id, Some(tab_id.clone()), Some(tab.title.clone()))
        }
        AppScope::Team { team_id } => {
            let ws_id = resolve_team_workspace_id(mux, team_id, caller_ws, requested_workspace_id);
            (ws_id, None, None)
        }
        AppScope::General => {
            let ws_id = requested_workspace_id
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| caller_ws.map(str::to_owned))
                .unwrap_or_else(|| resolve_general_workspace_id(mux));
            (ws_id, None, None)
        }
    };

    let workspace_cwd = (!workspace_id.is_empty())
        .then(|| {
            mux.get_workspace(&workspace_id)
                .and_then(|ws| ws.cwd.clone())
        })
        .flatten();

    Ok(ResolvedTarget {
        scope,
        workspace_id,
        controller_tab_id,
        controller_tab_title,
        caller_tab_cwd,
        workspace_cwd,
    })
}

pub fn resolve_bind_update(
    mux: &MultiplexerState,
    current: &ActiveAppInstance,
    req: BindWorkspaceAppRequest,
) -> Result<(AppScope, Option<String>, Option<String>, String), WorkspaceAppError> {
    if let Some(requested_scope) = req.scope {
        let resolved = validate_and_resolve_scope(mux, None, requested_scope, false)?;
        let target = build_resolved_target(mux, resolved, None, None, Some(&current.workspace_id))?;
        return Ok((
            target.scope,
            target.controller_tab_id,
            target.controller_tab_title,
            target.workspace_id,
        ));
    }

    if let Some(target_tab) = req.controller_tab_id {
        let resolved_id = mux
            .resolve_tab_id(&target_tab)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("Tab '{target_tab}' not found")))?;
        let tab = mux
            .get_tab(&resolved_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("Tab '{target_tab}' not found")))?;
        let ws_id = mux
            .find_workspace_for_tab(&resolved_id)
            .unwrap_or_else(|| current.workspace_id.clone());
        return Ok((
            AppScope::Tab {
                tab_id: resolved_id.clone(),
            },
            Some(resolved_id),
            Some(tab.title.clone()),
            ws_id,
        ));
    }

    let previous_tab_id = current
        .controller_tab_id
        .as_deref()
        .or(match &current.scope {
            AppScope::Tab { tab_id } => Some(tab_id.as_str()),
            _ => None,
        });
    if let Some(tid) = previous_tab_id {
        if let Some(team_id) = mux.get_tab(tid).and_then(|t| t.team_id.clone()) {
            let ws_id = resolve_team_workspace_id(mux, &team_id, None, Some(&current.workspace_id));
            return Ok((AppScope::Team { team_id }, None, None, ws_id));
        }
    }

    let ws_id = if current.workspace_id.is_empty() {
        resolve_general_workspace_id(mux)
    } else {
        current.workspace_id.clone()
    };
    Ok((AppScope::General, None, None, ws_id))
}

pub fn has_full_control(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    instance: &ActiveAppInstance,
) -> bool {
    has_full_control_locked(&svc.mux.read(), caller_tab_id, instance)
}

pub(super) fn has_full_control_locked(
    mux: &MultiplexerState,
    caller_tab_id: Option<&str>,
    instance: &ActiveAppInstance,
) -> bool {
    let Some(caller) = caller_tab_id else {
        return true;
    };
    if mux.get_tab(caller).is_none() {
        return false;
    }
    if instance.controller_tab_id.as_deref() == Some(caller) {
        return true;
    }
    match &instance.scope {
        AppScope::Tab { tab_id } => tab_id == caller,
        AppScope::Team { team_id } => {
            mux.get_team(team_id).is_some()
                && mux.get_tab(caller).and_then(|t| t.team_id.as_deref()) == Some(team_id.as_str())
        }
        AppScope::General => is_general_tab(mux, caller),
    }
}

pub fn validate_list_filter(filter: &ListAppsFilter) -> Result<(), WorkspaceAppError> {
    if let Some(ws) = filter.workspace_id.as_deref().filter(|s| !s.is_empty()) {
        validate_path_segment(ws, "workspace_id")?;
    }
    if let Some(scope) = filter.scope.as_deref().filter(|s| !s.is_empty()) {
        if !matches!(scope, "tab" | "team" | "general") {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Invalid scope filter '{scope}': expected 'tab', 'team', or 'general'"
            )));
        }
    }
    Ok(())
}

fn scope_matches_kind(scope: &AppScope, kind: &str) -> bool {
    match kind {
        "tab" => matches!(scope, AppScope::Tab { .. }),
        "team" => matches!(scope, AppScope::Team { .. }),
        "general" => matches!(scope, AppScope::General),
        _ => false,
    }
}

pub fn matches_active_filter(instance: &ActiveAppInstance, filter: &ListAppsFilter) -> bool {
    if let Some(ws) = filter.workspace_id.as_deref().filter(|s| !s.is_empty()) {
        if instance.workspace_id != ws {
            return false;
        }
    }
    if let Some(kind) = filter.scope.as_deref().filter(|s| !s.is_empty()) {
        if !scope_matches_kind(&instance.scope, kind) {
            return false;
        }
    }
    if let Some(team_id) = filter.team_id.as_deref().filter(|s| !s.is_empty()) {
        if !matches!(&instance.scope, AppScope::Team { team_id: id } if id == team_id) {
            return false;
        }
    }
    if let Some(tab_id) = filter.tab_id.as_deref().filter(|s| !s.is_empty()) {
        let by_scope = matches!(&instance.scope, AppScope::Tab { tab_id: id } if id == tab_id);
        let by_controller = instance.controller_tab_id.as_deref() == Some(tab_id);
        if !by_scope && !by_controller {
            return false;
        }
    }
    true
}

pub fn effective_installed_scopes(saved: &SavedWorkspaceApp) -> Vec<&AppScope> {
    if super::scope_visibility::is_scope_visibility_managed(saved) {
        return saved.installed_scopes.iter().collect();
    }
    if !saved.installed_scopes.is_empty() {
        return saved.installed_scopes.iter().collect();
    }
    vec![&saved.scope]
}

fn saved_has_scope(saved: &SavedWorkspaceApp, predicate: impl Fn(&AppScope) -> bool) -> bool {
    effective_installed_scopes(saved).into_iter().any(predicate)
}

pub fn matches_saved_filter(saved: &SavedWorkspaceApp, filter: &ListAppsFilter) -> bool {
    if let Some(ws) = filter.workspace_id.as_deref().filter(|s| !s.is_empty()) {
        if saved.workspace_id != ws {
            return false;
        }
    }
    if let Some(kind) = filter.scope.as_deref().filter(|s| !s.is_empty()) {
        if !saved_has_scope(saved, |s| scope_matches_kind(s, kind)) {
            return false;
        }
    }
    if let Some(team_id) = filter.team_id.as_deref().filter(|s| !s.is_empty()) {
        if !saved_has_scope(
            saved,
            |s| matches!(s, AppScope::Team { team_id: id } if id == team_id),
        ) {
            return false;
        }
    }
    if let Some(tab_id) = filter.tab_id.as_deref().filter(|s| !s.is_empty()) {
        if !saved_has_scope(
            saved,
            |s| matches!(s, AppScope::Tab { tab_id: id } if id == tab_id),
        ) {
            return false;
        }
    }
    true
}

pub fn is_bundled_scope(saved: &SavedWorkspaceApp, scope: &AppScope) -> bool {
    let Some(team_ref) = saved.bundled_by_team.as_deref() else {
        return false;
    };
    match scope {
        AppScope::Team { team_id } => team_id == team_ref || *scope == saved.scope,
        _ => false,
    }
}

pub fn scope_matches_team(svc: &ServiceContext, target_scope: &AppScope, team_id: &str) -> bool {
    match target_scope {
        AppScope::Team { team_id: id } => id == team_id,
        AppScope::Tab { tab_id } => {
            svc.mux
                .read()
                .get_tab(tab_id)
                .and_then(|t| t.team_id.as_deref())
                == Some(team_id)
        }
        AppScope::General => false,
    }
}

pub fn scope_controls_saved_app(
    svc: &ServiceContext,
    target_scope: &AppScope,
    existing: &SavedWorkspaceApp,
) -> bool {
    if let Some(owner_team) = existing.bundled_by_team.as_deref() {
        return scope_matches_team(svc, target_scope, owner_team);
    }
    match &existing.scope {
        AppScope::Tab { tab_id } => {
            matches!(target_scope, AppScope::Tab { tab_id: id } if id == tab_id)
        }
        AppScope::Team { team_id } => scope_matches_team(svc, target_scope, team_id),
        AppScope::General => matches!(target_scope, AppScope::General),
    }
}

pub fn caller_controls_saved_app(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    existing: &SavedWorkspaceApp,
) -> bool {
    let Some(caller) = caller_tab_id else {
        return true;
    };
    let mux = svc.mux.read();
    if let Some(owner_team) = existing.bundled_by_team.as_deref() {
        return mux.get_team(owner_team).is_some()
            && mux.get_tab(caller).and_then(|t| t.team_id.as_deref()) == Some(owner_team);
    }
    match &existing.scope {
        AppScope::Tab { tab_id } => tab_id == caller,
        AppScope::Team { team_id } => {
            mux.get_team(team_id).is_some()
                && mux.get_tab(caller).and_then(|t| t.team_id.as_deref()) == Some(team_id.as_str())
        }
        AppScope::General => is_general_tab(&mux, caller),
    }
}

pub fn check_bundled_by_team_for_caller(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    bundled_by_team: Option<&str>,
) -> Result<(), WorkspaceAppError> {
    let Some(team_id) = bundled_by_team else {
        return Ok(());
    };
    let mux = svc.mux.read();
    if mux.get_team(team_id).is_none() {
        return Err(WorkspaceAppError::NotFound(format!(
            "Team '{team_id}' not found"
        )));
    }
    if caller_tab_id.is_some_and(|caller| {
        mux.get_tab(caller).and_then(|t| t.team_id.as_deref()) != Some(team_id)
    }) {
        return Err(WorkspaceAppError::Forbidden(
            "Agent tabs may only set bundled_by_team to their own team".into(),
        ));
    }
    Ok(())
}

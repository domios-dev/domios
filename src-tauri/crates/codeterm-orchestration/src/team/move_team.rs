use std::collections::BTreeSet;
use std::path::Path;

use codeterm_service_core::cron::store::{commit, CronChange, CronJob, Prepared};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::service::billing::LimitKey;
use codeterm_service_core::service::general_agent::is_general_agent;
use codeterm_service_core::service::session_persist::{self, SessionPersistUrgency};
use codeterm_service_core::service::team_core::TeamMutationCaller;
use codeterm_service_core::service::workspace_cwd::rebase_path;
use codeterm_service_core::service::{MuxEmitCause, ServiceContext};
use codeterm_service_core::{CronState, CronWake};
use codeterm_types::team::{Team, TeamLifecycle};
use serde::{Deserialize, Serialize};

use super::{authorize_team_manager, reject_remote_team_mutation};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoveTeamResult {
    pub team: Team,
    pub from_workspace_id: String,
    pub to_workspace_id: String,
    pub moved_tabs: Vec<String>,
    pub updated_plans: Vec<String>,
    pub updated_crons: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

pub(super) fn authorize_team_move(
    mux: &MultiplexerState,
    team_id: &str,
    caller: &TeamMutationCaller,
) -> Result<(), String> {
    if mux.get_team(team_id).is_none() {
        return Err(format!("Team {team_id} not found"));
    }
    reject_remote_team_mutation(mux, team_id)?;
    match caller {
        TeamMutationCaller::AuthenticatedMeshPeer(_)
        | TeamMutationCaller::Human
        | TeamMutationCaller::HumanConfirmedHeaderless => Ok(()),
        TeamMutationCaller::Unattributed => Err(format!(
            "Unattributed caller is not authorized to move Team {team_id}"
        )),
        TeamMutationCaller::AgentTab(tab_id) => {
            let caller_tab = mux
                .get_tab(tab_id)
                .ok_or_else(|| format!("Caller tab {tab_id} not found"))?;
            if is_general_agent(caller_tab) {
                return Ok(());
            }
            authorize_team_manager(mux, team_id, caller)
        }
    }
}

fn same_folder(left: &str, right: &str) -> bool {
    codeterm_paths::normalize_cwd(left) == codeterm_paths::normalize_cwd(right)
}

fn relocate_cron_job(
    job: &mut CronJob,
    to_workspace_id: &str,
    from_ws_cwd: Option<&str>,
    to_ws_cwd: Option<&str>,
    plan_project: Option<&str>,
) -> bool {
    let mut changed = false;
    if job.workspace_id != to_workspace_id {
        job.workspace_id = to_workspace_id.to_string();
        changed = true;
    }
    if job.is_plan_control_loop() {
        let next_cwd = plan_project
            .map(str::to_string)
            .or_else(|| to_ws_cwd.map(str::to_string));
        if let Some(next) = next_cwd {
            if job.cwd.as_deref() != Some(next.as_str()) {
                job.cwd = Some(next);
                changed = true;
            }
        } else if let (Some(existing), Some(old)) = (job.cwd.as_deref(), from_ws_cwd) {
            if same_folder(existing, old) {
                job.cwd = None;
                changed = true;
            }
        }
        return changed;
    }
    if let Some(existing) = job.cwd.as_deref() {
        if let Some(to_cwd) = to_ws_cwd {
            if let Some(rebased) = from_ws_cwd.and_then(|old| rebase_path(existing, old, to_cwd)) {
                if rebased != existing {
                    job.cwd = Some(rebased);
                    changed = true;
                }
            }
        } else if from_ws_cwd.is_some_and(|old| same_folder(existing, old)) {
            job.cwd = None;
            changed = true;
        }
    }
    changed
}

fn resolve_destination_workspace(mux: &MultiplexerState, selector: &str) -> Result<String, String> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err("Destination workspace cannot be empty".into());
    }
    if mux.get_workspace(trimmed).is_some() {
        return Ok(trimmed.to_string());
    }
    let workspaces = mux.list_workspaces();
    let name_matches: Vec<&str> = workspaces
        .iter()
        .filter(|ws| ws.name.eq_ignore_ascii_case(trimmed))
        .map(|ws| ws.id.as_str())
        .collect();
    if name_matches.len() == 1 {
        return Ok(name_matches[0].to_string());
    }
    if name_matches.len() > 1 {
        return Err(format!("Ambiguous workspace name: {trimmed}"));
    }
    let prefix_matches: Vec<&str> = workspaces
        .iter()
        .filter(|ws| ws.id.starts_with(trimmed))
        .map(|ws| ws.id.as_str())
        .collect();
    if prefix_matches.len() == 1 {
        return Ok(prefix_matches[0].to_string());
    }
    if prefix_matches.len() > 1 {
        return Err(format!("Ambiguous workspace id prefix: {trimmed}"));
    }
    Err(format!("Destination workspace not found: {trimmed}"))
}

fn canonical_project_pair(cwd: &str) -> (String, String) {
    let project = codeterm_paths::strip_verbatim_prefix(cwd);
    let canonical = codeterm_paths::strip_verbatim_prefix(
        &codeterm_plan::service_plan::paths::project_root(Path::new(&project))
            .display()
            .to_string(),
    );
    (project, canonical)
}

fn rollback_mux_move(
    svc: &ServiceContext,
    team_id: &str,
    from_workspace_id: &str,
    to_workspace_id: &str,
    moved_records: &[(String, String)],
    original_active_tabs: &[(String, Option<String>)],
) -> Vec<String> {
    let mut errors = Vec::new();
    let mut mux = svc.mux.write();
    for (tab_id, source_ws) in moved_records.iter().rev() {
        if let Err(error) = mux.move_tab_allowing_empty_source(tab_id, to_workspace_id, source_ws) {
            errors.push(format!(
                "tab {tab_id} could not return to workspace {source_ws}: {error}"
            ));
        }
    }
    if let Err(error) = mux.set_team_workspace(team_id, from_workspace_id.to_string()) {
        errors.push(format!(
            "Team {team_id} could not reset to workspace {from_workspace_id}: {error}"
        ));
    }
    for (ws_id, saved_active) in original_active_tabs {
        if let Some(workspace) = mux.get_workspace_mut(ws_id) {
            if saved_active
                .as_deref()
                .is_none_or(|tab_id| workspace.tabs.iter().any(|id| id == tab_id))
            {
                workspace.active_tab_id = saved_active.clone();
            }
        }
    }
    errors
}

fn publish_team_move_state(
    svc: &ServiceContext,
    updated_plans: &[String],
    bound_plan_ids: &BTreeSet<String>,
    crons_changed: bool,
) {
    if crons_changed {
        if let Some(wake) = svc.try_ext::<CronWake>() {
            wake.notify_all();
        }
        svc.emit_cron_changed();
    }
    codeterm_service_core::service::publish_mux_state_changed(&svc.events);
    svc.emit_state_changed_after_bus_publish(MuxEmitCause::Team);
    let _ = session_persist::persist_session_after_mutation(svc, SessionPersistUrgency::Prompt);
    for plan_id in updated_plans {
        svc.emit_plan_changed(plan_id);
    }
    for plan_id in bound_plan_ids {
        svc.events.publish_internal(
            "curator-reconcile",
            serde_json::json!({ "plan_id": plan_id }),
        );
    }
}

pub fn move_team(
    svc: &ServiceContext,
    team_id: &str,
    to_workspace_id: &str,
    caller: TeamMutationCaller,
) -> Result<MoveTeamResult, String> {
    let (
        team,
        from_workspace_id,
        from_ws_name,
        from_ws_cwd,
        to_workspace_id,
        to_ws_name,
        to_ws_cwd,
        moved_records,
        original_active_tabs,
    ) = {
        let mut mux = svc.mux.write();
        if let Some(refusal) = mux.item_write_lock(LimitKey::Teams, team_id) {
            return Err(refusal.to_string());
        }
        authorize_team_move(&mux, team_id, &caller)?;
        let team_before = mux
            .get_team(team_id)
            .ok_or_else(|| format!("Team {team_id} not found"))?
            .clone();
        if team_before.lifecycle == TeamLifecycle::Closing {
            return Err(format!("Team {team_id} is closing and cannot be moved"));
        }
        let resolved_to_ws_id = resolve_destination_workspace(&mux, to_workspace_id)?;
        let from_workspace_id = team_before.workspace_id.clone();
        if resolved_to_ws_id == from_workspace_id {
            return Err(format!(
                "Team {team_id} is already in workspace {resolved_to_ws_id}"
            ));
        }
        let to_ws = mux
            .get_workspace(&resolved_to_ws_id)
            .ok_or_else(|| format!("Destination workspace not found: {resolved_to_ws_id}"))?
            .clone();
        if to_ws.protected {
            return Err(format!(
                "Cannot move Team {team_id} into the protected General workspace"
            ));
        }
        mux.ensure_workspace_membership_mutable(&resolved_to_ws_id)?;

        let (from_ws_name, from_ws_cwd) = mux
            .get_workspace(&from_workspace_id)
            .map(|ws| (ws.name.clone(), ws.cwd.clone()))
            .unwrap_or_default();
        if mux.get_workspace(&from_workspace_id).is_some() {
            mux.ensure_workspace_membership_mutable(&from_workspace_id)?;
        }

        let mut members: Vec<(i32, String, Option<String>)> = mux
            .team_member_tab_ids(team_id)
            .into_iter()
            .filter_map(|tab_id| {
                let sort_order = mux.get_tab(&tab_id)?.sort_order;
                let current_ws = mux.find_workspace_for_tab(&tab_id);
                Some((sort_order, tab_id, current_ws))
            })
            .collect();
        members.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut affected_workspaces = BTreeSet::new();
        affected_workspaces.insert(resolved_to_ws_id.clone());
        for (_, tab_id, current_ws) in &members {
            if mux.get_tab(tab_id).is_some_and(|tab| tab.protected) {
                return Err(format!("Protected tab {tab_id} cannot be moved"));
            }
            if let Some(source_ws) = current_ws.as_deref() {
                if source_ws != resolved_to_ws_id {
                    mux.ensure_workspace_membership_mutable(source_ws)?;
                    mux.ensure_tab_membership_mutable(tab_id)?;
                    affected_workspaces.insert(source_ws.to_string());
                }
            }
        }
        let original_active_tabs: Vec<(String, Option<String>)> = affected_workspaces
            .iter()
            .filter_map(|ws_id| {
                Some((
                    ws_id.clone(),
                    mux.get_workspace(ws_id)?.active_tab_id.clone(),
                ))
            })
            .collect();

        let mut moved_records = Vec::new();
        let mut touched_sources = BTreeSet::new();
        for (_, tab_id, current_ws) in members {
            let Some(source_ws) = current_ws else {
                continue;
            };
            if source_ws == resolved_to_ws_id {
                continue;
            }
            mux.move_tab_allowing_empty_source(&tab_id, &source_ws, &resolved_to_ws_id)?;
            moved_records.push((tab_id, source_ws.clone()));
            touched_sources.insert(source_ws);
        }

        for source_ws in touched_sources {
            let fallback = mux.get_workspace(&source_ws).and_then(|workspace| {
                let active = workspace.active_tab_id.as_deref()?;
                mux.require_focusable_tab(active).err()?;
                Some(
                    workspace
                        .tabs
                        .iter()
                        .rev()
                        .find(|id| mux.require_focusable_tab(id).is_ok())
                        .cloned(),
                )
            });
            if let Some(fallback) = fallback {
                if let Some(workspace) = mux.get_workspace_mut(&source_ws) {
                    workspace.active_tab_id = fallback;
                }
            }
        }

        let team = mux.set_team_workspace(team_id, resolved_to_ws_id.clone())?;
        (
            team,
            from_workspace_id,
            from_ws_name,
            from_ws_cwd,
            resolved_to_ws_id,
            to_ws.name,
            to_ws.cwd,
            moved_records,
            original_active_tabs,
        )
    };

    let moved_tabs: Vec<String> = moved_records.iter().map(|(tab_id, _)| tab_id.clone()).collect();
    let target_project = to_ws_cwd.as_deref().map(canonical_project_pair);
    let source_project = from_ws_cwd.as_deref().map(canonical_project_pair);

    let (updated_plans, plan_warnings) = match svc.plan_store.relocate_team_workspace(
        team_id,
        &moved_tabs,
        &from_workspace_id,
        &to_workspace_id,
        &to_ws_name,
        target_project
            .as_ref()
            .map(|(project, canonical)| (project.as_str(), canonical.as_str())),
        |path| {
            from_ws_cwd.as_deref().and_then(|old| {
                target_project
                    .as_ref()
                    .and_then(|(new, _)| rebase_path(path, old, new))
            })
        },
    ) {
        Ok(result) => result,
        Err(error) => {
            let rollback_errors = rollback_mux_move(
                svc,
                team_id,
                &from_workspace_id,
                &to_workspace_id,
                &moved_records,
                &original_active_tabs,
            );
            publish_team_move_state(svc, &[], &BTreeSet::new(), false);
            if rollback_errors.is_empty() {
                return Err(format!(
                    "Failed to relocate Team plans ({error}); rolled back Team {team_id} and {} tab(s) to workspace {from_workspace_id}; plans and crons were not moved",
                    moved_tabs.len()
                ));
            }
            return Err(format!(
                "Failed to relocate Team plans ({error}); rollback incomplete ({}); plans and crons were not moved",
                rollback_errors.join("; ")
            ));
        }
    };

    let mut bound_plan_ids: BTreeSet<String> = updated_plans.iter().cloned().collect();
    if let Some(active_plan) = svc.plan_store.plan_id_for_team(team_id) {
        bound_plan_ids.insert(active_plan);
    }

    let mut plan_projects = std::collections::HashMap::new();
    for plan_id in &bound_plan_ids {
        if let Some(plan) = svc.plan_store.get(plan_id) {
            if !plan.project_path.trim().is_empty() {
                plan_projects.insert(plan_id.clone(), plan.project_path);
            }
        }
    }

    let mut updated_crons = Vec::new();
    if let Some(cron) = svc.try_ext::<CronState>() {
        let to_ws_cwd_ref = to_ws_cwd.as_deref();
        let from_ws_cwd_ref = from_ws_cwd.as_deref();
        let to_ws_id_ref = to_workspace_id.as_str();
        match commit(cron, |store| {
            let mut changes = Vec::new();
            let mut ids = Vec::new();
            for existing in store.list() {
                let curator_plan_id = existing.name.strip_prefix("curator:");
                let belongs = existing.team_id.as_deref() == Some(team_id)
                    || curator_plan_id.is_some_and(|pid| bound_plan_ids.contains(pid));
                if !belongs {
                    continue;
                }
                let plan_project = curator_plan_id
                    .and_then(|pid| plan_projects.get(pid))
                    .map(String::as_str);
                let mut job = existing.clone();
                if relocate_cron_job(
                    &mut job,
                    to_ws_id_ref,
                    from_ws_cwd_ref,
                    to_ws_cwd_ref,
                    plan_project,
                ) {
                    ids.push(job.id.clone());
                    changes.push(CronChange::Patch(job));
                }
            }
            Ok(Prepared {
                changes,
                value: ids,
            })
        }) {
            Ok(committed) => updated_crons = committed.value,
            Err(error) => {
                let mut rollback_errors = rollback_mux_move(
                    svc,
                    team_id,
                    &from_workspace_id,
                    &to_workspace_id,
                    &moved_records,
                    &original_active_tabs,
                );
                let mut reverted_plans = Vec::new();
                if !updated_plans.is_empty() {
                    match svc.plan_store.relocate_team_workspace(
                        team_id,
                        &moved_tabs,
                        &to_workspace_id,
                        &from_workspace_id,
                        &from_ws_name,
                        source_project
                            .as_ref()
                            .map(|(project, canonical)| (project.as_str(), canonical.as_str())),
                        |path| {
                            to_ws_cwd.as_deref().and_then(|old| {
                                source_project
                                    .as_ref()
                                    .and_then(|(new, _)| rebase_path(path, old, new))
                            })
                        },
                    ) {
                        Ok((plans, _)) => reverted_plans = plans,
                        Err(plan_revert_error) => rollback_errors.push(format!(
                            "plan(s) [{}] remain on workspace {to_workspace_id} ({plan_revert_error})",
                            updated_plans.join(", ")
                        )),
                    }
                }
                let emit_plans: Vec<String> = if reverted_plans.is_empty() {
                    updated_plans.clone()
                } else {
                    reverted_plans
                };
                publish_team_move_state(svc, &emit_plans, &bound_plan_ids, false);
                if rollback_errors.is_empty() {
                    return Err(format!(
                        "Failed to relocate Team crons ({error}); rolled back Team {team_id}, {} tab(s), and {} plan(s) to workspace {from_workspace_id}; crons were not moved",
                        moved_tabs.len(),
                        updated_plans.len()
                    ));
                }
                return Err(format!(
                    "Failed to relocate Team crons ({error}); partial rollback ({}); crons were not moved",
                    rollback_errors.join("; ")
                ));
            }
        }
    }

    let mut warnings = plan_warnings;
    if let Some(ports) = svc.try_ext::<codeterm_service_core::ports::sentinel::SentinelPorts>() {
        let remaining_blueprints = ports
            .store
            .records()
            .into_iter()
            .filter(|record| {
                record.team_id.as_deref() == Some(team_id)
                    && record.workspace_id != to_workspace_id
            })
            .count();
        if remaining_blueprints > 0 {
            warnings.push(format!(
                "{remaining_blueprints} Team Blueprint record(s) stay scoped to workspace {from_workspace_id}; re-apply them in {to_workspace_id} if needed"
            ));
        }
    }

    publish_team_move_state(svc, &updated_plans, &bound_plan_ids, !updated_crons.is_empty());

    Ok(MoveTeamResult {
        team,
        from_workspace_id,
        to_workspace_id,
        moved_tabs,
        updated_plans,
        updated_crons,
        warnings,
    })
}

#[cfg(test)]
mod tests;

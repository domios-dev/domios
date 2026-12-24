use std::collections::HashSet;

use crate::multiplexer::state::MultiplexerState;

use super::scheduler::CronState;
use super::store::{commit, finish_run_with_summary, CronCancelReason, CronRunStatus};

#[cfg(test)]
#[path = "recovery/tests.rs"]
mod tests;

pub struct RestoredCronSession {
    workspaces: HashSet<String>,
    live_tabs: HashSet<String>,
    snapshot_tabs: HashSet<String>,
}

impl RestoredCronSession {
    pub fn from_mux(mux: &MultiplexerState) -> Self {
        let workspaces = mux.list_workspaces();
        let workspace_ids = workspaces
            .iter()
            .map(|workspace| workspace.id.clone())
            .collect::<HashSet<_>>();
        let workspace_tabs = workspaces
            .iter()
            .flat_map(|workspace| workspace.tab_ids.iter().cloned())
            .collect::<HashSet<_>>();
        let mut live_tabs = HashSet::new();
        let mut snapshot_tabs = HashSet::new();
        for tab in mux.all_tabs() {
            if !workspace_tabs.contains(&tab.id) {
                continue;
            }
            if tab.restored_from_snapshot && tab.pty_id.is_none() {
                snapshot_tabs.insert(tab.id.clone());
            } else {
                live_tabs.insert(tab.id.clone());
            }
        }
        Self {
            workspaces: workspace_ids,
            live_tabs,
            snapshot_tabs,
        }
    }
}

pub fn reconcile_restored_runs(
    cron: &CronState,
    restored: &RestoredCronSession,
) -> Result<(usize, usize), String> {
    let active_runs = cron.lock().active_runs();
    let mut retained = 0;
    let mut terminalized = 0;

    for (job_id, run) in active_runs {
        let (job_workspace, is_role_job) = {
            let store = cron.lock();
            match store.get(&job_id) {
                Some(job) => (
                    job.workspace_id.clone(),
                    crate::service::role_policy::resolve(job.role.as_deref()).is_some()
                        || job.is_plan_control_loop(),
                ),
                None => (String::new(), false),
            }
        };
        let live_tab = run.tab_id.as_deref().filter(|tab_id| {
            restored.live_tabs.contains(*tab_id)
                || (!is_role_job
                    && run.status == CronRunStatus::AwaitingOwnerPrompt
                    && restored.snapshot_tabs.contains(*tab_id))
        });
        if let Some(tab_id) = live_tab {
            cron.lock().register_tab(tab_id, &job_id, &run.run_id);
            retained += 1;
            continue;
        }

        let snapshot_tab = run
            .tab_id
            .as_deref()
            .filter(|tab_id| restored.snapshot_tabs.contains(*tab_id));
        let reason = match snapshot_tab {
            Some(tab_id) => format!(
                "Run cancelled during startup reconciliation: provider process for owner tab {tab_id} did not survive restart."
            ),
            None => orphan_reason(run.tab_id.as_deref(), &job_workspace, &restored.workspaces),
        };
        finish_run_with_summary(
            cron,
            &job_id,
            &run.run_id,
            CronRunStatus::Cancelled,
            &reason,
            Some(CronCancelReason::RestartReconcile),
        )
        .map_err(|error| error.to_string())?;
        terminalized += 1;
    }

    let past_due_jobs: Vec<String> = {
        let store = cron.lock();
        let now = store.now_ms();
        store
            .list_enabled()
            .into_iter()
            .filter(|job| {
                !store.job_has_active_run(job)
                    && (!job.oneshot || job.is_plan_control_loop())
                    && (job.next_run.is_none_or(|next| next < now)
                        || job.next_occurrence_at.is_none_or(|at| at < now))
            })
            .map(|job| job.id.clone())
            .collect()
    };
    for job_id in past_due_jobs {
        commit(cron, |store| store.prepare_refresh_past_due(&job_id))
            .map_err(|error| error.to_string())?;
    }

    Ok((retained, terminalized))
}

pub(crate) fn restored_spawn_workspace(
    mux: &MultiplexerState,
    configured_workspace: &str,
) -> Option<String> {
    if !configured_workspace.is_empty() && mux.get_workspace(configured_workspace).is_some() {
        return Some(configured_workspace.to_string());
    }
    mux.get_active_workspace()
        .map(|workspace| workspace.id.clone())
        .or_else(|| {
            mux.list_workspaces()
                .first()
                .map(|workspace| workspace.id.clone())
        })
}

fn orphan_reason(
    tab_id: Option<&str>,
    workspace_id: &str,
    restored_workspaces: &HashSet<String>,
) -> String {
    let tab_reason = match tab_id {
        Some(tab_id) => format!("owner tab {tab_id} was not restored"),
        None => "owner tab was not recorded".to_string(),
    };
    if restored_workspaces.contains(workspace_id) || workspace_id.is_empty() {
        format!("Run cancelled during startup reconciliation: {tab_reason}.")
    } else {
        format!(
            "Run cancelled during startup reconciliation: {tab_reason}; workspace {workspace_id} was not restored."
        )
    }
}

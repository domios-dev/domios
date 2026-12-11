use std::path::Path;

use super::{ClosedTaskLaneCleanupRead, PlanStore, TaskLaneUpdate};
use crate::plan::TaskStatus;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaneCleanupAction {
    RemoveWorktree(String),
    DeleteBranch(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaneCleanupDecision {
    Noop,
    Clean(Vec<LaneCleanupAction>),
    Refuse(String),
}

pub struct LaneCleanupInput<'a> {
    pub tab_id: Option<&'a str>,
    pub tab_live: bool,
    pub worktree_path: Option<&'a str>,
    pub worktree_exists: bool,
    pub branch: Option<&'a str>,
    pub branch_exists: bool,
    pub integration_target: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaneCleanupOutcome {
    Noop,
    Cleaned,
    Refused(String),
    Partial(String),
    /// A checkout Domios did not create; released from the task, never touched.
    NotManaged(String),
}

impl LaneCleanupOutcome {
    pub fn status(&self) -> &'static str {
        match self {
            LaneCleanupOutcome::Noop => "noop",
            LaneCleanupOutcome::Cleaned => "cleaned",
            LaneCleanupOutcome::Refused(_) => "refused",
            LaneCleanupOutcome::Partial(_) => "partial",
            LaneCleanupOutcome::NotManaged(_) => "not_managed",
        }
    }

    pub fn reason(&self) -> Option<&str> {
        match self {
            LaneCleanupOutcome::Refused(r)
            | LaneCleanupOutcome::Partial(r)
            | LaneCleanupOutcome::NotManaged(r) => Some(r.as_str()),
            _ => None,
        }
    }
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

// Branch deletion is irreversible -> gated on the merge check; worktree removal never forced.
pub fn decide_lane_cleanup<M>(
    input: &LaneCleanupInput<'_>,
    mut branch_merged: M,
) -> LaneCleanupDecision
where
    M: FnMut(&str, &str) -> bool,
{
    let worktree = non_empty(input.worktree_path);
    let branch = non_empty(input.branch);
    if worktree.is_none() && branch.is_none() {
        return LaneCleanupDecision::Noop;
    }
    if input.tab_live {
        let tab = input.tab_id.unwrap_or("worker");
        return LaneCleanupDecision::Refuse(format!(
            "worker tab {tab} is still live; close it before cleanup"
        ));
    }
    if input.branch_exists {
        if let Some(branch) = branch {
            let Some(target) = non_empty(input.integration_target) else {
                return LaneCleanupDecision::Refuse(format!(
                    "branch {branch} has no known integration target; leaving lane intact"
                ));
            };
            if !branch_merged(branch, target) {
                return LaneCleanupDecision::Refuse(format!(
                    "branch {branch} is not merged into {target}; leaving lane intact"
                ));
            }
        }
    }
    let mut actions = Vec::new();
    if input.worktree_exists {
        if let Some(worktree) = worktree {
            actions.push(LaneCleanupAction::RemoveWorktree(worktree.to_string()));
        }
    }
    if input.branch_exists {
        if let Some(branch) = branch {
            actions.push(LaneCleanupAction::DeleteBranch(branch.to_string()));
        }
    }
    LaneCleanupDecision::Clean(actions)
}

pub fn try_cleanup_task_lane<F>(
    store: &PlanStore,
    plan: &ClosedTaskLaneCleanupRead,
    task_id: &str,
    mut tab_live: F,
    now_ms: u64,
) -> LaneCleanupOutcome
where
    F: FnMut(&str) -> bool,
{
    let Some(task) = plan.task.as_ref().filter(|task| task.id == task_id) else {
        return LaneCleanupOutcome::Noop;
    };
    let already_done = task
        .cleanup_status
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case("done"));
    let tab_id = task
        .lane
        .tab_id
        .as_deref()
        .or(task.assigned_tab_id.as_deref());
    let project_path = plan.canonical_path();
    let worktree_path = non_empty(task.lane.worktree_path.as_deref());
    let branch = non_empty(task.lane.branch.as_deref());
    let has_lane_references = tab_id.is_some()
        || worktree_path.is_some()
        || branch.is_some()
        || task.workspace_id.is_some()
        || task.workspace_name.is_some();
    if !has_lane_references {
        return LaneCleanupOutcome::Noop;
    }

    if tab_id.is_some_and(&mut tab_live) {
        return LaneCleanupOutcome::Refused(format!(
            "worker tab {} is still live; close it before cleanup",
            tab_id.unwrap_or("worker")
        ));
    }
    if task.executor_tabs.iter().any(|tab| tab_live(tab)) {
        return LaneCleanupOutcome::Refused(
            "lane Worker tab is still live; close it before cleanup".into(),
        );
    }

    let _claim = worktree_path.map(codeterm_util::worktree_cleanup::claim_removal);
    let worktree_exists = worktree_path.is_some_and(|path| Path::new(path).exists());
    let branch_is_present = branch.is_some_and(|name| branch_exists(project_path, name));
    if worktree_exists || branch_is_present {
        if let Some(reason) = super::lane_ownership::unmanaged_lane_reason_git(
            task.lane.ownership,
            project_path,
            worktree_path,
            branch,
        ) {
            return release_unmanaged_lane(store, plan, task, &reason, now_ms);
        }
    }
    let mut stale_references = TaskLaneUpdate::default();
    if already_done {
        stale_references.cleanup_status = Some(None);
    }
    if task.lane.tab_id.is_some() || task.assigned_tab_id.is_some() {
        stale_references.tab_id = Some(None);
    }
    if !worktree_exists {
        if worktree_path.is_some() {
            stale_references.worktree_path = Some(None);
        }
        if task.workspace_id.is_some() {
            stale_references.workspace_id = Some(None);
        }
        if task.workspace_name.is_some() {
            stale_references.workspace_name = Some(None);
        }
    }
    if branch.is_some() && !branch_is_present {
        stale_references.branch = Some(None);
    }
    let stale_references_changed = !stale_references.is_empty();
    if let Err(error) = update_task_lane(store, &plan.id, task_id, stale_references, now_ms) {
        return LaneCleanupOutcome::Partial(error);
    }

    let worktree_to_remove = worktree_path.filter(|_| worktree_exists);
    let branch_to_delete = branch.filter(|_| branch_is_present);
    if worktree_to_remove.is_none() && branch_to_delete.is_none() {
        return match update_task_lane(
            store,
            &plan.id,
            task_id,
            TaskLaneUpdate {
                cleanup_status: Some(Some("done".into())),
                ..Default::default()
            },
            now_ms,
        ) {
            Ok(()) => LaneCleanupOutcome::Cleaned,
            Err(error) => LaneCleanupOutcome::Partial(error),
        };
    }

    let merged =
        branch_to_delete.is_none_or(|branch| branch_is_merged(project_path, branch, "HEAD"));
    let cancelled = task.status == TaskStatus::Cancelled;
    let decision = if cancelled && !merged {
        LaneCleanupDecision::Clean(
            worktree_to_remove
                .into_iter()
                .map(|path| LaneCleanupAction::RemoveWorktree(path.to_string()))
                .collect(),
        )
    } else {
        decide_lane_cleanup(
            &LaneCleanupInput {
                tab_id,
                tab_live: false,
                worktree_path: worktree_to_remove,
                worktree_exists: worktree_to_remove.is_some(),
                branch: branch_to_delete,
                branch_exists: branch_to_delete.is_some(),
                integration_target: Some("HEAD"),
            },
            |_, _| merged,
        )
    };

    match decision {
        LaneCleanupDecision::Noop => LaneCleanupOutcome::Noop,
        LaneCleanupDecision::Refuse(reason) if stale_references_changed => {
            LaneCleanupOutcome::Partial(reason)
        }
        LaneCleanupDecision::Refuse(reason) => LaneCleanupOutcome::Refused(reason),
        LaneCleanupDecision::Clean(actions) => {
            for action in &actions {
                if let Err(error) = run_action(project_path, action, cancelled && !merged) {
                    return LaneCleanupOutcome::Partial(error);
                }
                let update = match action {
                    LaneCleanupAction::RemoveWorktree(_) => TaskLaneUpdate {
                        workspace_id: Some(None),
                        workspace_name: Some(None),
                        worktree_path: Some(None),
                        ..Default::default()
                    },
                    LaneCleanupAction::DeleteBranch(_) => TaskLaneUpdate {
                        branch: Some(None),
                        ..Default::default()
                    },
                };
                if let Err(error) = update_task_lane(store, &plan.id, task_id, update, now_ms) {
                    return LaneCleanupOutcome::Partial(error);
                }
            }
            match update_task_lane(
                store,
                &plan.id,
                task_id,
                TaskLaneUpdate {
                    cleanup_status: Some(Some(
                        if cancelled && !merged {
                            "branch_retained"
                        } else {
                            "done"
                        }
                        .into(),
                    )),
                    ..Default::default()
                },
                now_ms,
            ) {
                Ok(()) => LaneCleanupOutcome::Cleaned,
                Err(error) => LaneCleanupOutcome::Partial(error),
            }
        }
    }
}

/// Nothing on disk is touched: the task stops pointing at a checkout Domios
/// does not own and keeps the untouched path as a hint.
fn release_unmanaged_lane(
    store: &PlanStore,
    plan: &ClosedTaskLaneCleanupRead,
    task: &super::ClosedTaskLaneRead,
    reason: &str,
    now_ms: u64,
) -> LaneCleanupOutcome {
    let hint = format!(
        "lane cleanup left worktree={} branch={} untouched: {reason}",
        task.lane.worktree_path.as_deref().unwrap_or("<none>"),
        task.lane.branch.as_deref().unwrap_or("<none>"),
    );
    let update = TaskLaneUpdate {
        tab_id: Some(None),
        workspace_id: Some(None),
        workspace_name: Some(None),
        worktree_path: Some(None),
        branch: Some(None),
        cleanup_status: Some(Some("done".into())),
        cleanup_hints: Some(vec![hint]),
        ..Default::default()
    };
    match update_task_lane(store, &plan.id, &task.id, update, now_ms) {
        Ok(()) => LaneCleanupOutcome::NotManaged(reason.to_string()),
        Err(error) => LaneCleanupOutcome::Partial(error),
    }
}

fn update_task_lane(
    store: &PlanStore,
    plan_id: &str,
    task_id: &str,
    update: TaskLaneUpdate,
    now_ms: u64,
) -> Result<(), String> {
    if update.is_empty() {
        return Ok(());
    }
    store
        .update_task_lane(plan_id, task_id, update, now_ms)
        .map_err(|error| format!("task lane metadata update failed: {error}"))
}

fn branch_is_merged(project_path: &str, branch: &str, target: &str) -> bool {
    git_ok(
        project_path,
        &["merge-base", "--is-ancestor", branch, target],
    )
}

fn branch_exists(project_path: &str, branch: &str) -> bool {
    let reference = format!("refs/heads/{branch}");
    git_ok(
        project_path,
        &["show-ref", "--verify", "--quiet", &reference],
    )
}

fn run_action(
    project_path: &str,
    action: &LaneCleanupAction,
    retain_unmerged: bool,
) -> Result<(), String> {
    match action {
        LaneCleanupAction::RemoveWorktree(path) => {
            if !retain_unmerged {
                let tip =
                    codeterm_util::worktree_cleanup::git(project_path, &["rev-parse", "HEAD"])?;
                let tip = String::from_utf8_lossy(&tip.stdout);
                codeterm_util::worktree_cleanup::git(
                    path,
                    &["merge-base", "--is-ancestor", "HEAD", tip.trim()],
                )?;
            }
            codeterm_util::worktree_cleanup::remove(project_path, path, false)
        }
        LaneCleanupAction::DeleteBranch(branch) => {
            codeterm_util::worktree_cleanup::git(project_path, &["branch", "-d", branch])
                .map(|_| ())
        }
    }
}

fn git_ok(project_path: &str, args: &[&str]) -> bool {
    let mut cmd = codeterm_util::process_util::git_command();
    cmd.arg("-C")
        .arg(project_path)
        .args(args)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests;

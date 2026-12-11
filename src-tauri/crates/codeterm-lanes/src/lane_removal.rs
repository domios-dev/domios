use std::path::Path;
use std::process::Command;

use codeterm_plan::plan::LaneOwnership;
use codeterm_plan::service_plan::lane_ownership::{
    strictest_ownership, unmanaged_lane_reason, unmanaged_lane_reason_listed,
};
use codeterm_plan::service_plan::{PlanStore, TaskLaneUpdate};

/// One live tab as the removal preflight sees it: the shell cwd decides
/// ownership, the title and id are what a refusal has to name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveTabCwd {
    pub id: String,
    pub title: String,
    pub cwd: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaneRemovalRequest {
    pub worktree_path: String,
    pub branch: Option<String>,
    pub force: bool,
    /// Canonical checkout the lane was branched from. Derived from the lane's
    /// own git common dir when the caller does not name one.
    pub canonical_cwd: Option<String>,
    /// The dispatch record for this lane; `None` means unrecorded, which only
    /// the exact provisioned fingerprint may clean.
    pub ownership: Option<LaneOwnership>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaneRemovalOutcome {
    pub canonical_cwd: String,
    pub worktree_path: String,
    pub branch: Option<String>,
    pub worktree_already_removed: bool,
    pub branch_already_removed: bool,
}

#[derive(Debug)]
pub enum CleanupStatusDoneError {
    Refused(String),
    Verification(String),
}

fn refuse_linked_lane_path(path: &Path) -> Result<(), String> {
    codeterm_util::safe_tree::refuse_linked_ancestors(path)
}

pub(crate) fn remove_lane_residue(path: &Path) -> Result<(), String> {
    codeterm_util::safe_tree::remove(path)
}

pub(crate) fn remove_lane_worktree(
    canonical_cwd: &str,
    worktree_path: &str,
    force: bool,
) -> Result<(), String> {
    codeterm_util::worktree_cleanup::remove(canonical_cwd, worktree_path, force)
        .map_err(|error| format!("lane removal failed for '{worktree_path}': {error}"))
}

pub fn recorded_lane_remnant(
    worktree_path: Option<&str>,
    branch: Option<&str>,
    canonical_cwd: &str,
) -> Result<Option<String>, String> {
    let worktree_path = non_empty(worktree_path);
    let branch = non_empty(branch);
    if worktree_path.is_none() && branch.is_none() {
        return Ok(None);
    }
    if let Some(path) = worktree_path {
        match std::fs::symlink_metadata(strip_verbatim(&path)) {
            Ok(_) => return Ok(Some(format!("directory '{path}' still exists"))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("cannot inspect recorded lane '{path}': {error}")),
        }
        if worktree_registered(canonical_cwd, &path)? {
            return Ok(Some(format!(
                "Git worktree registration for '{path}' still exists"
            )));
        }
    }
    if let Some(branch) = branch {
        if branch_exists(canonical_cwd, &branch)? && !branch_is_ancestor(canonical_cwd, &branch)? {
            return Ok(Some(format!(
                "branch '{branch}' still has commits not merged into the target checkout"
            )));
        }
    }
    Ok(None)
}

fn path_components(path: &str) -> Vec<String> {
    comparable_path(path)
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(str::to_string)
        .collect()
}

/// A removed lane leaves only its spelling behind, so the existing ancestors are
/// resolved to match the long, symlink-free path Git recorded for it.
fn comparable_path(path: &str) -> String {
    let separators_normalized = strip_verbatim(path).replace('\\', "/");
    let resolved = codeterm_paths::canonical_cwd_of_possibly_missing(&separators_normalized);
    let resolved = if cfg!(windows) {
        resolved.to_lowercase()
    } else {
        resolved
    };
    resolved.replace('\\', "/")
}

/// A tab holds the lane when its shell cwd is the worktree root or anything
/// under it. Compared component-wise so a sibling lane whose name merely starts
/// with the target's cannot read as inside it.
pub fn find_lane_holder<'a>(
    worktree_path: &str,
    live_tabs: &'a [LiveTabCwd],
) -> Option<&'a LiveTabCwd> {
    let target = path_components(worktree_path);
    if target.is_empty() {
        return None;
    }
    live_tabs.iter().find(|tab| {
        let candidate = path_components(&tab.cwd);
        candidate.len() >= target.len() && candidate[..target.len()] == target[..]
    })
}

pub(crate) fn holder_refusal(worktree_path: &str, holder: &LiveTabCwd) -> String {
    format!(
        "✗ lane removal refused: tab '{title}' ({id}) is live with its shell in '{cwd}', \
inside the lane worktree '{worktree_path}', so that directory is still in use. Nothing was removed.\n\
close that tab first, then run the removal again:\n  domios tab close --tab {id}",
        title = holder.title,
        id = holder.id,
        cwd = holder.cwd,
    )
}

pub fn remove_lane(
    request: &LaneRemovalRequest,
    live_tabs: &[LiveTabCwd],
) -> Result<LaneRemovalOutcome, String> {
    remove_lane_with_policy(request, live_tabs, false, None)
}

pub fn remove_lane_with_worktree_inventory(
    request: &LaneRemovalRequest,
    live_tabs: &[LiveTabCwd],
    worktrees: &str,
) -> Result<LaneRemovalOutcome, String> {
    if request.branch.is_some() || request.force || request.canonical_cwd.is_none() {
        return Err("inventory-backed removal requires non-forced worktree-only cleanup with a canonical checkout".into());
    }
    remove_lane_with_policy(request, live_tabs, false, Some(worktrees))
}

pub fn remove_cancelled_worktree(
    request: &LaneRemovalRequest,
    live_tabs: &[LiveTabCwd],
) -> Result<LaneRemovalOutcome, String> {
    if request.branch.is_some() || request.force {
        return Err("cancelled cleanup must retain the branch and protect dirty worktrees".into());
    }
    remove_lane_with_policy(request, live_tabs, true, None)
}

fn remove_lane_with_policy(
    request: &LaneRemovalRequest,
    live_tabs: &[LiveTabCwd],
    cancelled: bool,
    worktrees: Option<&str>,
) -> Result<LaneRemovalOutcome, String> {
    let worktree = strip_verbatim(request.worktree_path.trim());
    let worktree = worktree.as_str();
    if worktree.is_empty() {
        return Err("lane removal requires a worktree path".into());
    }
    if let Some(holder) = find_lane_holder(worktree, live_tabs) {
        return Err(holder_refusal(worktree, holder));
    }
    let _claim = codeterm_util::worktree_cleanup::claim_removal(worktree);
    refuse_linked_lane_path(Path::new(worktree))?;
    let worktree_exists = match std::fs::symlink_metadata(strip_verbatim(worktree)) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            return Err(format!(
                "cannot inspect lane worktree '{worktree}': {error}"
            ))
        }
    };
    let canonical = match request
        .canonical_cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => codeterm_paths::canonical_cwd(value),
        None if worktree_exists => canonical_checkout_for(worktree)?,
        None => {
            return Err(format!(
                "lane worktree '{worktree}' is already absent; pass --project to check its branch"
            ))
        }
    };
    if super::worker_lane::same_path(&canonical, worktree) {
        return Err(format!(
            "✗ lane removal refused: '{worktree}' is the canonical checkout, not a lane worktree. Nothing was removed."
        ));
    }
    let branch = request
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let registered = match worktrees {
        Some(worktrees) => lists_worktree(worktrees, worktree),
        None => worktree_registered(&canonical, worktree)?,
    };
    let branch_exists = branch
        .map(|branch| branch_exists(&canonical, branch))
        .transpose()?
        .unwrap_or(false);
    // Ownership guards deletion; a lane already gone has nothing left to delete.
    if worktree_exists || registered || branch_exists {
        let unmanaged = if worktrees.is_some() && worktree_exists {
            unmanaged_lane_reason(
                request.ownership,
                &canonical,
                Some(worktree),
                branch,
                |path| {
                    if !registered {
                        return Ok(None);
                    }
                    let output = git_output(path, ["symbolic-ref", "--quiet", "--short", "HEAD"])?;
                    if output.status.success() {
                        Ok(Some(Some(
                            String::from_utf8_lossy(&output.stdout).trim().into(),
                        )))
                    } else if output.status.code() == Some(1) {
                        Ok(Some(None))
                    } else {
                        Err(codeterm_util::process_util::git_diagnostics(&output.stderr))
                    }
                },
            )
        } else {
            unmanaged_lane_reason_listed(
                request.ownership,
                &canonical,
                Some(worktree),
                branch,
                worktrees,
            )
        };
        if let Some(reason) = unmanaged {
            return Err(format!(
                "✗ lane removal refused for '{worktree}': {reason}. Nothing was removed."
            ));
        }
    }
    if let Some(branch) = branch.filter(|_| branch_exists) {
        if !branch_is_ancestor(&canonical, branch)? {
            return Err(format!(
                "lane removal refused: branch '{branch}' has commits not merged into target checkout '{canonical}'; nothing was removed. Merge the needed commits, then rerun: {}",
                lane_remove_command(worktree, Some(branch), &canonical)
            ));
        }
    }
    if worktree_exists {
        if !registered {
            return Err(format!(
                "lane path '{worktree}' still exists but is not registered as a Git worktree; nothing was removed"
            ));
        }
        if !cancelled {
            let tip = git_value(&canonical, ["rev-parse", "HEAD"])?;
            let merged = is_ancestor(worktree, "HEAD", &tip)
                .map_err(|error| format!("{error}; nothing was removed"))?;
            if !merged {
                return Err(format!("lane '{worktree}' has commits not merged into canonical '{canonical}'; worktree retained"));
            }
        }
        if request.force {
            let status = git_output(worktree, ["status", "--porcelain", "--untracked-files=all"])?;
            if !status.status.success() || !status.stdout.is_empty() {
                return Err(format!(
                    "lane removal failed for '{worktree}': dirty or unreadable lane protected"
                ));
            }
        }
        remove_lane_worktree(&canonical, worktree, request.force)?;
    } else if registered {
        remove_stale_worktree_registration(&canonical, worktree).map_err(|error| {
            format!("stale lane registration for '{worktree}' could not be removed: {error}")
        })?;
        if worktrees.is_none() && worktree_registered(&canonical, worktree)? {
            return Err(format!(
                "stale lane registration for '{worktree}' remains after targeted cleanup"
            ));
        }
    }
    if let Some(branch) = branch {
        if branch_exists {
            run_git(&canonical, ["branch", "-d", branch]).map_err(|error| {
                format!(
                    "lane worktree '{worktree}' was removed but branch '{branch}' was not: {error}"
                )
            })?;
        }
    }
    if worktree_exists || registered {
        crate::residue::remove_empty_root(&canonical);
    }
    let branch_already_removed = branch.is_some() && !branch_exists;
    Ok(LaneRemovalOutcome {
        canonical_cwd: canonical,
        worktree_path: worktree.to_string(),
        branch: branch.map(str::to_string),
        worktree_already_removed: !worktree_exists,
        branch_already_removed,
    })
}

/// The checkout a linked worktree belongs to: its git common dir is that
/// checkout's `.git`, so the parent is the canonical working tree.
fn canonical_checkout_for(worktree_path: &str) -> Result<String, String> {
    let (_, common) = codeterm_util::git_checkout::paths(Path::new(&strip_verbatim(worktree_path)))
        .map_err(|error| error.to_string())?;
    common
        .parent()
        .map(|path| codeterm_paths::canonical_cwd(&path.to_string_lossy()))
        .ok_or_else(|| {
            format!("cannot resolve the canonical checkout owning lane '{worktree_path}'")
        })
}

fn git_command<'a>(cwd: &str, args: impl IntoIterator<Item = &'a str>) -> Command {
    let mut command = codeterm_util::process_util::git_command();
    command.current_dir(strip_verbatim(cwd)).args(args);
    command
}

fn git_output<'a>(
    cwd: &str,
    args: impl IntoIterator<Item = &'a str>,
) -> Result<std::process::Output, String> {
    git_command(cwd, args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .map_err(|error| format!("git could not be run in '{cwd}': {error}"))
}

fn run_git<'a>(cwd: &str, args: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    let output = git_command(cwd, args)
        .output()
        .map_err(|error| format!("git could not be run in '{cwd}': {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    Err(codeterm_util::process_util::git_diagnostics(&output.stderr))
}

fn git_value<'a>(cwd: &str, args: impl IntoIterator<Item = &'a str>) -> Result<String, String> {
    let output = git_output(cwd, args)?;
    if !output.status.success() {
        return Err(format!(
            "cannot inspect lane '{cwd}': {}",
            codeterm_util::process_util::git_diagnostics(&output.stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn worktree_registered(canonical_cwd: &str, worktree_path: &str) -> Result<bool, String> {
    let output = git_output(canonical_cwd, ["worktree", "list", "--porcelain"])?;
    if !output.status.success() {
        return Err(format!(
            "cannot inspect Git worktree registrations in '{}': {}",
            canonical_cwd,
            codeterm_util::process_util::git_diagnostics(&output.stderr)
        ));
    }
    Ok(lists_worktree(
        &String::from_utf8_lossy(&output.stdout),
        worktree_path,
    ))
}

fn lists_worktree(worktrees: &str, worktree_path: &str) -> bool {
    let expected = comparable_path(worktree_path);
    worktrees
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .any(|path| comparable_path(path) == expected)
}

fn remove_stale_worktree_registration(
    canonical_cwd: &str,
    worktree_path: &str,
) -> Result<(), String> {
    let (_, common) = codeterm_util::git_checkout::paths(Path::new(&strip_verbatim(canonical_cwd)))
        .map_err(|error| error.to_string())?;
    let worktrees = common.join("worktrees");
    let expected = format!(
        "{}/.git",
        comparable_path(worktree_path).trim_end_matches('/')
    );
    let entries = std::fs::read_dir(&worktrees).map_err(|error| {
        format!(
            "cannot read Git worktree metadata '{}': {error}",
            worktrees.display()
        )
    })?;
    let mut matched = None;
    for entry in entries {
        let entry =
            entry.map_err(|error| format!("cannot inspect Git worktree metadata: {error}"))?;
        if !entry
            .file_type()
            .map_err(|error| format!("cannot inspect Git worktree metadata: {error}"))?
            .is_dir()
        {
            continue;
        }
        let registration = entry.path();
        let gitdir_file = registration.join("gitdir");
        let gitdir = match std::fs::read_to_string(&gitdir_file) {
            Ok(gitdir) => gitdir,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("cannot read '{}': {error}", gitdir_file.display())),
        };
        if comparable_path(gitdir.trim()) != expected {
            continue;
        }
        if matched.is_some() {
            return Err(format!("multiple registrations match '{worktree_path}'"));
        }
        if registration.join("locked").exists() {
            return Err(format!(
                "the stale registration '{}' is locked",
                registration.display()
            ));
        }
        matched = Some(registration);
    }
    let registration = matched.ok_or_else(|| {
        format!("Git registration for '{worktree_path}' has no matching metadata directory")
    })?;
    std::fs::remove_dir_all(&registration)
        .map_err(|error| format!("cannot remove '{}': {error}", registration.display()))
}

fn branch_exists(canonical_cwd: &str, branch: &str) -> Result<bool, String> {
    let reference = format!("refs/heads/{branch}");
    let output = git_output(
        canonical_cwd,
        ["show-ref", "--verify", "--quiet", &reference],
    )?;
    if output.status.success() {
        Ok(true)
    } else if output.status.code() == Some(1) {
        Ok(false)
    } else {
        Err(format!(
            "cannot inspect branch '{branch}' in '{canonical_cwd}': {}",
            codeterm_util::process_util::git_diagnostics(&output.stderr)
        ))
    }
}

fn branch_is_ancestor(canonical_cwd: &str, branch: &str) -> Result<bool, String> {
    is_ancestor(canonical_cwd, branch, "HEAD")
}

fn is_ancestor(cwd: &str, revision: &str, target: &str) -> Result<bool, String> {
    let output = git_output(cwd, ["merge-base", "--is-ancestor", revision, target])?;
    ancestry_answer(output.status.code()).ok_or_else(|| {
        format!(
            "cannot verify whether '{revision}' in '{cwd}' is merged into '{target}': {}",
            codeterm_util::process_util::git_diagnostics(&output.stderr)
        )
    })
}

/// `merge-base --is-ancestor` says "no" with exit 1 alone; other failures answer nothing.
fn ancestry_answer(exit_code: Option<i32>) -> Option<bool> {
    match exit_code {
        Some(0) => Some(true),
        Some(1) => Some(false),
        _ => None,
    }
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn strip_verbatim(path: &str) -> String {
    codeterm_paths::strip_verbatim_prefix(path)
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub fn lane_remove_command(
    worktree_path: &str,
    branch: Option<&str>,
    canonical_cwd: &str,
) -> String {
    let mut command = format!(
        "domios plan lane-remove {}",
        shell_quote(&strip_verbatim(worktree_path))
    );
    if let Some(branch) = branch {
        command.push_str(&format!(" --branch {}", shell_quote(branch)));
    }
    command.push_str(&format!(
        " --project {}",
        shell_quote(&strip_verbatim(canonical_cwd))
    ));
    command
}

pub fn lane_release_command(
    worktree_path: Option<&str>,
    branch: Option<&str>,
    canonical_cwd: &str,
) -> Option<String> {
    if let Some(worktree_path) = worktree_path {
        Some(lane_remove_command(worktree_path, branch, canonical_cwd))
    } else {
        branch.map(|branch| {
            format!(
                "git -C {} branch -d {}",
                shell_quote(&strip_verbatim(canonical_cwd)),
                shell_quote(branch)
            )
        })
    }
}

pub fn clear_removed_task_lane_references(
    store: &PlanStore,
    outcome: &LaneRemovalOutcome,
) -> Result<(), String> {
    let target = comparable_path(&outcome.worktree_path);
    for task in store
        .recorded_task_lanes_projection()
        .map_err(|error| error.to_string())?
    {
        if !task
            .worktree_path
            .as_deref()
            .is_some_and(|path| comparable_path(path) == target)
        {
            continue;
        }
        let branch_removed = task
            .branch
            .as_deref()
            .map(|task_branch| branch_exists(&outcome.canonical_cwd, task_branch))
            .transpose()?
            .is_none_or(|exists| !exists);
        let update = TaskLaneUpdate {
            tab_id: Some(None),
            workspace_id: Some(None),
            workspace_name: Some(None),
            worktree_path: Some(None),
            branch: branch_removed.then_some(None),
            cleanup_status: branch_removed.then(|| Some("done".into())),
            ..Default::default()
        };
        store
            .update_task_lane(&task.plan_id, &task.task_id, update, unix_time_millis())
            .map_err(|error| {
                format!(
                "lane was removed but task '{}' in plan '{}' still has lane references: {error}",
                task.task_id, task.plan_id
            )
            })?;
    }
    Ok(())
}

pub fn project_for_recorded_lane(
    store: &PlanStore,
    worktree_path: &str,
) -> Result<Option<String>, String> {
    let target = comparable_path(worktree_path);
    Ok(store
        .recorded_task_lanes_projection()
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|task| {
            task.worktree_path
                .as_deref()
                .is_some_and(|path| comparable_path(path) == target)
        })
        .map(|task| task.canonical_path))
}

/// Every record naming this worktree, task lanes and attempt history alike,
/// folded to the strictest claim; a path no record names stays unrecorded.
pub fn recorded_lane_ownership(
    store: &PlanStore,
    worktree_path: &str,
) -> Result<Option<LaneOwnership>, String> {
    let target = comparable_path(worktree_path);
    let tasks = store
        .recorded_task_lanes_projection()
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|task| {
            task.worktree_path
                .as_deref()
                .is_some_and(|path| comparable_path(path) == target)
        })
        .map(|task| task.ownership);
    let attempts = store
        .attempt_lane_paths()
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|row| comparable_path(&row.worktree_path) == target)
        .map(|row| row.lane_ownership);
    Ok(tasks.chain(attempts).reduce(strictest_ownership).flatten())
}

/// Fills the request's ownership from the plan records before removal.
pub fn with_recorded_ownership(
    store: &PlanStore,
    request: &LaneRemovalRequest,
) -> Result<LaneRemovalRequest, String> {
    let mut request = request.clone();
    let recorded = recorded_lane_ownership(store, &request.worktree_path)?;
    request.ownership = match request.ownership {
        Some(claimed) => strictest_ownership(Some(claimed), recorded),
        None => recorded,
    };
    Ok(request)
}

pub fn remove_lane_and_clear_task_references(
    store: &PlanStore,
    repo_watch: &codeterm_repowatch::RepoWatchRegistryHandle,
    request: &LaneRemovalRequest,
    live_tabs: &[LiveTabCwd],
) -> Result<LaneRemovalOutcome, String> {
    let mut request = with_recorded_ownership(store, request)?;
    if request.canonical_cwd.as_deref().is_none_or(str::is_empty) {
        request.canonical_cwd = project_for_recorded_lane(store, &request.worktree_path)?;
    }
    let outcome = remove_lane(&request, live_tabs)?;
    finalize_lane_removal(store, repo_watch, &outcome)?;
    Ok(outcome)
}

pub fn finalize_lane_removal(
    store: &PlanStore,
    repo_watch: &codeterm_repowatch::RepoWatchRegistryHandle,
    outcome: &LaneRemovalOutcome,
) -> Result<(), String> {
    let target = comparable_path(&outcome.worktree_path);
    let attempt_ids: Vec<String> = store
        .attempt_lane_paths()
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|row| comparable_path(&row.worktree_path) == target)
        .map(|row| row.attempt_id)
        .collect();
    repo_watch.release_lane_watch(&outcome.worktree_path);
    for attempt_id in attempt_ids {
        crate::checkpoint_io::delete_attempt_checkpoint_refs(Path::new(&outcome.canonical_cwd), &attempt_id)
            .map_err(|error| format!("lane worktree '{}' was removed but attempt '{attempt_id}' checkpoint refs remain: {error}", outcome.worktree_path))?;
    }
    clear_removed_task_lane_references(store, outcome)
}

pub fn clear_vanished_lane_on_cleanup_done(
    store: &PlanStore,
    plan_id: &str,
    task_id: &str,
    update: Option<TaskLaneUpdate>,
) -> Result<Option<TaskLaneUpdate>, CleanupStatusDoneError> {
    let Some(mut update) = update else {
        return Ok(None);
    };
    let is_done = update
        .cleanup_status
        .as_ref()
        .and_then(Option::as_deref)
        .is_some_and(|status| status.eq_ignore_ascii_case("done"));
    if !is_done {
        return Ok(Some(update));
    }
    let Some(task) = store
        .task_lane_reference_projection(plan_id, task_id)
        .map_err(|error| CleanupStatusDoneError::Verification(error.to_string()))?
    else {
        return Ok(Some(update));
    };
    let worktree_path = task.worktree_path.as_deref();
    let branch = task.branch.as_deref();
    if worktree_path.is_none() && branch.is_none() {
        return Ok(Some(update));
    }
    let canonical_cwd = task.canonical_path.as_str();
    let remnant = recorded_lane_remnant(worktree_path, branch, canonical_cwd)
        .map_err(CleanupStatusDoneError::Verification)?;
    if let Some(remnant) = remnant {
        let release = lane_release_command(worktree_path, branch, canonical_cwd)
            .unwrap_or_else(|| "domios plan lane-remove <worktree>".into());
        return Err(CleanupStatusDoneError::Refused(format!(
            "cleanup is not complete: {remnant}. Release the recorded lane with: {release}"
        )));
    }
    update.tab_id = Some(None);
    update.workspace_id = Some(None);
    update.workspace_name = Some(None);
    update.worktree_path = Some(None);
    update.branch = Some(None);
    Ok(Some(update))
}

pub fn unix_time_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests;

//! The explicit Orchestrator opt-in that places one mutating Worker in the
//! canonical checkout. Exclusivity reuses the checkout occupancy preflight.

use serde_json::{json, Value};

use codeterm_service_core::plan::{ExecutionIntent, WorkerPlacement};
use codeterm_service_core::service::plan::shared_checkout;
use codeterm_service_core::service::plan::LaneIntegrationRead;
use codeterm_service_core::service::{verify_worker_lane, LaneProtection};
use codeterm_types::launch_failure::{LaunchLedger, LaunchOperation};

use super::super::JsonRpcError;
use super::lane_resolution::{checkout_required, invalid_dispatch};
use codeterm_service_core::service::plan::TaskDispatchPreflightRead;

pub(crate) const PLACEMENT_CANONICAL_WRITER: &str = "canonical_writer";
const PLACEMENT_ISOLATED_LANE: &str = "isolated_lane";
pub(crate) const REFUSAL_LANE_INTEGRATION_WHILE_CANONICAL_WRITER: &str =
    "lane.integration_while_canonical_writer_holds_checkout";
pub(crate) const CANONICAL_WRITER_HOLDS_CHECKOUT_CODE: i32 = -32015;

pub(crate) const CANONICAL_WRITER_BRIEF: &str = "## Placement: canonical writer
The Orchestrator dispatched you with an explicit canonical-writer opt-in. For this attempt you are the only writer in the canonical integration checkout; there is no isolated lane.
- Edit and commit directly on the checked-out integration branch. Never switch branches, merge, rebase, reset, or push.
- Execute only the exact commands listed under `## Authorized gates`, through the repository wrapper. Broad, release and integration gates stay with the Orchestrator; list anything else under GATES REQUESTED.
- Commit everything before reporting `in_review`: a dirty tree refuses the report and is a bounce. Pass your final commit as `--sha` and list every commit id you made under CHANGES.
- The Orchestrator accepts or bounces your work. Lane integration into canonical waits until that verdict.

";

pub(super) fn dispatch_worker_placement(
    p: Option<&Value>,
    intent: &ExecutionIntent,
    task: &TaskDispatchPreflightRead,
) -> Result<WorkerPlacement, JsonRpcError> {
    let default_placement = if *intent == ExecutionIntent::ReadOnly {
        WorkerPlacement::ReadOnly
    } else if !task.execution_intent.requires_repository() {
        WorkerPlacement::NonRepository
    } else {
        WorkerPlacement::IsolatedLane
    };
    let placement = p.and_then(|params| params.get("placement"));
    if *intent == ExecutionIntent::ReadOnly {
        return match placement {
            None | Some(Value::Null) => Ok(WorkerPlacement::ReadOnly),
            Some(value) if value.as_str() == Some(PLACEMENT_CANONICAL_WRITER) => {
                Err(invalid_dispatch(format!(
                    "placement {PLACEMENT_CANONICAL_WRITER} requires execution_intent mutating; omit --placement"
                )))
            }
            Some(value) => Err(invalid_dispatch(match value.as_str() {
                Some(raw) => format!(
                    "placement '{raw}' requires execution_intent mutating; omit --placement"
                ),
                None => "placement requires execution_intent mutating; omit --placement".into(),
            })),
        };
    }
    if *intent == ExecutionIntent::Mutating && !task.execution_intent.requires_repository() {
        return match placement {
            None | Some(Value::Null) => Ok(WorkerPlacement::NonRepository),
            Some(value) if value.as_str() == Some("shared") => Ok(WorkerPlacement::NonRepository),
            Some(value) if value.as_str() == Some(PLACEMENT_CANONICAL_WRITER) => {
                Err(invalid_dispatch(format!(
                    "placement {PLACEMENT_CANONICAL_WRITER} requires a repository task; task '{}' is non_repository; omit --placement",
                    task.id
                )))
            }
            Some(value) if matches!(value.as_str(), Some("lane" | PLACEMENT_ISOLATED_LANE)) => {
                Err(invalid_dispatch(format!(
                    "placement '{}' requires a repository task; task '{}' is non_repository; omit --placement",
                    value.as_str().unwrap_or_default(),
                    task.id
                )))
            }
            Some(value) => Err(invalid_dispatch(match value.as_str() {
                Some(raw) => format!(
                    "invalid placement '{raw}' for non-repository task '{}'; omit --placement (non-repository tasks require no checkout)",
                    task.id
                ),
                None => format!(
                    "invalid placement for non-repository task '{}'; omit --placement (non-repository tasks require no checkout)",
                    task.id
                ),
            })),
        };
    }
    match placement {
        None | Some(Value::Null) => return Ok(default_placement),
        Some(value) if value.as_str() == Some(PLACEMENT_ISOLATED_LANE) => {
            return Ok(default_placement)
        }
        Some(value) if value.as_str() == Some(PLACEMENT_CANONICAL_WRITER) => {}
        Some(_) => {
            return Err(invalid_dispatch(format!(
                "placement must be {PLACEMENT_ISOLATED_LANE} or {PLACEMENT_CANONICAL_WRITER}"
            )))
        }
    }
    if *intent != ExecutionIntent::Mutating {
        return Err(invalid_dispatch(format!(
            "placement {PLACEMENT_CANONICAL_WRITER} requires execution_intent mutating"
        )));
    }
    if !task.execution_intent.requires_repository() {
        return Err(invalid_dispatch(format!(
            "placement {PLACEMENT_CANONICAL_WRITER} requires a repository task; task '{}' is \
             non_repository",
            task.id
        )));
    }
    if let Some(lane) = task
        .lane
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        return Err(invalid_dispatch(format!(
            "task '{}' records the isolated lane '{lane}'; a canonical writer never abandons \
             recorded lane work. No Worker was spawned.",
            task.id
        )));
    }
    Ok(WorkerPlacement::CanonicalWriter)
}

fn canonical_project(task: &TaskDispatchPreflightRead) -> &str {
    if task.canonical_project_path.trim().is_empty() {
        &task.project_path
    } else {
        &task.canonical_project_path
    }
}

/// Whether mutating repository work lands in a project folder without git
/// history (no repository, or no commit); every other dispatch answers false.
pub(super) fn dispatch_without_git(
    intent: &ExecutionIntent,
    task: &TaskDispatchPreflightRead,
) -> Result<bool, JsonRpcError> {
    if *intent != ExecutionIntent::Mutating || !task.execution_intent.requires_repository() {
        return Ok(false);
    }
    shared_checkout::project_history(canonical_project(task))
        .map(|history| history == shared_checkout::ProjectHistory::NoGit)
        .map_err(checkout_required)
}

pub(super) fn resolve_placement(
    p: Option<&Value>,
    intent: &ExecutionIntent,
    task: &TaskDispatchPreflightRead,
    plans: &[shared_checkout::CheckoutPeerRead],
    without_git: bool,
) -> Result<(WorkerPlacement, String), JsonRpcError> {
    let requested = p
        .and_then(|params| params.get("placement"))
        .and_then(Value::as_str);
    if *intent == ExecutionIntent::Mutating
        && task.execution_intent.requires_repository()
        && p.and_then(|params| params.get("placement"))
            .is_some_and(|value| !value.is_null() && !value.is_string())
    {
        return Err(invalid_dispatch(
            "placement must be shared, lane or canonical_writer",
        ));
    }
    if *intent == ExecutionIntent::Mutating && task.execution_intent.requires_repository() {
        if let Some(cwd) = p
            .and_then(|params| params.get("cwd"))
            .and_then(Value::as_str)
            .filter(|cwd| !cwd.trim().is_empty())
        {
            if without_git {
                if !codeterm_service_core::service::same_path(cwd, canonical_project(task)) {
                    return Err(invalid_dispatch(format!(
                        "explicit checkout '{cwd}' is not the project folder; {}. No Worker was spawned.",
                        shared_checkout::NO_GIT_HISTORY
                    )));
                }
                return shared_placement_without_git(task, plans, requested);
            }
            let checkout = verify_worker_lane(cwd, cwd, None, None, LaneProtection::Enforced)
                .map_err(checkout_required)?;
            let canonical = if task.canonical_project_path.trim().is_empty() {
                &task.project_path
            } else {
                &task.canonical_project_path
            };
            if !codeterm_service_core::service::same_path(&checkout.worktree_path, canonical) {
                return match requested {
                    None | Some("lane" | PLACEMENT_ISOLATED_LANE) => Ok((
                        WorkerPlacement::IsolatedLane,
                        "explicit checkout outside the shared integration checkout".into(),
                    )),
                    Some("shared") => Err(invalid_dispatch(
                        "shared placement requires the integration checkout; use lane placement for an explicit foreign checkout",
                    )),
                    Some(PLACEMENT_CANONICAL_WRITER) => Err(invalid_dispatch(
                        "canonical writer placement conflicts with the explicit checkout; no Worker was spawned",
                    )),
                    Some(value) => Err(invalid_dispatch(format!("unknown placement '{value}'"))),
                };
            }
        }
    }
    if without_git {
        return shared_placement_without_git(task, plans, requested);
    }
    if *intent == ExecutionIntent::Mutating
        && task.execution_intent.requires_repository()
        && requested != Some(PLACEMENT_CANONICAL_WRITER)
    {
        return choose_shared_or_lane(task, plans, requested).map_err(invalid_dispatch);
    }
    dispatch_worker_placement(p, intent, task).map(|placement| {
        (
            placement,
            match placement {
                WorkerPlacement::ReadOnly => "read-only attempt requires no checkout",
                WorkerPlacement::NonRepository if requested == Some("shared") => {
                    "non-repository task requires no checkout; shared placement resolved as non_repository"
                }
                WorkerPlacement::NonRepository => "non-repository task requires no checkout",
                _ => "explicit canonical writer",
            }
            .into(),
        )
    })
}

fn dispatch_command_with_placement(
    p: Option<&Value>,
    plan_id: &str,
    task_id: &str,
    replacement_placement: Option<&str>,
    drop_cwd: bool,
) -> String {
    let mut sanitized = match p.cloned() {
        Some(Value::Object(map)) => Value::Object(map),
        _ => json!({}),
    };
    if let Some(fields) = sanitized.as_object_mut() {
        fields.insert("plan_id".into(), json!(plan_id));
        fields.insert("task_id".into(), json!(task_id));
        match replacement_placement {
            Some(value) => {
                fields.insert("placement".into(), json!(value));
            }
            None => {
                fields.remove("placement");
            }
        }
        if drop_cwd {
            fields.remove("cwd");
        }
    }
    LaunchLedger::new(LaunchOperation::dispatch_from_params(Some(&sanitized)))
        .failure("", None)
        .recovery
}

pub(super) fn placement_refusal_recovery(
    p: Option<&Value>,
    plan_id: &str,
    task_id: &str,
    intent: &ExecutionIntent,
    task: &TaskDispatchPreflightRead,
    without_git: bool,
) -> Option<String> {
    let raw_placement = p.and_then(|params| params.get("placement"));
    let requested = raw_placement.and_then(Value::as_str);
    if *intent == ExecutionIntent::ReadOnly || !task.execution_intent.requires_repository() {
        return Some(dispatch_command_with_placement(
            p, plan_id, task_id, None, false,
        ));
    }
    if without_git {
        if let Some(cwd) = p
            .and_then(|params| params.get("cwd"))
            .and_then(Value::as_str)
            .filter(|cwd| !cwd.trim().is_empty())
        {
            if !codeterm_service_core::service::same_path(cwd, canonical_project(task)) {
                return Some(dispatch_command_with_placement(
                    p, plan_id, task_id, None, true,
                ));
            }
        }
        if matches!(
            requested,
            Some("lane" | PLACEMENT_ISOLATED_LANE | PLACEMENT_CANONICAL_WRITER)
        ) || raw_placement
            .is_some_and(|value| !value.is_null() && value.as_str() != Some("shared"))
        {
            return Some(dispatch_command_with_placement(
                p, plan_id, task_id, None, false,
            ));
        }
        if task.build_breaking {
            return Some(format!("domios plan task show {plan_id} {task_id}"));
        }
        return Some(format!(
            "domios plan task files {plan_id} {task_id} --edit-file <path>"
        ));
    }
    if requested == Some("shared") || raw_placement.is_none_or(Value::is_null) {
        return Some(dispatch_command_with_placement(
            p,
            plan_id,
            task_id,
            Some("lane"),
            false,
        ));
    }
    Some(dispatch_command_with_placement(
        p, plan_id, task_id, None, false,
    ))
}

fn choose_shared_or_lane(
    task: &TaskDispatchPreflightRead,
    plans: &[shared_checkout::CheckoutPeerRead],
    requested: Option<&str>,
) -> Result<(WorkerPlacement, String), String> {
    shared_checkout::choose_placement_facts(
        plans,
        &task.plan_id,
        &task.id,
        canonical_project(task),
        &task.files,
        task.lane.worktree_path.is_some() || task.lane.branch.is_some(),
        task.build_breaking,
        requested,
    )
}

fn shared_placement_without_git(
    task: &TaskDispatchPreflightRead,
    plans: &[shared_checkout::CheckoutPeerRead],
    requested: Option<&str>,
) -> Result<(WorkerPlacement, String), JsonRpcError> {
    shared_checkout::placement_without_git(requested, || {
        choose_shared_or_lane(task, plans, requested)
    })
    .map_err(invalid_dispatch)
}

/// A canonical writer commits on the integration branch, so a detached HEAD is refused.
pub(super) fn verify_canonical_writer_checkout(canonical_cwd: &str) -> Result<(), JsonRpcError> {
    verify_worker_lane(
        canonical_cwd,
        canonical_cwd,
        None,
        None,
        LaneProtection::Enforced,
    )
    .map(|_| ())
    .map_err(checkout_required)
}

pub(crate) const SHARED_WITHOUT_GIT_BRIEF: &str = "## Placement: shared project folder without git
This project folder has no git history. Domios never runs git init or commits here, and neither do you.
- Edit only your task's declared edit paths, in place. Request more with `domios plan task extend-files --edit-file PATH` before editing them.
- Report `in_review` without `--sha`. Domios compares content hashes of your declared files with their dispatch-time hashes; at least one must change, and the changed files with their hashes are your evidence.
- Never touch another Worker's files.

";

pub(super) fn compose_dispatch_brief(
    brief: String,
    placement: WorkerPlacement,
    without_git: bool,
) -> String {
    if without_git && placement == WorkerPlacement::Shared {
        return format!("{brief}{SHARED_WITHOUT_GIT_BRIEF}");
    }
    match placement {
        WorkerPlacement::IsolatedLane => format!("{brief}## Placement: isolated lane\nWork in the assigned lane. `domios plan task extend-files` is for shared Workers only; lane Workers do not use it. If the Orchestrator asks you to continue in canonical after integrating the lane, report your literal canonical task commit SHA; its diff must touch only declared task paths.\n\n"),
        WorkerPlacement::ReadOnly | WorkerPlacement::NonRepository => brief,
        WorkerPlacement::CanonicalWriter => format!("{brief}{CANONICAL_WRITER_BRIEF}"),
        WorkerPlacement::Shared => format!("{brief}## Placement: shared checkout\nUse only your task's declared edit paths. Request additional paths with `domios plan task extend-files --edit-file PATH`. Commit only owned paths with `git commit -- <paths>` in one task commit; report that literal SHA. Never change branches, merge, reset or sweep another Worker's changes. Keep the checkout compiling; report compiler failures in foreign paths to the Orchestrator.\n\n"),
    }
}

/// Accepting a lane task authorizes merging it into canonical, which the live
/// canonical writer holds exclusively until its own verdict.
pub(crate) fn refuse_lane_integration_while_canonical_held(
    input: Option<&LaneIntegrationRead>,
) -> Result<(), JsonRpcError> {
    let Some(input) = input else {
        return Ok(());
    };
    if !shared_checkout::placement_reserves_checkout_writer(input.holder.placement) {
        return Ok(());
    }
    let task_id = &input.task_id;
    let holder_task_id = &input.holder.task_id;
    let holder_attempt_id = &input.holder.attempt_id;
    let canonical = input.canonical_path.trim();
    if canonical.is_empty() {
        return Ok(());
    }
    let ancestry_target = if let Some(worktree_primary) =
        shared_checkout::resolved_git_primary_checkout_path(&input.worktree_path)
    {
        if shared_checkout::resolved_checkout_target(&worktree_primary)
            != shared_checkout::resolved_checkout_target(canonical)
        {
            return Ok(());
        }
        worktree_primary
    } else {
        canonical.to_string()
    };
    if codeterm_service_core::service::worker_lane::git_value(
        &input.worktree_path,
        ["rev-parse", "--verify", "HEAD^{commit}"],
    )
    .ok()
    .is_some_and(|tip| {
        codeterm_service_core::service::worker_lane::is_ancestor(&ancestry_target, &tip, "HEAD")
    }) {
        return Ok(());
    }
    let reason = format!(
        "lane integration refused: live attempt '{holder_attempt_id}' of task \
         '{holder_task_id}' holds the canonical checkout for source work, so lane task \
         '{task_id}' cannot be accepted into it yet."
    );
    let safe_alternative = format!(
        "record the canonical writer's verdict first (domios plan review accept|bounce {} \
         {holder_task_id} --note \"<evidence>\"), then accept this lane.",
        input.plan_id
    );
    Err(JsonRpcError {
        code: CANONICAL_WRITER_HOLDS_CHECKOUT_CODE,
        message: format!("{reason} Safe alternative: {safe_alternative}"),
        data: Some(json!({
            "type": "canonical_writer_holds_checkout",
            "stage": "lane_integration",
            "violation_id": REFUSAL_LANE_INTEGRATION_WHILE_CANONICAL_WRITER,
            "reason": reason,
            "holder_task_id": holder_task_id,
            "holder_attempt_id": holder_attempt_id,
            "safe_alternative": safe_alternative,
        })),
    })
}

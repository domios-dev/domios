use crate::plan::{ReviewOverride, ReviewVerdict, Task};
use crate::service_plan::PlanError;

/// Plan-level owner approval facts used to decide whether an acceptance-oracle
/// change during a correction round was authorized by an owner-approved plan
/// amendment rather than unapproved scope drift.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReviewAmendmentContext {
    /// Latest timestamp of an owner-approved plan revision (`planning_log`
    /// transition to `Approved` by `PlanningAuthor::User`), an owner-authored
    /// `decision` milestone on this task or `decision` stride on the plan, or
    /// an owner-answered `DecisionGate` applying to this task.
    pub latest_owner_approval_at: Option<u64>,
    /// Timestamp of the prior `worker_report` milestone that locked the
    /// current `review_oracle` (between the previous bounce, if any, and the
    /// latest bounce).
    pub prior_report_at: Option<u64>,
}

/// A stable signature over the fields that define "what must be true to accept"
/// for a task. Locked into `Task.review_oracle` the first time it enters review.
pub fn oracle_signature(task: &Task) -> String {
    let mut criteria = task.acceptance_criteria.clone();
    criteria.sort();
    format!(
        "ac:{}|tp:{}",
        criteria.join(";"),
        task.test_plan.as_deref().unwrap_or("").trim()
    )
}

/// An "executable exact QA plan": both a non-empty test plan and at least one
/// acceptance criterion, so an evaluator has a concrete oracle to run.
pub fn has_exact_qa_evidence(task: &Task) -> bool {
    task.test_plan
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        && !task.acceptance_criteria.is_empty()
}

/// Independently recorded review evidence: at least one prior verdict already
/// attached to this task by a distinct reviewer pass.
pub fn has_independent_review_evidence(task: &Task) -> bool {
    !task.review_evidence.is_empty()
}

fn override_is_complete(o: &ReviewOverride) -> bool {
    !o.owner.trim().is_empty() && !o.reason.trim().is_empty() && !o.reproduction.trim().is_empty()
}

/// Returns `(previous_bounce_at, latest_bounce_at)` from `task.review_evidence`.
pub(in crate::service_plan) fn bounce_timestamps(task: &Task) -> (Option<u64>, Option<u64>) {
    let mut previous = None;
    let mut latest = None;
    for evidence in &task.review_evidence {
        if evidence.verdict == ReviewVerdict::Bounce {
            previous = latest;
            latest = Some(evidence.at);
        }
    }
    (previous, latest)
}

/// A BOUNCE recorded with `distinct_oracle` is the reviewer stating that this
/// correction needs a different acceptance oracle. The correction answering it
/// is compliance, not expansion, so the scope gate must not claim it — otherwise
/// every compliant correction to such a bounce is refused as scope expansion and
/// the operator is moved onto the scope remedy for a round-domain event.
fn latest_bounce_reopened_oracle(task: &Task) -> bool {
    task.review_evidence
        .iter()
        .rev()
        .find(|evidence| evidence.verdict == ReviewVerdict::Bounce)
        .is_some_and(|evidence| evidence.distinct_oracle)
}

/// True when the task has moved its locked oracle during a correction round and
/// was not already reopened by a `distinct_oracle` bounce, so storage callers
/// should query plan/task owner approvals before validating review entry.
pub(in crate::service_plan) fn needs_amendment_check(task: &Task) -> bool {
    task.review_round > 0
        && !latest_bounce_reopened_oracle(task)
        && task
            .review_oracle
            .as_deref()
            .is_some_and(|prev_oracle| prev_oracle != oracle_signature(task))
}

/// An owner-approved plan revision or decision recorded after the locked oracle
/// (or at/after the latest bounce when no prior report timestamp exists)
/// authorizes the updated oracle for this correction round only.
fn owner_amendment_reopened_oracle(task: &Task, amendment: &ReviewAmendmentContext) -> bool {
    let Some(approval_at) = amendment.latest_owner_approval_at else {
        return false;
    };
    let (_, Some(latest_bounce_at)) = bounce_timestamps(task) else {
        return false;
    };
    match amendment.prior_report_at {
        Some(locked_at) => approval_at > locked_at,
        None => approval_at >= latest_bounce_at,
    }
}

/// The only gate a review re-entry trips: an acceptance oracle that moved with
/// no bounce or owner-approved amendment authorizing the change. Review depth
/// is advisory, never a refusal.
fn oracle_scope_expanded(task: &Task, amendment: &ReviewAmendmentContext) -> bool {
    if task.review_round == 0
        || latest_bounce_reopened_oracle(task)
        || owner_amendment_reopened_oracle(task, amendment)
    {
        return false;
    }
    task.review_oracle
        .as_deref()
        .is_some_and(|prev_oracle| prev_oracle != oracle_signature(task))
}

/// Validates entry into `in_review`: evidence and oracle stability. Review
/// depth, WIP and credit are advisory and never prevent review entry.
pub fn validate_enter_review(task: &Task) -> Result<(), PlanError> {
    validate_enter_review_with_amendment(task, &ReviewAmendmentContext::default())
}

pub fn validate_enter_review_with_amendment(
    task: &Task,
    amendment: &ReviewAmendmentContext,
) -> Result<(), PlanError> {
    if !has_exact_qa_evidence(task) && !has_independent_review_evidence(task) {
        return Err(PlanError::ReviewEvidenceRequired);
    }
    if !oracle_scope_expanded(task, amendment) {
        return Ok(());
    }
    match &task.review_override {
        Some(o) if override_is_complete(o) => Ok(()),
        Some(_) => Err(PlanError::ReviewOverrideIncomplete),
        None => Err(PlanError::ReviewOracleScopeExpansion),
    }
}

/// Fixes the acceptance oracle on first review entry or an authorized correction,
/// then retires the override it spent.
///
/// Nothing is written to `review_audit` any more: that log records review-ROUND-
/// LIMIT exceptions, and the round limit no longer refuses anything.
pub fn fix_oracle_and_consume_override(task: &mut Task, now_ms: u64) {
    fix_oracle_and_consume_override_with_amendment(
        task,
        &ReviewAmendmentContext::default(),
        now_ms,
    );
}

pub fn fix_oracle_and_consume_override_with_amendment(
    task: &mut Task,
    amendment: &ReviewAmendmentContext,
    _now_ms: u64,
) {
    // Read before the oracle moves: the scope verdict depends on the stored one.
    let spent_on_scope = oracle_scope_expanded(task, amendment);
    let current_oracle = oracle_signature(task);
    let authorized_correction = task.review_round > 0
        && task.review_oracle.as_deref() != Some(current_oracle.as_str())
        && (latest_bounce_reopened_oracle(task)
            || owner_amendment_reopened_oracle(task, amendment)
            || task
                .review_override
                .as_ref()
                .is_some_and(override_is_complete));
    if task.review_oracle.is_none() || authorized_correction {
        task.review_oracle = Some(current_oracle);
    }
    if !spent_on_scope {
        return;
    }
    let Some(spent) = task.review_override.take() else {
        return;
    };
    if !override_is_complete(&spent) {
        task.review_override = Some(spent);
    }
}

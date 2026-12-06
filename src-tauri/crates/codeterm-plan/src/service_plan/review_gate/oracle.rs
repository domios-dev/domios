use crate::plan::{ReviewOverride, ReviewVerdict, Task};
use crate::service_plan::PlanError;

/// Plan-level owner amendment state combined with `Task.owner_amendment_at` to
/// decide whether an acceptance-oracle change during a correction round was
/// explicitly authorized by the Plan owner.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReviewAmendmentContext {
    /// Timestamp stamped on `Plan.owner_amendment_at` by an authenticated
    /// owner-only plan approval (`approve_and_activate_plan`).
    pub plan_owner_amendment_at: Option<u64>,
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

fn latest_bounce_at(task: &Task) -> Option<u64> {
    task.review_evidence
        .iter()
        .rev()
        .find(|evidence| evidence.verdict == ReviewVerdict::Bounce)
        .map(|evidence| evidence.at)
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
/// was not already reopened by a `distinct_oracle` bounce.
pub(in crate::service_plan) fn needs_amendment_check(task: &Task) -> bool {
    task.review_round > 0
        && !latest_bounce_reopened_oracle(task)
        && task
            .review_oracle
            .as_deref()
            .is_some_and(|prev_oracle| prev_oracle != oracle_signature(task))
}

/// An explicit owner-only amendment (plan approval or owner-authored task
/// oracle update) recorded strictly after both the previous oracle lock and the
/// latest bounce authorizes the updated oracle for this correction round only.
fn owner_amendment_reopened_oracle(task: &Task, amendment: &ReviewAmendmentContext) -> bool {
    let Some(bounce_at) = latest_bounce_at(task) else {
        return false;
    };
    let floor = task
        .review_oracle_locked_at
        .map_or(bounce_at, |locked_at| locked_at.max(bounce_at));
    let owner_amendment_at = [task.owner_amendment_at, amendment.plan_owner_amendment_at]
        .into_iter()
        .flatten()
        .max();
    owner_amendment_at.is_some_and(|at| at > floor)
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
/// updates `review_oracle_locked_at`, then retires the override it spent.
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
    now_ms: u64,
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
    if task.review_oracle.is_some() {
        task.review_oracle_locked_at = Some(now_ms);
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

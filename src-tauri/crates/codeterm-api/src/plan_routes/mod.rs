use std::time::{SystemTime, UNIX_EPOCH};

use axum::{http::StatusCode, Json};
use serde_json::Value;

use crate::routes::AppState;
use codeterm_service_core::plan::PlanningAuthor;
use codeterm_service_core::plan::{tag_facets_from_value, MilestoneKind, TaskGroup};
use codeterm_service_core::service::plan::PlanError;
use codeterm_service_core::service::{AuthenticatedPlanCaller, PlanAuthorityError, ServiceState};

pub mod attachments;
pub mod batch;
pub mod control_loop;
pub mod elements;
pub mod gates;
pub mod handoff;
pub mod linking;
pub mod loops;
pub mod milestones;
pub mod plans;
pub mod project;
pub mod projections;
pub mod router;
pub mod sections;
pub mod skills;
pub mod spec;
pub mod tasks;

pub use attachments::attachment;
pub use elements::{
    coverage, element_add, element_rm, element_update, groups_set, layout_set, note_add,
    note_update,
};
pub use gates::{gate_answer, gate_ask, gate_escalate, gate_list};
pub use linking::{link, unlink};
pub use loops::{loop_create, loop_record, loop_set, loop_status, loop_stop};
pub use milestones::{milestone_add, milestone_rm, milestone_update};
pub use plans::{
    archive, claim, create, delete_plan, disown, get, kinds_set, list, mode_set, next, pause,
    pause_preview, reconcile, resolve_refs, resume, resume_preview, state, tag_facets_set,
    transfer, unarchive, update,
};
pub use sections::{ingest, section_add, section_rm, section_update};
pub use skills::{retrospective_write, skills_list, skills_show};
pub use tasks::{
    task_add, task_adopt_checkpoint, task_assign, task_attempt_show, task_attempts, task_close,
    task_respawn, task_rm, task_update,
};

#[cfg(test)]
mod tests;

type PlanRouteResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn text_err(status: StatusCode, message: impl ToString) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(serde_json::json!({ "error": message.to_string() })),
    )
}

pub(crate) fn plan_authority_err(error: PlanAuthorityError) -> (StatusCode, Json<Value>) {
    let status = match error {
        PlanAuthorityError::PlanNotFound => StatusCode::NOT_FOUND,
        PlanAuthorityError::StoreReadFailed => StatusCode::INTERNAL_SERVER_ERROR,
        PlanAuthorityError::SessionBindingPending => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::FORBIDDEN,
    };
    (
        status,
        Json(serde_json::json!({
            "error": error.to_string(),
            "code": error.diagnostic_type(),
            "type": error.diagnostic_type(),
            "retryable": error.is_retryable(),
        })),
    )
}

pub(crate) async fn authorize_draft_structure_mutation_http(
    svc: &ServiceState,
    plan_id: &str,
    caller: AuthenticatedPlanCaller,
) -> Result<PlanningAuthor, (StatusCode, Json<Value>)> {
    svc.authorize_draft_structure_mutation_async(plan_id, &caller)
        .await
        .map_err(plan_authority_err)
}

pub(crate) async fn authorize_plan_orchestrator_http(
    svc: &ServiceState,
    plan_id: &str,
    caller: AuthenticatedPlanCaller,
) -> Result<(), (StatusCode, Json<Value>)> {
    svc.authorize_plan_orchestrator_async(plan_id, &caller)
        .await
        .map_err(plan_authority_err)
}

pub(crate) async fn authorize_execution_action_http(
    svc: &ServiceState,
    plan_id: &str,
    caller: AuthenticatedPlanCaller,
) -> Result<(), (StatusCode, Json<Value>)> {
    svc.authorize_execution_action_async(plan_id, &caller)
        .await
        .map_err(plan_authority_err)
}

pub(crate) async fn authorize_task_execution_action_http(
    svc: &ServiceState,
    task_id: &str,
    caller: AuthenticatedPlanCaller,
) -> Result<(String, String), (StatusCode, Json<Value>)> {
    svc.authorize_task_execution_action_async(task_id, &caller)
        .await
        .map_err(plan_authority_err)
}

fn plan_err(e: PlanError) -> (StatusCode, Json<Value>) {
    let status = match e {
        PlanError::NotFound | PlanError::TaskNotFound => StatusCode::NOT_FOUND,
        PlanError::ReadbackMismatch { .. }
        | PlanError::RespawnAttemptNotCurrent { .. }
        | PlanError::ReviewHoldRequired
        | PlanError::PlanHasLiveWorkers { .. } => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    let body = serde_json::json!({
        "error": e.to_string(),
        "plan_error": e.to_json(),
    });
    (status, Json(body))
}

fn emit_plan_changed(state: &AppState, plan_id: &str) {
    state.svc.emit_committed_plan_changed(&plan_id);
}

fn optional_string_field<'a>(body: &'a Value, key: &str) -> Option<Option<&'a str>> {
    body.get(key).map(|v| v.as_str())
}

fn kinds_from_csv(raw: &str) -> Vec<MilestoneKind> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|key| MilestoneKind {
            key: key.into(),
            label: key.into(),
            color: None,
        })
        .collect()
}

fn groups_from_csv(raw: &str) -> Vec<TaskGroup> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|item| {
            let (key, label) = item.split_once(':').unwrap_or((item, item));
            TaskGroup {
                key: key.trim().into(),
                label: label.trim().into(),
                color: None,
            }
        })
        .collect()
}

fn tag_facets_from_body(
    value: &Value,
) -> Result<Vec<codeterm_service_core::plan::TagFacet>, String> {
    tag_facets_from_value(value)
}

/// Keep plan-list storms from saturating `rest-api-worker`'s 512-thread blocking pool;
/// excess callers park as zero-thread async futures and cancel cleanly on disconnect.
pub(super) const PLAN_LIST_CONCURRENCY: usize = 8;
const PLAN_BLOCKING_CONCURRENCY: usize = 24;
const PLAN_EXPORT_CONCURRENCY: usize = 2;

static PLAN_LIST_GATE: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(PLAN_LIST_CONCURRENCY));
static PLAN_BLOCKING_GATE: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(PLAN_BLOCKING_CONCURRENCY));
static PLAN_EXPORT_GATE: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(PLAN_EXPORT_CONCURRENCY));

pub(super) async fn acquire_plan_list_permit(
) -> Result<tokio::sync::SemaphorePermit<'static>, (StatusCode, Json<Value>)> {
    PLAN_LIST_GATE
        .acquire()
        .await
        .map_err(|_| text_err(StatusCode::SERVICE_UNAVAILABLE, "plan list gate closed"))
}

pub(super) async fn acquire_plan_export_permit(
) -> Result<tokio::sync::SemaphorePermit<'static>, (StatusCode, Json<Value>)> {
    PLAN_EXPORT_GATE
        .acquire()
        .await
        .map_err(|_| text_err(StatusCode::SERVICE_UNAVAILABLE, "plan export gate closed"))
}

pub(crate) async fn acquire_plan_blocking_permit(
) -> Result<tokio::sync::SemaphorePermit<'static>, (StatusCode, Json<Value>)> {
    PLAN_BLOCKING_GATE
        .acquire()
        .await
        .map_err(|_| text_err(StatusCode::SERVICE_UNAVAILABLE, "plan worker gate closed"))
}

async fn run_blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, (StatusCode, Json<Value>)> + Send + 'static,
) -> Result<T, (StatusCode, Json<Value>)> {
    let _permit = acquire_plan_blocking_permit().await?;
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| text_err(StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed"))?
}

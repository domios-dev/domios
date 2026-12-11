use axum::{
    extract::{Path, Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_orchestration::traits::HierarchyExt;
use serde::Deserialize;
use serde_json::Value;

use crate::routes::AppState;
use codeterm_service_core::multiplexer::commands::MuxState;
use codeterm_service_core::plan::{
    IdentityProvenance, OrchestratorRef, TaskCompetitionMetadata, TaskLaneMetadata,
};
use codeterm_service_core::service::plan::task_attempts::TaskRespawnRequest;
use codeterm_service_core::service::plan::{NewTask, PlanError, TaskLaneUpdate};
use codeterm_service_core::service::{
    persist_attempt_executor_identity_for_mux, respawn_title_provenance, TeamPlanError,
};

use super::{
    authorize_draft_structure_mutation_http, authorize_execution_action_http, emit_plan_changed,
    epoch_ms, optional_string_field, plan_authority_err, plan_err, text_err, PlanRouteResult,
};
use codeterm_agent_lifecycle::prelude::*;

mod block_authority;
pub mod history;
use block_authority::{verify_task_mutation_owner, TaskMutationKind};

#[derive(Debug, Deserialize, Default)]
pub struct TaskBoardPageQuery {
    status: Option<String>,
    page_size: Option<usize>,
    after_created_at: Option<u64>,
    after_position: Option<i64>,
    after_task_id: Option<String>,
}

fn task_board_cursor(
    query: &TaskBoardPageQuery,
) -> Result<Option<(u64, i64, String)>, (StatusCode, Json<Value>)> {
    let supplied = [
        query.after_created_at.is_some(),
        query.after_position.is_some(),
        query.after_task_id.is_some(),
    ];
    if supplied.iter().any(|present| *present) && supplied.iter().any(|present| !present) {
        return Err(text_err(
            StatusCode::BAD_REQUEST,
            "task cursor requires created_at, position, and task_id",
        ));
    }
    if supplied[0] && query.status.is_none() {
        return Err(text_err(
            StatusCode::BAD_REQUEST,
            "task cursor requires a status",
        ));
    }
    Ok(
        match (
            query.after_created_at,
            query.after_position,
            query.after_task_id.clone(),
        ) {
            (Some(created_at), Some(position), Some(task_id)) => {
                Some((created_at, position, task_id))
            }
            _ => None,
        },
    )
}

fn task_board_status_valid(status: Option<&str>) -> bool {
    matches!(
        status,
        None | Some("pending")
            | Some("in_progress")
            | Some("in_review")
            | Some("blocked")
            | Some("done")
            | Some("cancelled")
    )
}

fn task_board_team_plan_err(error: TeamPlanError) -> (StatusCode, Json<Value>) {
    match error {
        TeamPlanError::Plan(error) => plan_err(error),
        TeamPlanError::Team(message)
            if message.contains("not authorized")
                || message.contains("not a member")
                || message.contains("authority") =>
        {
            text_err(StatusCode::FORBIDDEN, message)
        }
        TeamPlanError::Team(message) => text_err(StatusCode::BAD_REQUEST, message),
    }
}

pub async fn task_board_page(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<TaskBoardPageQuery>,
) -> PlanRouteResult {
    if !task_board_status_valid(query.status.as_deref()) {
        return Err(text_err(StatusCode::BAD_REQUEST, "invalid task status"));
    }
    let cursor = task_board_cursor(&query)?;
    let page_size = query.page_size.unwrap_or(25).clamp(1, 50);
    tokio::task::spawn_blocking(move || {
        codeterm_orchestration::validate_plan_team_binding(&state.svc, &id)
            .map_err(task_board_team_plan_err)?;
        let after = cursor
            .as_ref()
            .map(|(created_at, position, task_id)| (*created_at, *position, task_id.as_str()));
        let page = state
            .svc
            .plan_store
            .task_board_page(&id, query.status.as_deref(), page_size, after)
            .map_err(plan_err)?;
        Ok(Json(page))
    })
    .await
    .map_err(|_| text_err(StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed"))?
}

pub async fn task_detail(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path((id, tid)): Path<(String, String)>,
) -> PlanRouteResult {
    tokio::task::spawn_blocking(move || task_detail_core(&state.svc, &id, &tid))
        .await
        .map_err(|_| text_err(StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed"))?
}

fn task_detail_core(
    svc: &codeterm_service_core::service::ServiceContext,
    plan_id: &str,
    task_ref: &str,
) -> PlanRouteResult {
    codeterm_orchestration::validate_plan_team_binding(svc, plan_id)
        .map_err(task_board_team_plan_err)?;
    svc.plan_store
        .task_detail_for_plan(plan_id, task_ref)
        .map(Json)
        .map_err(plan_err)
}

fn planner_role_for_tab(state: &AppState, tab_id: &str) -> Option<&'static str> {
    state.svc.mux.read().get_tab(tab_id).and_then(|tab| {
        (tab.role == Some(codeterm_service_core::multiplexer::types::AgentRole::Manager)
            && tab.role_profile.as_deref() == Some("planner"))
        .then_some("planner")
    })
}

fn record_respawn_attempt_and_persist_identity(
    state: &AppState,
    plan_id: &str,
    task_id: &str,
    tab_id: &str,
    draft: &codeterm_service_core::service::plan::task_attempts::TaskRespawnDraft,
    title: &str,
    now_ms: u64,
) -> Result<
    (
        codeterm_service_core::service::plan::task_attempts::TaskAttemptCreated,
        codeterm_service_core::service::plan::DispatchUndo,
    ),
    codeterm_service_core::service::plan::PlanError,
> {
    let created = record_respawn_attempt_and_persist_identity_for(
        &state.svc.plan_store,
        &state.svc.mux,
        planner_role_for_tab(state, tab_id).or(Some("worker")),
        plan_id,
        task_id,
        tab_id,
        draft,
        title,
        now_ms,
    )?;
    state.svc.persist_current_attempt_session_model(tab_id);
    Ok(created)
}

fn record_respawn_attempt_and_persist_identity_for(
    store: &codeterm_service_core::service::plan::PlanStore,
    mux: &MuxState,
    executor_role: Option<&str>,
    plan_id: &str,
    task_id: &str,
    tab_id: &str,
    draft: &codeterm_service_core::service::plan::task_attempts::TaskRespawnDraft,
    title: &str,
    now_ms: u64,
) -> Result<
    (
        codeterm_service_core::service::plan::task_attempts::TaskAttemptCreated,
        codeterm_service_core::service::plan::DispatchUndo,
    ),
    codeterm_service_core::service::plan::PlanError,
> {
    let created = store.record_task_respawn_attempt_with_undo(
        plan_id,
        task_id,
        tab_id,
        draft,
        executor_role,
        now_ms,
    )?;
    persist_attempt_executor_identity_for_mux(store, mux, plan_id, task_id, tab_id, title, now_ms)?;
    Ok(created)
}

fn lane_update_field(body: &Value) -> Result<Option<TaskLaneUpdate>, String> {
    let Some(lane) = body.get("lane") else {
        return Ok(None);
    };
    let mut update = TaskLaneUpdate::default();
    update.tab_id = lane.get("tab_id").map(|v| v.as_str().map(str::to_string));
    update.workspace_id = lane
        .get("workspace_id")
        .map(|v| v.as_str().map(str::to_string));
    update.workspace_name = lane
        .get("workspace_name")
        .map(|v| v.as_str().map(str::to_string));
    update.worktree_path = lane
        .get("worktree_path")
        .map(|v| v.as_str().map(str::to_string));
    update.branch = lane.get("branch").map(|v| v.as_str().map(str::to_string));
    update.base = lane.get("base").map(|v| v.as_str().map(str::to_string));
    update.destination = lane
        .get("destination")
        .map(|v| v.as_str().map(str::to_string));
    update.cleanup_status = lane
        .get("cleanup_status")
        .map(|v| v.as_str().map(str::to_string));
    if let Some(hints) = lane.get("cleanup_hints") {
        update.cleanup_hints = Some(
            serde_json::from_value(hints.clone())
                .map_err(|e| format!("invalid cleanup_hints: {e}"))?,
        );
    }
    Ok((!update.is_empty()).then_some(update))
}

fn push_hints(value: &mut Value, hints: Vec<String>) {
    let hints: Vec<String> = hints
        .into_iter()
        .filter(|hint| !hint.trim().is_empty())
        .collect();
    if hints.is_empty() {
        return;
    }
    value["_hints"] = serde_json::json!(hints);
}

fn optional_string_vec_field(
    body: &Value,
    key: &str,
    alias: &str,
) -> Result<Option<Vec<String>>, String> {
    let field = body.get(key).or_else(|| body.get(alias));
    let Some(field) = field else {
        return Ok(None);
    };
    if field.is_null() {
        return Ok(Some(Vec::new()));
    }
    serde_json::from_value(field.clone())
        .map(Some)
        .map_err(|e| format!("invalid {key}: {e}"))
}

#[cfg(test)]
mod dependency_field_tests {
    use super::optional_string_vec_field;
    use serde_json::json;

    #[test]
    fn omitted_dependency_field_is_none() {
        assert_eq!(
            optional_string_vec_field(&json!({}), "depends_on", "dependency_task_ids").unwrap(),
            None
        );
    }

    #[test]
    fn dependency_field_empty_or_null_clears() {
        assert_eq!(
            optional_string_vec_field(
                &json!({ "depends_on": [] }),
                "depends_on",
                "dependency_task_ids"
            )
            .unwrap(),
            Some(Vec::new())
        );
        assert_eq!(
            optional_string_vec_field(
                &json!({ "depends_on": null }),
                "depends_on",
                "dependency_task_ids"
            )
            .unwrap(),
            Some(Vec::new())
        );
    }
}

#[derive(Deserialize, Default)]
pub struct TaskAddBody {
    #[serde(default)]
    files: codeterm_service_core::plan::TaskFiles,
    name: String,
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    sections: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    why: Option<String>,
    #[serde(default)]
    acceptance_criteria: Vec<String>,
    #[serde(default)]
    external_refs: Vec<String>,
    #[serde(default)]
    test_plan: Option<String>,
    #[serde(default)]
    qa_plan: Option<String>,
    #[serde(default)]
    correctness: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    role_guidance: Option<String>,
    #[serde(default)]
    executor_role: Option<String>,
    #[serde(default)]
    personality: Option<String>,
    #[serde(default)]
    personality_provenance: Option<IdentityProvenance>,
    #[serde(default)]
    competition: Option<TaskCompetitionMetadata>,
    #[serde(default)]
    intent: Option<String>,
    #[serde(default)]
    execution_intent: codeterm_service_core::plan::TaskExecutionIntent,
    #[serde(default)]
    parent: Option<String>,
    #[serde(default, alias = "dependency_task_ids")]
    depends_on: Vec<String>,
    #[serde(default)]
    assign_tab: Option<String>,
    #[serde(default)]
    lane: TaskLaneMetadata,
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    priority: Option<codeterm_service_core::plan::TaskPriority>,
    #[serde(default)]
    handle: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
}

pub async fn task_add(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Path(id): Path<String>,
    Json(body): Json<TaskAddBody>,
) -> PlanRouteResult {
    let author = authorize_draft_structure_mutation_http(
        &state.svc,
        &id,
        crate::tab_routes::authenticated_plan_caller(&headers),
    )
    .await?;
    crate::plan_routes::run_blocking(move || {
        let execution_fields = serde_json::json!({
            "assign_tab": body.assign_tab.clone(),
            "executor_role": body.executor_role.clone(),
            "role_guidance": body.role_guidance.clone(),
            "personality": body.personality.clone(),
            "personality_provenance": body.personality_provenance.clone(),
            "competition": body.competition.clone(),
            "lane": if body.lane == TaskLaneMetadata::default() {
                serde_json::Value::Null
            } else {
                serde_json::to_value(&body.lane).unwrap_or_default()
            },
        });
        codeterm_service_core::service::ensure_planner_task_fields_are_structural(
            &author,
            &execution_fields,
        )
        .map_err(|message| text_err(axum::http::StatusCode::FORBIDDEN, message))?;
        let personality = codeterm_types::plan::require_executor_name(body.personality.as_deref())
            .map_err(|message| plan_err(PlanError::InvalidExecutorName(message)))?;
        let requested_sections = body
            .sections
            .as_deref()
            .map(|s| {
                s.split(',')
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(|x| x.to_string())
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();
        let section_ids = state
            .svc
            .plan_store
            .resolve_task_section_ids(&id, &requested_sections)
            .map_err(plan_err)?;
        let kind = if body.kind.is_empty() {
            "implement".to_string()
        } else {
            body.kind.clone()
        };
        let has_sections = !section_ids.is_empty();
        let has_model = body.model.as_deref().is_some_and(|s| !s.trim().is_empty());
        let has_why = body.why.as_deref().is_some_and(|s| !s.trim().is_empty());
        let has_criteria = body
            .acceptance_criteria
            .iter()
            .any(|s| !s.trim().is_empty());
        let has_test_plan = body
            .test_plan
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_correctness = body
            .correctness
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let external_refs = body.external_refs.clone();
        let assigned_tab = body.assign_tab.clone();
        let task_name = body.name.clone();
        let tid = state
            .svc
            .plan_store
            .add_task_with_external_refs(
                &id,
                NewTask {
                    files: body.files,
                    name: body.name,
                    kind,
                    section_ids,
                    model: body.model,
                    model_rationale: body.why,
                    acceptance_criteria: body.acceptance_criteria,
                    test_plan: body.test_plan,
                    qa_plan: body.qa_plan,
                    correctness: body.correctness,
                    body: body.body.unwrap_or_default(),
                    role_guidance: body.role_guidance,
                    executor_role: body.executor_role,
                    personality: Some(personality),
                    personality_provenance: body.personality_provenance,
                    competition: body.competition,
                    intent: body.intent,
                    execution_intent: body.execution_intent,
                    parent_task_id: body.parent,
                    depends_on: body.depends_on,
                    assigned_tab_id: body.assign_tab,
                    lane: body.lane,
                    group: body.group,
                    priority: body.priority,
                    handle: body.handle,
                    tags: body.tags,
                },
                &external_refs,
                epoch_ms(),
            )
            .map_err(plan_err)?;
        if let Some(tab_id) = assigned_tab.as_deref() {
            let description =
                codeterm_service_core::service::task_tab_description(&task_name, None);
            state
                .svc
                .assign_task_tab_description(tab_id, &description)
                .map_err(|message| text_err(axum::http::StatusCode::BAD_REQUEST, message))?;
        }
        emit_plan_changed(&state, &id);
        Ok(Json(serde_json::json!({
            "task_id": tid.clone(),
            "key": state.svc.plan_store.task_display_key(&id, &tid).map_err(plan_err)?,
            "_hints": codeterm_service_core::service::plan::hints::task_create_hints(
                &id,
                &tid,
                has_sections,
                has_model,
                has_why,
                has_criteria,
                has_test_plan,
                has_correctness
            )
        })))
    })
    .await
}

pub async fn task_update(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Path((id, tid)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> PlanRouteResult {
    let mutation = if body.get("status").and_then(Value::as_str) == Some("blocked") {
        let has_reason = body
            .get("status_label")
            .and_then(Value::as_str)
            .is_some_and(|label| !label.trim().is_empty());
        if !has_reason {
            return Err(text_err(
                axum::http::StatusCode::BAD_REQUEST,
                "blocked status requires a new status label with its reason and trigger",
            ));
        }
        TaskMutationKind::BlockDecision
    } else {
        TaskMutationKind::Recovery
    };
    let status_label = body.get("status_label").and_then(Value::as_str);
    verify_task_mutation_owner(&state.svc, &headers, &id, &tid, mutation, status_label).await?;
    let service = state.svc.clone();
    tokio::task::spawn_blocking(move || task_update_core(&service, &headers, &id, &tid, body))
        .await
        .map_err(|error| {
            text_err(
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                format!("task update worker failed: {error}"),
            )
        })?
}

fn task_update_core(
    service: &codeterm_service_core::service::ServiceState,
    headers: &crate::auth::ActorHeaders,
    id: &str,
    tid: &str,
    body: Value,
) -> PlanRouteResult {
    task_update_core_with_lane_cleanup_check(
        service,
        headers,
        id,
        tid,
        body,
        codeterm_service_core::service::lane_removal::clear_vanished_lane_on_cleanup_done,
    )
}

fn task_update_core_with_lane_cleanup_check(
    service: &codeterm_service_core::service::ServiceState,
    headers: &crate::auth::ActorHeaders,
    id: &str,
    tid: &str,
    body: Value,
    lane_cleanup_check: impl FnOnce(
        &codeterm_service_core::service::plan::PlanStore,
        &str,
        &str,
        Option<TaskLaneUpdate>,
    ) -> Result<
        Option<TaskLaneUpdate>,
        codeterm_service_core::service::lane_removal::CleanupStatusDoneError,
    >,
) -> PlanRouteResult {
    let previous_name = service
        .plan_store
        .task_name_projection(tid)
        .map_err(plan_err)?;
    codeterm_service_core::plan::task_update_fields::validate_task_update_fields(
        &body,
        codeterm_service_core::plan::task_update_fields::TaskUpdateSeam::Rest,
    )
    .map_err(|error| text_err(axum::http::StatusCode::BAD_REQUEST, error))?;
    let author = service
        .authorize_draft_structure_mutation_typed(
            id,
            &crate::tab_routes::authenticated_plan_caller(headers),
        )
        .map_err(plan_authority_err)?;
    codeterm_service_core::service::ensure_planner_task_fields_are_structural(&author, &body)
        .map_err(|message| text_err(axum::http::StatusCode::FORBIDDEN, message))?;
    if body.get("status").and_then(Value::as_str) == Some("pending") {
        (codeterm_service_core::ports::socket::bridge().recover_remote_attempts)(
            service,
            id,
            tid,
            epoch_ms(),
            true,
        )
        .map_err(|error| text_err(axum::http::StatusCode::CONFLICT, error.message))?;
    }
    let files = body
        .get("files")
        .map(|value| {
            serde_json::from_value::<codeterm_service_core::plan::TaskFiles>(value.clone())
                .map_err(|e| e.to_string())
                .and_then(codeterm_service_core::plan::TaskFiles::validated)
        })
        .transpose()
        .map_err(|e| text_err(axum::http::StatusCode::BAD_REQUEST, e))?;
    if let Some(files) = files {
        service
            .plan_store
            .update_task_files(id, tid, files, epoch_ms())
            .map_err(plan_err)?;
    }
    let section_ids = if body.get("sections").is_some() {
        let requested_sections = body
            .get("sections")
            .and_then(|v| v.as_str())
            .map(|s| {
                s.split(',')
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Some(
            service
                .plan_store
                .resolve_task_section_ids(id, &requested_sections)
                .map_err(plan_err)?,
        )
    } else {
        None
    };
    let tags: Vec<String> = body
        .get("tags")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let lane = lane_update_field(&body)
        .map_err(|message| text_err(axum::http::StatusCode::BAD_REQUEST, message))?;
    let lane =
        lane_cleanup_check(&service.plan_store, id, tid, lane).map_err(|error| match error {
            codeterm_service_core::service::lane_removal::CleanupStatusDoneError::Refused(
                message,
            ) => text_err(axum::http::StatusCode::CONFLICT, message),
            codeterm_service_core::service::lane_removal::CleanupStatusDoneError::Verification(
                message,
            ) => text_err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, message),
        })?;
    let depends_on = optional_string_vec_field(&body, "depends_on", "dependency_task_ids")
        .map_err(|message| text_err(axum::http::StatusCode::BAD_REQUEST, message))?;
    // The edit panel submits the whole array, so this surface is Replace-only.
    let acceptance_criteria = body.get("acceptance_criteria").map(|_| {
        let items: Vec<String> = body
            .get("acceptance_criteria")
            .and_then(|value| serde_json::from_value(value.clone()).ok())
            .unwrap_or_default();
        codeterm_service_core::service::plan::mutations::task_ops::AcceptanceCriteriaUpdate::Replace(items)
    });
    let external_refs = body
        .get("external_refs")
        .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
        .transpose()
        .map_err(|error| {
            text_err(
                axum::http::StatusCode::BAD_REQUEST,
                format!("invalid external_refs: expected an array of reference strings: {error}"),
            )
        })?
        .unwrap_or_default();
    codeterm_service_core::service::plan::external_refs::canonicalize_external_refs(&external_refs)
        .map_err(plan_err)?;
    let test_plan = optional_string_field(&body, "test_plan");
    let qa_plan = optional_string_field(&body, "qa_plan");
    let correctness = optional_string_field(&body, "correctness");
    service
        .plan_store
        .update_task_with_lane(
            id,
            tid,
            body.get("name").and_then(|v| v.as_str()),
            body.get("type")
                .or_else(|| body.get("kind"))
                .and_then(|v| v.as_str()),
            optional_string_field(&body, "model"),
            optional_string_field(&body, "why"),
            body.get("status").and_then(|v| v.as_str()),
            optional_string_field(&body, "status_label"),
            body.get("priority").and_then(|v| v.as_str()),
            body.get("body").and_then(|v| v.as_str()),
            optional_string_field(&body, "intent"),
            optional_string_field(&body, "executor_role"),
            section_ids,
            body.get("parent_task_id")
                .or_else(|| body.get("parent"))
                .map(|v| v.as_str()),
            optional_string_field(&body, "group"),
            &tags,
            body.get("primary").and_then(|v| v.as_str()),
            body.get("handle").and_then(|v| v.as_str()),
            lane,
            epoch_ms(),
        )
        .map_err(plan_err)?;
    let remove_tags = body
        .get("remove_tags")
        .and_then(Value::as_array)
        .map(|tags| {
            tags.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    service
        .plan_store
        .remove_task_tags(id, tid, &remove_tags, epoch_ms())
        .map_err(plan_err)?;
    if let Some(depends_on) = depends_on {
        service
            .plan_store
            .update_task_dependencies(id, tid, depends_on, epoch_ms())
            .map_err(plan_err)?;
    }
    let owner_approved = matches!(author, codeterm_service_core::plan::PlanningAuthor::User);
    if acceptance_criteria.is_some()
        || test_plan.is_some()
        || qa_plan.is_some()
        || correctness.is_some()
    {
        service
            .plan_store
            .update_task_quality_with_owner_amendment(
                id,
                tid,
                acceptance_criteria,
                test_plan,
                qa_plan,
                correctness,
                owner_approved,
                epoch_ms(),
            )
            .map_err(plan_err)?;
    }
    if body.get("role_guidance").is_some() {
        service
            .plan_store
            .update_task_role_guidance(
                id,
                tid,
                optional_string_field(&body, "role_guidance"),
                epoch_ms(),
            )
            .map_err(plan_err)?;
    }
    if body.get("personality").is_some() || body.get("personality_provenance").is_some() {
        let provenance = body
            .get("personality_provenance")
            .cloned()
            .map(|value| {
                serde_json::from_value(value)
                    .map_err(|e| format!("invalid personality_provenance: {e}"))
            })
            .transpose()
            .map_err(|message| text_err(axum::http::StatusCode::BAD_REQUEST, message))?;
        service
            .update_task_personality(
                id,
                tid,
                optional_string_field(&body, "personality"),
                provenance,
                epoch_ms(),
            )
            .map_err(plan_err)?;
    }
    if let Some(value) = body.get("competition") {
        let update = serde_json::from_value(value.clone())
            .map_err(|e| text_err(axum::http::StatusCode::BAD_REQUEST, e.to_string()))?;
        service
            .plan_store
            .update_task_competition(id, tid, update, epoch_ms())
            .map_err(plan_err)?;
    }
    if !external_refs.is_empty() {
        service
            .plan_store
            .add_task_external_refs(id, tid, &external_refs, epoch_ms())
            .map_err(plan_err)?;
    }
    // (orchestrator) directly, so a separate `agent report` isn't needed.
    let updated_task = service
        .plan_store
        .task_description_projection(tid)
        .map_err(plan_err)?;
    if previous_name != updated_task.name {
        if let Some(tab_id) = updated_task.assigned_tab_id.as_deref() {
            let description =
                codeterm_service_core::service::task_tab_description(&updated_task.name, None);
            service
                .update_task_tab_description(tab_id, &description)
                .map_err(|message| text_err(axum::http::StatusCode::BAD_REQUEST, message))?;
        }
    }
    if body.get("status").and_then(|v| v.as_str()) == Some("in_review") {
        let by_tab = headers
            .get("X-CodeTerm-Tab-Id")
            .and_then(|v| v.to_str().ok());
        let intent = body
            .get("intent")
            .and_then(|v| v.as_str())
            .or_else(|| body.get("status_label").and_then(|v| v.as_str()));
        service.notify_owner_task_in_review(id, tid, by_tab, intent);
    }
    service.emit_committed_plan_changed(&id);
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
pub struct TaskCloseBody {
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    from: Option<OrchestratorRef>,
}

pub async fn task_close(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Path((id, tid)): Path<(String, String)>,
    Json(body): Json<TaskCloseBody>,
) -> PlanRouteResult {
    verify_task_mutation_owner(
        &state.svc,
        &headers,
        &id,
        &tid,
        TaskMutationKind::Recovery,
        None,
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let from = crate::auth::actor_ref(&state, &headers, body.from)
            .map_err(|(status, message)| text_err(status, message))?;
        let owner_epoch = state
            .svc
            .plan_store
            .task_owner_epoch_projection(&tid)
            .map_err(plan_err)?
            .owner_epoch;
        if owner_epoch > 0 {
            let authority = rest_task_mutation_authority(&headers)?;
            let mux = state.svc.mux.read();
            if !mux.get_tab(&authority.tab_id).is_some_and(|tab| {
                tab.agent_session_id.as_deref() == Some(&authority.session_id)
                    && tab.session_binding_nonce.as_deref()
                        == Some(&authority.session_binding_nonce)
                    && tab.reported_session_binding_nonce.as_deref()
                        == Some(&authority.session_binding_nonce)
            }) {
                return Err(text_err(
                    axum::http::StatusCode::CONFLICT,
                    "task mutation caller rebound",
                ));
            }
            state
                .svc
                .plan_store
                .close_task_authorized(
                    &id,
                    &tid,
                    body.result.as_deref(),
                    from,
                    &authority,
                    epoch_ms(),
                )
                .map_err(plan_err)?;
            drop(mux);
        } else {
            state
                .svc
                .plan_store
                .close_task(&id, &tid, body.result.as_deref(), from, epoch_ms())
                .map_err(plan_err)?;
        }
        emit_plan_changed(&state, &id);
        let mut resp = serde_json::json!({ "ok": true });
        if let Some(cleanup) = state
            .svc
            .plan_store
            .cleanup_debt_projection(&id, |tab| state.svc.tab_probe(tab).exists)
            .map_err(plan_err)?
        {
            let hints = codeterm_service_core::service::plan::cleanup_debt::cleanup_debt_hints(
                &cleanup
                    .into_iter()
                    .filter(|item| item.task_id == tid)
                    .collect::<Vec<_>>(),
            );
            push_hints(&mut resp, hints);
        }
        Ok(Json(resp))
    })
    .await
    .map_err(|_| {
        text_err(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "blocking task failed",
        )
    })?
}

#[derive(Deserialize)]
pub struct TaskAssignBody {
    tab: String,
    #[serde(default)]
    peer: Option<String>,
}

pub async fn task_assign(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Path((id, tid)): Path<(String, String)>,
    Json(body): Json<TaskAssignBody>,
) -> PlanRouteResult {
    authorize_execution_action_http(
        &state.svc,
        &id,
        crate::tab_routes::authenticated_plan_caller(&headers),
    )
    .await?;
    verify_task_mutation_owner(
        &state.svc,
        &headers,
        &id,
        &tid,
        TaskMutationKind::Recovery,
        None,
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let owner_epoch = state
            .svc
            .plan_store
            .task_owner_epoch_projection(&tid)
            .map_err(plan_err)?
            .owner_epoch;
        let authority = if owner_epoch > 0 {
            Some(rest_task_mutation_authority(&headers)?)
        } else {
            None
        };
        let assignment = {
            let mux = state.svc.mux.read();
            codeterm_service_core::service::task_assignment::prepare_existing_task_assignment(
                &mux,
                &body.tab,
                body.peer.as_deref(),
                authority.as_ref(),
            )
        }
        .map_err(plan_err)?;
        codeterm_service_core::service::task_assignment::persist_existing_task_assignment(
            &state.svc.plan_store,
            assignment,
            &id,
            &tid,
            &body.tab,
            body.peer.as_deref(),
            authority.as_ref(),
            epoch_ms(),
        )
        .map_err(plan_err)?;
        if body.peer.is_none() {
            let name = state
                .svc
                .plan_store
                .task_name_projection(&tid)
                .map_err(plan_err)?;
            let description = codeterm_service_core::service::task_tab_description(&name, None);
            state
                .svc
                .assign_task_tab_description(&body.tab, &description)
                .map_err(|message| text_err(axum::http::StatusCode::BAD_REQUEST, message))?;
        }
        emit_plan_changed(&state, &id);
        Ok(Json(serde_json::json!({ "ok": true })))
    })
    .await
    .map_err(|_| {
        text_err(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "blocking task failed",
        )
    })?
}

pub async fn task_attempts(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path((id, tid)): Path<(String, String)>,
) -> PlanRouteResult {
    crate::plan_routes::run_blocking(move || {
        let attempts = state
            .svc
            .plan_store
            .list_task_attempts(&id, &tid)
            .map_err(plan_err)?;
        Ok(Json(serde_json::json!({
            "plan_id": id,
            "task_id": tid,
            "attempts": attempts
        })))
    })
    .await
}

pub async fn task_attempt_show(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path((id, tid, attempt_id)): Path<(String, String, String)>,
) -> PlanRouteResult {
    crate::plan_routes::run_blocking(move || {
        let attempt = state
            .svc
            .plan_store
            .show_task_attempt(&id, &tid, &attempt_id)
            .map_err(plan_err)?;
        Ok(Json(serde_json::json!({
            "plan_id": id,
            "task_id": tid,
            "attempt": attempt
        })))
    })
    .await
}

fn rest_task_mutation_authority(
    headers: &HeaderMap,
) -> Result<
    codeterm_service_core::service::plan::interruption::TaskMutationAuthority,
    (axum::http::StatusCode, Json<Value>),
> {
    let required = |name: &'static str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                text_err(
                    axum::http::StatusCode::UNAUTHORIZED,
                    format!("missing {name}"),
                )
            })
    };
    Ok(
        codeterm_service_core::service::plan::interruption::TaskMutationAuthority {
            tab_id: required("X-CodeTerm-Tab-Id")?,
            session_id: required("X-CodeTerm-Session-Id")?,
            session_binding_nonce: required("X-CodeTerm-Session-Binding-Nonce")?,
            owner_epoch: headers
                .get("X-CodeTerm-Owner-Epoch")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok())
                .ok_or_else(|| {
                    text_err(axum::http::StatusCode::CONFLICT, "missing task owner epoch")
                })?,
        },
    )
}

pub async fn task_adopt_checkpoint(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path((id, tid)): Path<(String, String)>,
) -> PlanRouteResult {
    let tab_id = headers
        .get("X-CodeTerm-Tab-Id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| text_err(axum::http::StatusCode::BAD_REQUEST, "missing Worker tab id"))?;
    let owner = state.clone();
    let target = tab_id.to_owned();
    let session_id = tokio::task::spawn_blocking(move || {
        let state = owner;
        let tab_id = target.as_str();
        let mux = state.svc.mux.read();
        mux.get_tab(tab_id)
            .and_then(|tab| tab.agent_session_id.clone())
            .ok_or_else(|| {
                text_err(
                    axum::http::StatusCode::CONFLICT,
                    "adoption caller has no authenticated session",
                )
            })
    })
    .await
    .map_err(|_| {
        text_err(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "blocking task failed",
        )
    })??;
    let store = state.svc.plan_store.clone();
    let task = tid.clone();
    let plan = id.clone();
    let detail = crate::plan_routes::run_blocking(move || {
        let detail = store
            .task_authority_target_projection(&task)
            .map_err(plan_err)?;
        if detail.plan_id != plan {
            return Err(plan_err(
                codeterm_service_core::service::plan::PlanError::TaskNotFound,
            ));
        }
        Ok(detail)
    })
    .await?;
    let (owner_epoch, attempt_id) = state
        .svc
        .adopt_worker_checkpoint(&detail.task_id, tab_id, &session_id, epoch_ms())
        .await
        .map_err(|error| text_err(axum::http::StatusCode::CONFLICT, error))?;
    emit_plan_changed(&state, &id);
    Ok(Json(serde_json::json!({
        "ok": true,
        "plan_id": id,
        "task_id": tid,
        "attempt_id": attempt_id,
        "owner_epoch": owner_epoch,
        "tab_id": tab_id,
        "session_id": session_id,
        "state": "awaiting_worker_ack"
    })))
}

mod respawn;
pub use respawn::task_respawn;
#[cfg(test)]
use respawn::{respawn_spawn_command, RESPAWN_ATTEMPT_FLAG};

pub async fn task_rm(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    Path((id, tid)): Path<(String, String)>,
) -> PlanRouteResult {
    verify_task_mutation_owner(
        &state.svc,
        &headers,
        &id,
        &tid,
        TaskMutationKind::Ordinary,
        None,
    )
    .await?;
    authorize_draft_structure_mutation_http(
        &state.svc,
        &id,
        crate::tab_routes::authenticated_plan_caller(&headers),
    )
    .await?;
    crate::plan_routes::run_blocking(move || {
        state
            .svc
            .plan_store
            .rm_task(&id, &tid, epoch_ms())
            .map_err(plan_err)?;
        emit_plan_changed(&state, &id);
        Ok(Json(serde_json::json!({ "ok": true })))
    })
    .await
}

#[cfg(test)]
pub(super) mod tests;

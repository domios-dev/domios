use axum::{
    extract::{Path, Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};

use crate::routes::AppState;
use codeterm_service_core::service::ServiceContext;
use codeterm_service_core::{CronState, CronWake};

const CRON_WORKER_FAILED: &str = "Cron worker failed";

/// Storage blocks a cron mutation until COMMIT, so it never runs on a runtime worker.
async fn off_runtime<T: Send + 'static>(
    state: &AppState,
    work: impl FnOnce(&ServiceContext, &CronState, &CronWake) -> T + Send + 'static,
) -> Result<T, tokio::task::JoinError> {
    let (svc, cron, wake) = (
        state.svc.clone(),
        state.cron.clone(),
        state.cron_wake.clone(),
    );
    tokio::task::spawn_blocking(move || work(svc.as_ref(), &cron, &wake)).await
}

fn worker_failed(error: tokio::task::JoinError) -> (StatusCode, &'static str) {
    log::error!("[cron] route worker failed: {error}");
    (StatusCode::INTERNAL_SERVER_ERROR, CRON_WORKER_FAILED)
}

fn worker_failed_text(error: tokio::task::JoinError) -> (StatusCode, String) {
    let (status, message) = worker_failed(error);
    (status, message.to_string())
}

pub async fn cron_list(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let ws_id = query.get("workspace_id").cloned();
    let jobs = off_runtime(&state, move |svc, cron, _| {
        svc.cron_list_json(cron, ws_id.as_deref())
    })
    .await
    .map_err(worker_failed_text)?
    .map_err(|error| (StatusCode::SERVICE_UNAVAILABLE, error))?;
    Ok(Json(jobs))
}

pub async fn cron_get(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let job = state
        .svc
        .cron_get(&state.cron, &id)
        .map_err(|error| cron_read_error(error))?;
    Ok(Json(serde_json::to_value(job).unwrap()))
}

pub async fn cron_create(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<codeterm_service_core::cron::store::CronCreateParams>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    body.creator_tab_id =
        crate::auth::caller_claim(&state, &headers, body.creator_tab_id.as_deref())?;
    let job = off_runtime(&state, move |svc, cron, wake| {
        svc.cron_create(cron, wake, body)
    })
    .await
    .map_err(worker_failed_text)?
    .map_err(|error| (StatusCode::BAD_REQUEST, error))?;
    Ok(Json(serde_json::to_value(job).unwrap()))
}

pub async fn cron_update(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<codeterm_service_core::cron::store::CronUpdateParams>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let job = off_runtime(&state, move |svc, cron, wake| {
        svc.cron_update(cron, wake, &id, body)
    })
    .await
    .map_err(worker_failed_text)?
    .map_err(|error| {
        let status = if error.starts_with("Cron job not found:") {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        (status, error)
    })?;
    Ok(Json(serde_json::to_value(job).unwrap()))
}

pub async fn cron_delete(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    off_runtime(&state, move |svc, cron, wake| {
        svc.cron_delete(cron, wake, &id)
    })
    .await
    .map_err(worker_failed)?
    .map_err(|_| (StatusCode::NOT_FOUND, "Cron job not found"))?;
    Ok(Json(serde_json::json!({"ok": true})))
}

async fn set_enabled(
    state: AppState,
    _headers: HeaderMap,
    id: String,
    enabled: bool,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let job = off_runtime(&state, move |svc, cron, wake| {
        svc.cron_enable(cron, wake, &id, enabled)
    })
    .await
    .map_err(worker_failed)?
    .map_err(|_| (StatusCode::NOT_FOUND, "Cron job not found"))?;
    Ok(Json(serde_json::to_value(job).unwrap()))
}

pub async fn cron_enable(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    set_enabled(state, headers, id, true).await
}

pub async fn cron_disable(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    set_enabled(state, headers, id, false).await
}

pub async fn cron_trigger(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let run = off_runtime(&state, move |svc, cron, _| svc.cron_trigger(cron, &id))
        .await
        .map_err(worker_failed_text)?
        .map_err(|e| {
            let code = if e.contains("already running") {
                StatusCode::CONFLICT
            } else if e.contains("not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (code, e)
        })?;
    Ok(Json(serde_json::to_value(run).unwrap()))
}

/// Stop any currently-running executions of a cron job without deleting
/// the job definition. Future scheduled fires continue normally.
/// Returns `{cancelled: N}` where N is the number of runs stopped.
pub async fn cron_cancel(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let cancelled = off_runtime(&state, move |svc, cron, _| {
        svc.cron_cancel_running(
            cron,
            &id,
            codeterm_service_core::cron::store::CronCancelReason::UserCancel,
        )
    })
    .await
    .map_err(worker_failed)?
    .map_err(|_| (StatusCode::NOT_FOUND, "Cron job not found"))?;
    Ok(Json(serde_json::json!({"cancelled": cancelled})))
}

pub async fn cron_history(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let history = state
        .svc
        .cron_history(&state.cron, &id)
        .map_err(cron_read_error)?;
    Ok(Json(serde_json::to_value(history).unwrap()))
}

pub async fn cron_run_transcript(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path((id, run_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let run = state
        .svc
        .cron_history(&state.cron, &id)
        .map_err(cron_read_error)?
        .into_iter()
        .find(|run| run.run_id == run_id)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "Cron run not found".to_string()))?;
    let session_id = run
        .session_id
        .ok_or_else(|| (StatusCode::NOT_FOUND, "Cron run has no session".to_string()))?;
    let provider = run.provider.unwrap_or_default();
    let cwd = run.cwd.unwrap_or_default();
    let svc = state.svc.clone();
    let (messages, total) = tokio::task::spawn_blocking(move || {
        let (provider, cwd) = resolve_run_provider(
            svc.agent_registry
                .with_provider(&provider, |_| ())
                .is_some()
                || svc.chatbackend_registry.get(&provider).is_some(),
            provider,
            cwd,
            || {
                svc.agent_registry
                    .find_session(&session_id)
                    .map(|session| (session.provider, session.project_path))
            },
        )?;
        codeterm_service_core::service::tab_chat::session_chat_snapshot(
            &svc,
            &provider,
            &cwd,
            &session_id,
            0,
        )
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .map_err(|error| (StatusCode::NOT_FOUND, error))?;
    Ok(Json(
        serde_json::json!({ "messages": messages, "total": total }),
    ))
}

/// A recorded provider that is not registered (empty, or a launch alias stored by older
/// runs) is replaced by the provider that owns the session on disk.
fn resolve_run_provider(
    registered: bool,
    provider: String,
    cwd: String,
    owning_session: impl FnOnce() -> Option<(String, Option<String>)>,
) -> Result<(String, String), String> {
    if registered {
        return Ok((provider, cwd));
    }
    let (provider, project_path) =
        owning_session().ok_or_else(|| "Run session is unavailable".to_string())?;
    Ok((provider, project_path.unwrap_or(cwd)))
}

fn cron_read_error(error: String) -> (StatusCode, String) {
    if error.starts_with("cron storage unavailable:") {
        (StatusCode::SERVICE_UNAVAILABLE, error)
    } else {
        (StatusCode::NOT_FOUND, error)
    }
}

#[cfg(test)]
pub(crate) mod off_runtime_gate;
#[cfg(test)]
mod tests;

//! Owning transcript attach, resume, exact-ID pages, and reader lease release.

use crate::routes::AppState;
use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_commands::commands;
use codeterm_service_core::service::tab_chat::host_reader;
use serde::Deserialize;

fn default_follow_tail() -> bool {
    true
}

fn read_failure(error: String) -> (StatusCode, String) {
    let status = if host_reader::is_busy_error(&error) {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::CONFLICT
    };
    (status, error)
}

fn require_host_transcript(marker: bool) -> Result<(), (StatusCode, String)> {
    if marker {
        Ok(())
    } else {
        Err((
            StatusCode::UPGRADE_REQUIRED,
            serde_json::json!({
                "code": "version_unsupported",
                "message": "Update this interface to open the owning host transcript"
            })
            .to_string(),
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSubscriptionBody {
    #[serde(default, rename = "host_transcript")]
    host_transcript: bool,
    subscription_id: String,
    #[serde(rename = "known_cut")]
    known_cut: Option<codeterm_types::host_transcript::HostTranscriptCut>,
    #[serde(default = "default_follow_tail")]
    follow_tail: bool,
    #[serde(default)]
    event_stream_id: Option<String>,
    #[serde(default)]
    chat_tab_generation: Option<u64>,
    #[serde(default)]
    chat_tabs: Option<Vec<String>>,
}

/// Subscribe first, then read the owning source's page or revision changes.
pub async fn chat_raw_start(
    AxumState(state): AxumState<AppState>,
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatSubscriptionBody>,
) -> Result<axum::response::Response, (StatusCode, String)> {
    use axum::response::IntoResponse;
    require_host_transcript(body.host_transcript)?;
    let caller = caller.map(|extension| extension.0);
    let ChatSubscriptionBody {
        host_transcript: _,
        subscription_id,
        known_cut,
        follow_tail,
        event_stream_id,
        chat_tab_generation,
        chat_tabs,
    } = body;
    super::chat_interest::apply_from_chat_start(
        caller.as_ref(),
        event_stream_id.as_deref(),
        &tab_id,
        chat_tab_generation,
        chat_tabs,
    );
    let slot =
        crate::request_bound::RequestSlot::acquire_when_available(format!("chat-start:{tab_id}"))
            .await
            .map_err(|(status, error)| (status, error.0.to_string()))?;
    let admitted = host_reader::try_admit_read(&state.svc).map_err(read_failure)?;
    let svc = state.svc.clone();
    let queued = std::time::Instant::now();
    let payload = tokio::task::spawn_blocking(move || {
        admitted.run(|| {
            let _slot = slot;
            let queue_us = queued.elapsed().as_micros();
            let result = commands::chat_start_host_core(
                &svc,
                tab_id,
                subscription_id,
                known_cut,
                follow_tail,
            );
            log::debug!(
                "[chat_start.route] queue_us={} total_us={} ok={}",
                queue_us,
                queued.elapsed().as_micros(),
                result.is_ok()
            );
            serde_json::to_vec(&result?).map_err(|error| error.to_string())
        })
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(read_failure)?;
    Ok((
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        payload,
    )
        .into_response())
}

pub async fn chat_raw_stop(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatSubscriptionBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    state.svc.chat_registry.stop(&tab_id, &body.subscription_id);
    Ok(Json(serde_json::json!({"ok": true})))
}

#[derive(Deserialize)]
pub struct ChatBackfillBody {
    #[serde(default)]
    host_transcript: bool,
    before_offset: u64,
    offset_kind: Option<codeterm_service_core::service::tab_chat::results::ChatOffsetKind>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResumeBody {
    #[serde(default, rename = "host_transcript")]
    host_transcript: bool,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(rename = "known_cut")]
    known_cut: Option<codeterm_types::host_transcript::HostTranscriptCut>,
    subscription_id: Option<String>,
    #[serde(default)]
    event_stream_id: Option<String>,
    #[serde(default)]
    chat_tab_generation: Option<u64>,
    #[serde(default)]
    chat_tabs: Option<Vec<String>>,
}

pub async fn chat_raw_resume(
    AxumState(state): AxumState<AppState>,
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatResumeBody>,
) -> Result<
    Json<codeterm_service_core::service::tab_chat::resume::ChatResumeResult>,
    (StatusCode, String),
> {
    require_host_transcript(body.host_transcript)?;
    let caller = caller.map(|extension| extension.0);
    let ChatResumeBody {
        host_transcript: _,
        cursor,
        known_cut,
        subscription_id,
        event_stream_id,
        chat_tab_generation,
        chat_tabs,
    } = body;
    super::chat_interest::apply_from_chat_start(
        caller.as_ref(),
        event_stream_id.as_deref(),
        &tab_id,
        chat_tab_generation,
        chat_tabs,
    );
    let admitted = host_reader::try_admit_read(&state.svc).map_err(read_failure)?;
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        admitted.run(|| {
            let known_cut = known_cut.or_else(|| {
                cursor
                    .as_deref()
                    .and_then(|cursor| serde_json::from_str(cursor).ok())
            });
            commands::chat_resume_host_core(
                &svc,
                &tab_id,
                subscription_id.as_deref(),
                known_cut.as_ref(),
            )
        })
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .map_err(read_failure)?;
    Ok(Json(result))
}

pub async fn chat_raw_backfill(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatBackfillBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    require_host_transcript(body.host_transcript)?;
    let admitted = host_reader::try_admit_read(&state.svc).map_err(read_failure)?;
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        admitted.run(|| {
            let _ = body.offset_kind;
            commands::chat_backfill_host_core(&svc, tab_id, body.before_offset)
                .map(|result| serde_json::to_value(result).unwrap_or_default())
        })
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(read_failure)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
pub struct ChatPageBody {
    #[serde(default)]
    host_transcript: bool,
    epoch: String,
    target: codeterm_types::host_transcript::HostTranscriptTarget,
}

pub async fn chat_raw_page(
    AxumState(state): AxumState<AppState>,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatPageBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    require_host_transcript(body.host_transcript)?;
    let admitted = host_reader::try_admit_read(&state.svc).map_err(read_failure)?;
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        admitted.run(|| {
            commands::chat_page_core(&svc, tab_id, body.epoch, body.target)
                .and_then(|result| serde_json::to_value(result).map_err(|error| error.to_string()))
        })
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .map_err(read_failure)?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests;

//! Web-mirror chat-raw routes: JSONL window attach, stop, backfill, and cursor resume.

use crate::chat_history_routes::remote_page;
use crate::routes::AppState;
use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_commands::commands;
use serde::Deserialize;

fn default_follow_tail() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSubscriptionBody {
    subscription_id: String,
    known_window: Option<codeterm_service_core::service::tab_chat::results::KnownChatWindow>,
    #[serde(default = "default_follow_tail")]
    follow_tail: bool,
    #[serde(default)]
    event_stream_id: Option<String>,
    #[serde(default)]
    chat_tab_generation: Option<u64>,
    #[serde(default)]
    chat_tabs: Option<Vec<String>>,
}

/// Same semantics and result shape as the Tauri `chat_start`: returns the
/// recent raw-JSONL window and installs the per-tab tailer whose deltas
/// arrive as `tab-chat-msg-{id}` over the SSE stream.
pub async fn chat_raw_start(
    AxumState(state): AxumState<AppState>,
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatSubscriptionBody>,
) -> Result<axum::response::Response, (StatusCode, String)> {
    use axum::response::IntoResponse;
    let caller = caller.map(|extension| extension.0);
    let remote = matches!(
        caller.as_ref(),
        Some(crate::auth::CallerIdentity::Peer { .. } | crate::auth::CallerIdentity::Relayed)
    );
    let ChatSubscriptionBody {
        subscription_id,
        known_window,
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
    let svc = state.svc.clone();
    let queued = std::time::Instant::now();
    let payload = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let binding = remote
            .then(|| remote_page::Binding::read(&svc, &tab_id))
            .transpose()?;
        let queue_us = queued.elapsed().as_micros();
        let result = if remote {
            commands::chat_start_core_remote(&svc, tab_id, subscription_id, known_window)
        } else {
            commands::chat_start_core_with_follow(
                &svc,
                tab_id,
                subscription_id,
                known_window,
                follow_tail,
                true,
            )
        };
        log::debug!(
            "[chat_start.route] queue_us={} total_us={} ok={}",
            queue_us,
            queued.elapsed().as_micros(),
            result.is_ok()
        );
        match binding {
            Some(binding) => remote_page::snapshot(binding, result?),
            None => serde_json::to_vec(&result?).map_err(|error| error.to_string()),
        }
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| (StatusCode::CONFLICT, e))?;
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
    before_offset: u64,
    offset_kind: Option<codeterm_service_core::service::tab_chat::results::ChatOffsetKind>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResumeBody {
    cursor: String,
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
    let caller = caller.map(|extension| extension.0);
    let ChatResumeBody {
        cursor,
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
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        codeterm_service_core::service::tab_chat::resume::resume(&svc, &tab_id, &cursor)
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .map_err(|error| (StatusCode::CONFLICT, error))?;
    Ok(Json(result))
}

pub async fn chat_raw_backfill(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatBackfillBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        commands::chat_backfill_core(&svc, tab_id, body.before_offset, body.offset_kind)
            .map(|result| serde_json::to_value(result).unwrap_or_default())
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| (StatusCode::CONFLICT, e))?;
    Ok(Json(result))
}

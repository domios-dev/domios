use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;

use crate::routes::AppState;

#[derive(Deserialize)]
pub struct ChatHistoryBody {
    source: codeterm_service_core::agent::chat_types::ChatHistorySource,
    session_id: String,
    #[serde(default)]
    before_offset: u64,
    /// Opaque `historyPage` cursor of a `backend_log` gap; absent asks for its first page.
    #[serde(default)]
    cursor: Option<String>,
}

/// One older page behind a history gap row; the session must belong to the tab.
pub async fn chat_raw_history(
    State(state): State<AppState>,
    _headers: HeaderMap,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatHistoryBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let svc = state.svc.clone();
    let messages = tokio::task::spawn_blocking(move || {
        use codeterm_service_core::agent::chat_types::ChatHistorySource;
        use codeterm_service_core::service::tab_chat::history_gap;
        use codeterm_service_core::service::tab_chat::session_segments;
        match body.source {
            ChatHistorySource::BackendLog => history_gap::backend_log_page(
                &svc,
                &tab_id,
                &body.session_id,
                body.cursor.as_deref(),
            ),
            source if body.cursor.as_deref() == Some(session_segments::ARCHIVED_VISIT_CURSOR) => {
                session_segments::archived_history_page(
                    &svc,
                    &tab_id,
                    source,
                    &body.session_id,
                    body.before_offset,
                )
            }
            source => {
                history_gap::page(&svc, &tab_id, source, &body.session_id, body.before_offset)
            }
        }
        .map(|messages| serde_json::json!({ "messages": messages }))
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| (StatusCode::CONFLICT, e))?;
    Ok(Json(messages))
}

use axum::{
    extract::{Path, State},
    http::{header::CONTENT_TYPE, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

use crate::routes::AppState;

pub(crate) mod remote_page;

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
    caller: Option<axum::Extension<crate::auth::CallerIdentity>>,
    Path(tab_id): Path<String>,
    Json(body): Json<ChatHistoryBody>,
) -> Result<Response, (StatusCode, String)> {
    let remote = matches!(
        caller.map(|extension| extension.0),
        Some(crate::auth::CallerIdentity::Peer { .. } | crate::auth::CallerIdentity::Relayed)
    );
    let svc = state.svc.clone();
    let payload = tokio::task::spawn_blocking(move || {
        use codeterm_service_core::agent::chat_types::ChatHistorySource;
        use codeterm_service_core::service::tab_chat::history_gap;
        use codeterm_service_core::service::tab_chat::session_segments;
        if body.cursor.as_deref() == Some(remote_page::CURSOR)
            && body.source == ChatHistorySource::ProviderSession
        {
            return remote_page::continuation(&svc, &tab_id, &body.session_id, body.before_offset);
        }
        let staged = remote
            || (body.source != ChatHistorySource::BackendLog
                && body.cursor.as_deref() == Some(session_segments::ARCHIVED_VISIT_CURSOR));
        let binding = staged
            .then(|| remote_page::Binding::read(&svc, &tab_id))
            .transpose()?;
        let messages = match body.source {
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
        }?;
        match binding {
            Some(binding) => remote_page::history(&svc, binding, messages),
            None => serde_json::to_vec(&remote_page::HistoryPage { messages })
                .map_err(|error| error.to_string()),
        }
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| (StatusCode::CONFLICT, e))?;
    Ok(([(CONTENT_TYPE, "application/json")], payload).into_response())
}

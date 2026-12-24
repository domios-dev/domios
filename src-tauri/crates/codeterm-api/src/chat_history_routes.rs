use axum::{
    extract::{Path, State},
    http::{header::CONTENT_TYPE, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use codeterm_service_core::{
    agent::chat_types::{ChatHistorySource, ChatMsg},
    service::{
        tab_chat::{history_gap, session_segments},
        ServiceContext,
    },
};
use serde::{Deserialize, Serialize};

use crate::routes::AppState;

pub(crate) mod remote_page;

#[derive(Clone, Deserialize, Serialize)]
pub struct ChatHistoryBody {
    source: ChatHistorySource,
    session_id: String,
    #[serde(default)]
    before_offset: u64,
    /// Opaque `historyPage` cursor of a `backend_log` gap; absent asks for its first page.
    #[serde(default)]
    cursor: Option<String>,
}

fn read_history_rows(
    svc: &ServiceContext,
    tab: &str,
    body: ChatHistoryBody,
) -> Result<Vec<ChatMsg>, String> {
    match body.source {
        ChatHistorySource::BackendLog => {
            history_gap::backend_log_page(svc, tab, &body.session_id, body.cursor.as_deref())
        }
        source if body.cursor.as_deref() == Some(session_segments::ARCHIVED_VISIT_CURSOR) => {
            session_segments::archived_history_page(
                svc,
                tab,
                source,
                &body.session_id,
                body.before_offset,
            )
        }
        source => history_gap::page(svc, tab, source, &body.session_id, body.before_offset),
    }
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
        if let Some(cursor) = body
            .cursor
            .as_deref()
            .filter(|cursor| remote_page::is_continuation(Some(cursor)))
        {
            if body.source != ChatHistorySource::ProviderSession {
                return Err("Invalid remote chat history source".into());
            }
            return remote_page::continuation(
                &svc,
                &tab_id,
                &body.session_id,
                body.before_offset,
                cursor,
            );
        }
        let bounded = remote
            || (body.source != ChatHistorySource::BackendLog
                && body.cursor.as_deref() == Some(session_segments::ARCHIVED_VISIT_CURSOR));
        let binding = bounded
            .then(|| remote_page::Binding::read(&svc, &tab_id))
            .transpose()?;
        let messages = read_history_rows(&svc, &tab_id, body.clone())?;
        match binding {
            Some(binding) => remote_page::history(binding, body, messages),
            None => serde_json::to_vec(&remote_page::HistoryPage { messages })
                .map_err(|error| error.to_string()),
        }
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| (StatusCode::CONFLICT, e))?;
    Ok(([(CONTENT_TYPE, "application/json")], payload).into_response())
}

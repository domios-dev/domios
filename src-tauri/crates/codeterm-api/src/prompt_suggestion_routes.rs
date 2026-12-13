use crate::routes::{resolve_tab_async, AppState};
#[cfg(debug_assertions)]
use axum::http::{header::HeaderName, HeaderMap, HeaderValue};
use axum::{
    extract::{Path, Query, State as AxumState},
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
pub struct DismissSuggestionQuery {
    #[serde(default)]
    pub turn_key: Option<String>,
}

pub async fn get_suggestion(
    AxumState(state): AxumState<AppState>,
    Path(raw_tab_id): Path<String>,
) -> Result<axum::response::Response, (StatusCode, &'static str)> {
    let tab_id = resolve_tab_async(&state, &raw_tab_id).await?;
    let payload = Json(state.svc.get_prompt_suggestion(&tab_id));
    #[cfg(debug_assertions)]
    {
        let mut headers = HeaderMap::new();
        if let Some(diag) = state.svc.native_prompt_suggestion_diag_header(&tab_id) {
            if let Ok(value) = HeaderValue::from_str(&diag) {
                headers.insert(
                    HeaderName::from_static("x-domios-prompt-suggestion-diag"),
                    value,
                );
            }
        }
        return Ok((headers, payload).into_response());
    }
    #[cfg(not(debug_assertions))]
    Ok(payload.into_response())
}

pub async fn dismiss_suggestion(
    AxumState(state): AxumState<AppState>,
    Path(raw_tab_id): Path<String>,
    Query(query): Query<DismissSuggestionQuery>,
) -> Result<StatusCode, (StatusCode, &'static str)> {
    let tab_id = resolve_tab_async(&state, &raw_tab_id).await?;
    let turn_key = query
        .turn_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    state
        .svc
        .dismiss_prompt_suggestion_for_turn(&tab_id, turn_key);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests;

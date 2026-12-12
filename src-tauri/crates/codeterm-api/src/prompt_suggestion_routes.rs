use crate::routes::{resolve_tab_async, AppState};
use axum::{
    extract::{Path, Query, State as AxumState},
    http::StatusCode,
    Json,
};
use codeterm_service_core::service::prompt_suggestions::PromptSuggestionPayload;
use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
pub struct DismissSuggestionQuery {
    #[serde(default)]
    pub turn_key: Option<String>,
}

pub async fn get_suggestion(
    AxumState(state): AxumState<AppState>,
    Path(raw_tab_id): Path<String>,
) -> Result<Json<PromptSuggestionPayload>, (StatusCode, &'static str)> {
    let tab_id = resolve_tab_async(&state, &raw_tab_id).await?;
    Ok(Json(state.svc.get_prompt_suggestion(&tab_id)))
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

use crate::routes::{resolve_tab_async, AppState};
use axum::{
    extract::{Path, State as AxumState},
    http::StatusCode,
    Json,
};
use codeterm_service_core::service::prompt_suggestions::PromptSuggestionPayload;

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
) -> Result<StatusCode, (StatusCode, &'static str)> {
    let tab_id = resolve_tab_async(&state, &raw_tab_id).await?;
    state.svc.dismiss_prompt_suggestion(&tab_id);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests;

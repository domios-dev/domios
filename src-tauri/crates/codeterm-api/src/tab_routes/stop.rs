use crate::routes::AppState;
use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::service::StopTabError;

fn stop_error_response(error: StopTabError) -> (StatusCode, Json<serde_json::Value>) {
    match error {
        StopTabError::NotFound(message) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "ok": false,
                "error": { "code": "tab_not_found", "message": message }
            })),
        ),
        StopTabError::Refused { code, message } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "ok": false,
                "error": { "code": code, "message": message }
            })),
        ),
        StopTabError::Internal(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "error": { "code": "stop_failed", "message": message }
            })),
        ),
    }
}

pub async fn stop_tab(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(raw_tab_id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let tab_id = crate::routes::resolve_tab_async(&state, &raw_tab_id)
        .await
        .map_err(|(status, message)| {
            (
                status,
                Json(serde_json::json!({
                    "ok": false,
                    "error": { "code": "tab_not_found", "message": message }
                })),
            )
        })?;
    codeterm_service_core::service::stop_execution_stop_agent_turn_typed(
        (*state.svc).clone(),
        tab_id,
    )
    .await
    .map(Json)
    .map_err(stop_error_response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refused_stop_returns_conflict_with_plain_error_never_http_500() {
        let (status, Json(body)) = stop_error_response(StopTabError::Refused {
            code: "stop_refused",
            message: "The agent couldn't stop this turn. Try again in a moment.".into(),
        });
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["ok"], false);
        assert_eq!(body["error"]["code"], "stop_refused");
        assert_eq!(
            body["error"]["message"],
            "The agent couldn't stop this turn. Try again in a moment."
        );
    }
}

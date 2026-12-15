use axum::{
    extract::{Path, State as AxumState},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use codeterm_service_core::service::TabSleepError;

use crate::routes::AppState;

fn map_sleep_error(error: TabSleepError) -> Response {
    let status = match &error {
        TabSleepError::NotFound(_) => StatusCode::NOT_FOUND,
        TabSleepError::Protected(_) | TabSleepError::NotAgent(_) => StatusCode::BAD_REQUEST,
        TabSleepError::AlreadyAsleep(_) | TabSleepError::Busy(_) | TabSleepError::Conflict(_) => {
            StatusCode::CONFLICT
        }
        TabSleepError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let mut payload = serde_json::json!({
        "ok": false,
        "code": error.code(),
        "error": error.message(),
    });
    if let Some(reason) = error.reason_code() {
        payload["reason"] = serde_json::Value::String(reason.to_string());
    }
    (status, Json(payload)).into_response()
}

pub(crate) async fn sleep_tab(
    AxumState(state): AxumState<AppState>,
    Path(raw_tab_id): Path<String>,
) -> Response {
    let tab_id = match crate::routes::resolve_tab_async(&state, &raw_tab_id).await {
        Ok(tab_id) => tab_id,
        Err((status, message)) => {
            let code = if status == StatusCode::NOT_FOUND {
                "tab_not_found"
            } else {
                "internal_error"
            };
            return (
                status,
                Json(serde_json::json!({
                    "ok": false,
                    "code": code,
                    "error": message,
                })),
            )
                .into_response();
        }
    };

    match state.svc.sleep_tab_async(&tab_id).await {
        Ok(outcome) => Json(serde_json::json!({
            "ok": true,
            "tab_id": outcome.tab_id,
            "slept_at_ms": outcome.slept_at_ms,
            "session_id": outcome.session_id,
            "frozen": outcome.frozen,
        }))
        .into_response(),
        Err(error) => map_sleep_error(error),
    }
}

#[cfg(test)]
mod tests;

use crate::routes::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::service::{stop_execution::StopOrigin, StopTabError};

#[derive(Default, serde::Deserialize)]
pub struct StopRequest {
    #[serde(default)]
    agent: bool,
}

/// Clients announce JSON but send Stop without a body; `Option<Json<_>>` refuses that.
fn stop_request(body: &[u8]) -> Result<StopRequest, (StatusCode, Json<serde_json::Value>)> {
    if body.is_empty() {
        return Ok(StopRequest::default());
    }
    serde_json::from_slice(body).map_err(|error| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "error": { "code": "invalid_request", "message": error.to_string() }
            })),
        )
    })
}

fn stop_origin(actor: crate::auth::RequestActor, request: StopRequest) -> StopOrigin {
    match actor {
        crate::auth::RequestActor::Owner | crate::auth::RequestActor::Peer if !request.agent => {
            StopOrigin::Person
        }
        _ => StopOrigin::Agent,
    }
}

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
    headers: HeaderMap,
    Path(raw_tab_id): Path<String>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let actor = crate::auth::RequestActor::authenticate(&state, &headers)
        .map_err(|(status, message)| (status, Json(serde_json::json!({"error": message}))))?;
    let origin = stop_origin(actor, stop_request(&body)?);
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
    codeterm_service_core::service::stop_execution::stop_agent_turn_with_origin(
        (*state.svc).clone(),
        tab_id,
        origin,
    )
    .await
    .map(Json)
    .map_err(stop_error_response)
}

#[cfg(test)]
mod tests;

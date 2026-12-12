use super::routes::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ForkTabRequest {
    #[serde(alias = "cursor_uuid", alias = "upToMessageId", alias = "up_to_message_id")]
    cursor: Option<String>,
    #[serde(alias = "expected_session_id")]
    expected_session_id: Option<String>,
    #[serde(alias = "expected_account_id")]
    expected_account_id: Option<String>,
    #[serde(alias = "expected_launch_profile")]
    expected_launch_profile: Option<String>,
    #[serde(alias = "expected_installation_id")]
    expected_installation_id: Option<String>,
}

pub async fn fork(
    State(state): State<AppState>,
    _headers: HeaderMap,
    Path(tab): Path<String>,
    body: Bytes,
) -> Response {
    let request = if body.iter().all(u8::is_ascii_whitespace) {
        ForkTabRequest::default()
    } else {
        match serde_json::from_slice::<ForkTabRequest>(&body) {
            Ok(parsed) => parsed,
            Err(error) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "ok": false,
                        "error": format!("invalid_fork_request: {error}"),
                    })),
                )
                    .into_response();
            }
        }
    };
    let tab = match crate::routes::resolve_tab_async(&state, &tab).await {
        Ok(tab) => tab,
        Err((status, message)) => return (status, message).into_response(),
    };
    match tokio::task::spawn_blocking(move || {
        state.svc.agent_fork_at_cursor(
            &tab,
            request.cursor.as_deref(),
            request.expected_session_id.as_deref(),
            request.expected_account_id.as_deref(),
            request.expected_launch_profile.as_deref(),
            request.expected_installation_id.as_deref(),
        )
    })
    .await
    {
        Ok(Ok(result)) => Json(result).into_response(),
        Ok(Err(error)) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"ok":false,"error":error})),
        )
            .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error":error.to_string()})),
        )
            .into_response(),
    }
}

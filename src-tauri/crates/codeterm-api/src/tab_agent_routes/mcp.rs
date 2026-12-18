use crate::auth::{authenticated_request, AuthenticatedOrigin, CallerIdentity};
use crate::routes::AppState;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::service::agent_runtime::mcp::{McpRequest, McpServersSnapshot};

fn require_local_owner_mcp_authority(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, String)> {
    match authenticated_request(state, headers)? {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner) => Ok(()),
        _ => Err((
            StatusCode::FORBIDDEN,
            "Live MCP server controls require the local owner".into(),
        )),
    }
}

pub(super) async fn operate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tab): Path<String>,
    Json(request): Json<McpRequest>,
) -> Result<Json<McpServersSnapshot>, (StatusCode, String)> {
    require_local_owner_mcp_authority(&state, &headers)?;
    codeterm_service_core::service::agent_runtime::mcp::operate(&state.svc, &tab, request)
        .await
        .map(Json)
        .map_err(|reason| (StatusCode::CONFLICT, reason))
}

/// Settings edits and one-off checks run for the same authority as the live controls.
pub(super) async fn configure(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tab): Path<String>,
    Json(request): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    require_local_owner_mcp_authority(&state, &headers)?;
    let svc = state.svc.clone();
    tokio::task::spawn_blocking(move || {
        codeterm_service_core::service::agent_runtime::mcp_config::operate(&svc, &tab, request)
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
    .map(Json)
    .map_err(|reason| (StatusCode::CONFLICT, reason))
}

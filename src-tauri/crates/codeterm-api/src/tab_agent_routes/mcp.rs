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

use super::{caller_tab_id, root, run_blocking, RouteResult};
use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use codeterm_service_core::service::workspace_apps::AppSourceRequest;
use serde_json::json;

pub(super) async fn app_source(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Extension(origin): Extension<AuthenticatedOrigin>,
    headers: HeaderMap,
    Json(req): Json<AppSourceRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    if !matches!(&caller, CallerIdentity::Local | CallerIdentity::Tab(_))
        || !root::is_owner_or_local_general_tab(&state.svc, origin, tab_id.as_deref())
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(
                json!({"error":"local_only", "message":"Only the local owner or General agent may change app sources."}),
            ),
        ));
    }
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().source(&svc, None, req)).await
}

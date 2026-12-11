use super::{caller_tab_id, map_error, run_blocking, RouteResult};
use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use codeterm_service_core::service::workspace_apps::{AppSourceActor, AppSourceRequest};
use serde_json::json;

pub(super) async fn app_source(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Extension(origin): Extension<AuthenticatedOrigin>,
    headers: HeaderMap,
    Json(req): Json<AppSourceRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let refusal = || {
        (
            StatusCode::FORBIDDEN,
            Json(
                json!({"error":"local_only", "message":"Only the local owner or current General may access app sources."}),
            ),
        )
    };
    let actor = match (caller, origin, tab_id) {
        (CallerIdentity::Local, AuthenticatedOrigin::Owner, None) => AppSourceActor::local_owner(),
        (CallerIdentity::Tab(caller), AuthenticatedOrigin::Agent, Some(tab_id))
            if caller.tab_id == tab_id =>
        {
            let token = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("Bearer "))
                .filter(|value| !value.is_empty())
                .ok_or_else(refusal)?;
            AppSourceActor::local_general(&state.svc, caller, token.to_owned())
                .map_err(map_error)?
        }
        _ => return Err(refusal()),
    };
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().source(&svc, &actor, req)).await
}

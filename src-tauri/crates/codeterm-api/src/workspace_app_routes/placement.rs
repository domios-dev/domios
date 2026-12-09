use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::HeaderMap,
    Extension, Json,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::workspace_apps::{
        DockWorkspaceAppRequest, PlacementHostKind, PlacementStreamGuard, PlacementStreamOwner,
        PreparedPlacement, SubmitPlacementResultRequest, UndockWorkspaceAppRequest,
        UpdatePlacementHostRequest, WorkspaceAppError, DEFAULT_PLACEMENT_TIMEOUT_MS,
    },
};
use serde_json::json;

use super::errors::{map_error, RouteResult};
use super::{caller_tab_id, focus, parse_optional_json_body};
use crate::{auth::CallerIdentity, routes::AppState};

pub(crate) fn open_stream_for_events(
    state: &AppState,
    caller: Option<&CallerIdentity>,
    tab_id: Option<&str>,
    peer_scope: bool,
) -> Option<PlacementStreamGuard> {
    let owner = match caller {
        Some(CallerIdentity::Local) if tab_id.is_none() => PlacementStreamOwner::Local,
        Some(CallerIdentity::Peer {
            instance_id,
            access_level: AccessLevel::Full,
            ..
        }) if peer_scope => PlacementStreamOwner::Viewer(instance_id.clone()),
        _ => return None,
    };
    Some(state.svc.workspace_apps().open_placement_stream(owner))
}

fn placement_host_kind(caller: &CallerIdentity) -> Result<PlacementHostKind, WorkspaceAppError> {
    match caller {
        CallerIdentity::Local => Ok(PlacementHostKind::Local),
        CallerIdentity::Peer {
            instance_id,
            access_level: AccessLevel::Full,
            ..
        } => Ok(PlacementHostKind::Viewer {
            peer_id: instance_id.clone(),
        }),
        _ => Err(WorkspaceAppError::OwnerOnly(
            "Placement host control requires the owner UI".into(),
        )),
    }
}

pub(super) async fn update_placement_host(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Json(body): Json<UpdatePlacementHostRequest>,
) -> RouteResult {
    let kind = placement_host_kind(&caller).map_err(map_error)?;
    state
        .svc
        .workspace_apps()
        .update_placement_host(body, kind)
        .map_err(map_error)?;
    Ok(Json(json!({ "ok": true })))
}

pub(super) async fn submit_placement_result(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Path(app_id): Path<String>,
    Json(body): Json<SubmitPlacementResultRequest>,
) -> RouteResult {
    let kind = placement_host_kind(&caller).map_err(map_error)?;
    let delivered = state
        .svc
        .workspace_apps()
        .submit_placement_result(&app_id, kind, body)
        .map_err(map_error)?;
    Ok(Json(json!({ "ok": true, "delivered": delivered })))
}

async fn finish_placement(state: &AppState, prepared: PreparedPlacement) -> RouteResult {
    let response = state
        .svc
        .workspace_apps()
        .execute_placement(
            &state.svc,
            prepared,
            Duration::from_millis(DEFAULT_PLACEMENT_TIMEOUT_MS),
        )
        .await
        .map_err(map_error)?;
    serde_json::to_value(response)
        .map(Json)
        .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))
}

pub(super) async fn dock_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    body: Bytes,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let req: DockWorkspaceAppRequest = parse_optional_json_body(body)?;
    let svc = state.svc.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        svc.workspace_apps()
            .prepare_dock(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
    .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))?
    .map_err(map_error)?;
    finish_placement(&state, prepared).await
}

pub(super) async fn undock_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    body: Bytes,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let req: UndockWorkspaceAppRequest = parse_optional_json_body(body)?;
    let svc = state.svc.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        svc.workspace_apps()
            .prepare_undock(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
    .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))?
    .map_err(map_error)?;
    finish_placement(&state, prepared).await
}

pub(super) async fn focus_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    if !focus::should_focus_app(&caller, tab_id.as_deref(), focus::AppOpenVerb::Focus) {
        return Err(map_error(WorkspaceAppError::Forbidden(
            "Caller is not permitted to focus workspace apps".into(),
        )));
    }
    let svc = state.svc.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        svc.workspace_apps()
            .prepare_focus(&svc, tab_id.as_deref(), &app_id)
    })
    .await
    .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))?
    .map_err(map_error)?;
    finish_placement(&state, prepared).await
}

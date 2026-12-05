use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::workspace_apps::canvas_boards::{
        error_to_response, parse_if_match_revision, ApplyOpsRequest, CanvasBoardError,
        CanvasBoardsService, ClaimRegionRequest, CreateBoardRequest, LayoutRequest,
        ListBoardsFilter, PlaceRegionRequest,
    },
};
use serde_json::json;

use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/canvas/boards", get(list_boards).post(create_board))
        .route(
            "/api/canvas/boards/{id}",
            get(get_board).delete(delete_board),
        )
        .route("/api/canvas/boards/{id}/regions/claim", post(claim_region))
        .route("/api/canvas/boards/{id}/ops", post(apply_ops))
        .route("/api/canvas/boards/{id}/layout", post(apply_layout))
        .route("/api/canvas/boards/{id}/regions/place", post(place_region))
        .route("/api/canvas/boards/{id}/export", get(export_board))
        .route_layer(middleware::from_fn(local_or_owner_mesh_only))
}

fn is_mesh_owner(request: &Request) -> bool {
    matches!(
        (
            request.extensions().get::<CallerIdentity>(),
            request.extensions().get::<AuthenticatedOrigin>()
        ),
        (
            Some(CallerIdentity::Peer {
                access_level: AccessLevel::Full,
                ..
            }),
            Some(AuthenticatedOrigin::Owner)
        )
    ) && !request.headers().contains_key("x-codeterm-tab-id")
}

async fn local_or_owner_mesh_only(request: Request, next: Next) -> Response {
    let direct_local = matches!(
        (
            request.extensions().get::<CallerIdentity>(),
            request.extensions().get::<AuthenticatedOrigin>()
        ),
        (
            Some(CallerIdentity::Local),
            Some(AuthenticatedOrigin::Owner)
        ) | (
            Some(CallerIdentity::Tab(_)),
            Some(AuthenticatedOrigin::Agent)
        )
    );
    if !direct_local && !is_mesh_owner(&request) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "local_only",
                "message": "Canvas boards require a local caller or paired owner Mesh session"
            })),
        )
            .into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// Derives authenticated tab identity strictly from `CallerIdentity::Tab`; never trusts headers.
fn authenticated_tab_id(caller: &CallerIdentity) -> Result<Option<String>, CanvasBoardError> {
    match caller {
        CallerIdentity::Tab(tab) => Ok(Some(tab.tab_id.clone())),
        CallerIdentity::Local => Ok(None),
        CallerIdentity::Peer {
            access_level: AccessLevel::Full,
            ..
        } => Ok(None),
        _ => Err(CanvasBoardError::Forbidden(
            "Canvas boards require a local caller or paired owner Mesh session".into(),
        )),
    }
}

async fn create_board(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Json(req): Json<CreateBoardRequest>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards().create_board(&svc, &resolved, req)
    })
    .await;
    match result {
        Ok(Ok(env)) => (StatusCode::CREATED, Json(env)).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn list_boards(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Query(filter): Query<ListBoardsFilter>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards().list_boards(&svc, &resolved, &filter)
    })
    .await;
    match result {
        Ok(Ok(boards)) => Json(json!({ "boards": boards })).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn get_board(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Path(id): Path<String>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards().get_board(&svc, &resolved, &id, None)
    })
    .await;
    match result {
        Ok(Ok(env)) => Json(env).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn delete_board(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Path(id): Path<String>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards().delete_board(&svc, &resolved, &id, None)
    })
    .await;
    match result {
        Ok(Ok(())) => Json(json!({ "deleted": true })).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn claim_region(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ClaimRegionRequest>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let if_match = match parse_if_match_revision(&headers) {
        Ok(rev) => rev,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards()
            .claim_region(&svc, &resolved, &id, None, if_match, req)
    })
    .await;
    match result {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn apply_ops(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ApplyOpsRequest>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let if_match = match parse_if_match_revision(&headers) {
        Ok(rev) => rev,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards()
            .apply_ops(&svc, &resolved, &id, None, if_match, req)
    })
    .await;
    match result {
        Ok(Ok(env)) => Json(env).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn apply_layout(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LayoutRequest>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let if_match = match parse_if_match_revision(&headers) {
        Ok(rev) => rev,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    match tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards()
            .apply_layout(&svc, &resolved, &id, None, if_match, req)
    })
    .await
    {
        Ok(Ok(response)) => Json(response).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn place_region(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<PlaceRegionRequest>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let if_match = match parse_if_match_revision(&headers) {
        Ok(rev) => rev,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    match tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards()
            .place_region(&svc, &resolved, &id, None, if_match, req)
    })
    .await
    {
        Ok(Ok(response)) => Json(response).into_response(),
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

async fn export_board(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    Path(id): Path<String>,
) -> Response {
    let tab_id = match authenticated_tab_id(&caller) {
        Ok(id) => id,
        Err(err) => return error_to_response(err),
    };
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        let resolved = CanvasBoardsService::resolve_caller(&svc, tab_id.as_deref())?;
        svc.canvas_boards().export_board(&svc, &resolved, &id, None)
    })
    .await;
    match result {
        Ok(Ok(raw)) => {
            let mut resp = Response::new(Body::from(raw));
            *resp.status_mut() = StatusCode::OK;
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            resp
        }
        Ok(Err(err)) => error_to_response(err),
        Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
    }
}

#[cfg(test)]
mod tests;

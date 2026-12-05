use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};
use serde_json::{json, Value};
use tokio::sync::broadcast;
use url::form_urlencoded;

use super::super::types::AppScope;
use super::{
    media, parse_if_match_revision, storage, ApplyOpsRequest, CanvasBoardError, CanvasCaller,
    ClaimRegionRequest, CreateBoardRequest, LayoutRequest, PlaceRegionRequest,
};
use crate::service::ServiceContext;

const MAX_API_BODY_BYTES: usize = 512 * 1024;

pub fn error_to_response(error: CanvasBoardError) -> Response {
    let (status, body) = match error {
        CanvasBoardError::Layout(error) => (
            StatusCode::BAD_REQUEST,
            json!({ "error": error.code, "message": error.message, "positions": error.positions, "item_ids": error.item_ids }),
        ),
        CanvasBoardError::BadRequest(message) => (
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid_request", "message": message }),
        ),
        CanvasBoardError::NotFound(message) => (
            StatusCode::NOT_FOUND,
            json!({ "error": "not_found", "message": message }),
        ),
        CanvasBoardError::Forbidden(message) => (
            StatusCode::FORBIDDEN,
            json!({ "error": "forbidden", "message": message }),
        ),
        CanvasBoardError::RegionOwnedByAnotherTab {
            owner_tab_id,
            owner_label,
            message,
        } => (
            StatusCode::FORBIDDEN,
            json!({
                "error": "region_owned_by_another_tab",
                "owner_tab_id": owner_tab_id,
                "owner_label": owner_label,
                "message": message,
            }),
        ),
        CanvasBoardError::RevisionConflict {
            current_revision,
            board,
            message,
        } => (
            StatusCode::CONFLICT,
            json!({
                "error": "revision_conflict",
                "current_revision": current_revision,
                "board": board,
                "message": message,
            }),
        ),
        CanvasBoardError::AlreadyExists(message) => (
            StatusCode::CONFLICT,
            json!({ "error": "board_already_exists", "message": message }),
        ),
        CanvasBoardError::OldFormat(message) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "error": "old_format", "message": message }),
        ),
        CanvasBoardError::Internal(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "internal_error", "message": message }),
        ),
    };
    let mut resp = (status, Json(body)).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn json_ok(value: Value) -> Response {
    let mut resp = Json(value).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    query.and_then(|q| {
        form_urlencoded::parse(q.as_bytes())
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    })
}

/// Isolated-origin handler shared by `/apps/<app_id>/api/...` (local app server) and
/// `/api/apps/<app_id>/content/api/...` (Owner Mesh). Always executes as `CanvasCaller::Owner`
/// confined to the canvas app instance's `scope`.
pub async fn handle_app_api_request(
    svc: Arc<ServiceContext>,
    scope: AppScope,
    api_subpath: &str,
    query: Option<&str>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let trimmed = api_subpath.trim_matches('/');
    let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();

    match (method.clone(), parts.as_slice()) {
        (Method::GET, ["boards"]) => {
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone
                    .canvas_boards()
                    .list_boards_for_scope(&svc_clone, &scope_clone)
            })
            .await
            {
                Ok(Ok(boards)) => json_ok(json!({ "boards": boards })),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::GET, ["board-list-events"]) => {
            let mut rx = svc.canvas_boards().subscribe_list(&scope);
            let stream = async_stream::stream! {
                loop {
                    match rx.recv().await {
                        Ok(()) => yield Ok::<_, Infallible>(Event::default().event("boards").data("changed")),
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            };
            Sse::new(stream)
                .keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
                .into_response()
        }
        (Method::POST, ["boards"]) => {
            let Ok(bytes) = to_bytes(body, MAX_API_BODY_BYTES).await else {
                return error_to_response(CanvasBoardError::BadRequest("Body too large".into()));
            };
            let mut req: CreateBoardRequest = if bytes.is_empty() {
                CreateBoardRequest::default()
            } else {
                match serde_json::from_slice(&bytes) {
                    Ok(v) => v,
                    Err(e) => {
                        return error_to_response(CanvasBoardError::BadRequest(format!(
                            "Invalid JSON: {e}"
                        )));
                    }
                }
            };
            req.scope = Some(scope.clone());
            let svc_clone = Arc::clone(&svc);
            match tokio::task::spawn_blocking(move || {
                svc_clone
                    .canvas_boards()
                    .create_board(&svc_clone, &CanvasCaller::Owner, req)
            })
            .await
            {
                Ok(Ok(env)) => json_ok(json!(env)),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::GET, ["boards", board_id]) => {
            let id = (*board_id).to_string();
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone.canvas_boards().get_board(
                    &svc_clone,
                    &CanvasCaller::Owner,
                    &id,
                    Some(&scope_clone),
                )
            })
            .await
            {
                Ok(Ok(env)) => json_ok(json!(env)),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::POST, ["boards", board_id, "ops"]) => {
            let if_match = match parse_if_match_revision(&headers) {
                Ok(v) => v,
                Err(err) => return error_to_response(err),
            };
            let Ok(bytes) = to_bytes(body, MAX_API_BODY_BYTES).await else {
                return error_to_response(CanvasBoardError::BadRequest("Body too large".into()));
            };
            let req: ApplyOpsRequest = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => {
                    return error_to_response(CanvasBoardError::BadRequest(format!(
                        "Invalid ops JSON: {e}"
                    )));
                }
            };
            let id = (*board_id).to_string();
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone.canvas_boards().apply_ops(
                    &svc_clone,
                    &CanvasCaller::Owner,
                    &id,
                    Some(&scope_clone),
                    if_match,
                    req,
                )
            })
            .await
            {
                Ok(Ok(env)) => json_ok(json!(env)),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::POST, ["boards", board_id, "regions", "claim"]) => {
            let if_match = match parse_if_match_revision(&headers) {
                Ok(v) => v,
                Err(err) => return error_to_response(err),
            };
            let Ok(bytes) = to_bytes(body, MAX_API_BODY_BYTES).await else {
                return error_to_response(CanvasBoardError::BadRequest("Body too large".into()));
            };
            let req: ClaimRegionRequest = if bytes.is_empty() {
                ClaimRegionRequest {
                    id: None,
                    name: None,
                    x: None,
                    y: None,
                    w: None,
                    h: None,
                    color: None,
                    expected_revision: None,
                }
            } else {
                match serde_json::from_slice(&bytes) {
                    Ok(v) => v,
                    Err(e) => {
                        return error_to_response(CanvasBoardError::BadRequest(format!(
                            "Invalid claim JSON: {e}"
                        )));
                    }
                }
            };
            let id = (*board_id).to_string();
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone.canvas_boards().claim_region(
                    &svc_clone,
                    &CanvasCaller::Owner,
                    &id,
                    Some(&scope_clone),
                    if_match,
                    req,
                )
            })
            .await
            {
                Ok(Ok(res)) => json_ok(json!(res)),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::POST, ["boards", board_id, "layout"]) => {
            let if_match = match parse_if_match_revision(&headers) {
                Ok(v) => v,
                Err(err) => return error_to_response(err),
            };
            let Ok(bytes) = to_bytes(body, MAX_API_BODY_BYTES).await else {
                return error_to_response(CanvasBoardError::BadRequest("Body too large".into()));
            };
            let req: LayoutRequest = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => {
                    return error_to_response(CanvasBoardError::BadRequest(format!(
                        "Invalid layout JSON: {e}"
                    )))
                }
            };
            let id = (*board_id).to_string();
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone.canvas_boards().apply_layout(
                    &svc_clone,
                    &CanvasCaller::Owner,
                    &id,
                    Some(&scope_clone),
                    if_match,
                    req,
                )
            })
            .await
            {
                Ok(Ok(response)) => json_ok(json!(response)),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::POST, ["boards", board_id, "regions", "place"]) => {
            let if_match = match parse_if_match_revision(&headers) {
                Ok(v) => v,
                Err(err) => return error_to_response(err),
            };
            let Ok(bytes) = to_bytes(body, MAX_API_BODY_BYTES).await else {
                return error_to_response(CanvasBoardError::BadRequest("Body too large".into()));
            };
            let req: PlaceRegionRequest = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => {
                    return error_to_response(CanvasBoardError::BadRequest(format!(
                        "Invalid placement JSON: {e}"
                    )))
                }
            };
            let id = (*board_id).to_string();
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone.canvas_boards().place_region(
                    &svc_clone,
                    &CanvasCaller::Owner,
                    &id,
                    Some(&scope_clone),
                    if_match,
                    req,
                )
            })
            .await
            {
                Ok(Ok(response)) => json_ok(json!(response)),
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::GET, ["boards", board_id, "export"]) => {
            let id = (*board_id).to_string();
            let svc_clone = Arc::clone(&svc);
            let scope_clone = scope.clone();
            match tokio::task::spawn_blocking(move || {
                svc_clone.canvas_boards().export_board(
                    &svc_clone,
                    &CanvasCaller::Owner,
                    &id,
                    Some(&scope_clone),
                )
            })
            .await
            {
                Ok(Ok(raw)) => {
                    let mut resp = Response::new(Body::from(raw));
                    *resp.status_mut() = StatusCode::OK;
                    resp.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json; charset=utf-8"),
                    );
                    resp.headers_mut()
                        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                    resp
                }
                Ok(Err(err)) => error_to_response(err),
                Err(err) => error_to_response(CanvasBoardError::Internal(err.to_string())),
            }
        }
        (Method::GET, ["boards", board_id, "events"]) => {
            let id = (*board_id).to_string();
            if storage::validate_board_id(&id).is_err() {
                return error_to_response(CanvasBoardError::BadRequest("Invalid board id".into()));
            }
            let mut rx = svc.canvas_boards().subscribe(&scope, &id);
            let stream = async_stream::stream! {
                loop {
                    match rx.recv().await {
                        Ok(update) => {
                            if let Ok(payload) = serde_json::to_string(&update) {
                                yield Ok::<_, Infallible>(Event::default().event("board").data(payload));
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            };
            let mut resp = Sse::new(stream)
                .keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
                .into_response();
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp.headers_mut()
                .insert("x-accel-buffering", HeaderValue::from_static("no"));
            resp
        }
        (Method::GET, ["boards", board_id, "artifact"]) => {
            let Some(path) = query_param(query, "path") else {
                return error_to_response(CanvasBoardError::BadRequest("Missing path".into()));
            };
            let kind = query_param(query, "kind").unwrap_or_else(|| "document".into());
            media::serve_board_artifact(svc, scope, (*board_id).to_string(), path, kind).await
        }
        (Method::GET, ["boards", board_id, "html"]) => {
            let Some(path) = query_param(query, "path") else {
                return error_to_response(CanvasBoardError::BadRequest("Missing path".into()));
            };
            media::serve_board_html(svc, scope, (*board_id).to_string(), path).await
        }
        (Method::GET | Method::HEAD, ["boards", board_id, "media"]) => {
            let Some(path) = query_param(query, "path") else {
                return error_to_response(CanvasBoardError::BadRequest("Missing path".into()));
            };
            media::serve_board_media(svc, scope, (*board_id).to_string(), path, method, headers)
                .await
        }
        _ => error_to_response(CanvasBoardError::NotFound(
            "Canvas API route not found".into(),
        )),
    }
}

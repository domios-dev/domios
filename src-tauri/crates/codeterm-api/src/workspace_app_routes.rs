use std::path::PathBuf;

use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response as AxumResponse},
    routing::{any, delete, get, post},
    Extension, Json, Router,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::workspace_apps::{
        app_server, BindWorkspaceAppRequest, InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest,
        ListAppsFilter, OpenWorkspaceAppRequest, PostWorkspaceAppBody, SaveWorkspaceAppRequest,
        SetWorkspaceAppHandlesRequest, UninstallWorkspaceAppRequest, UpdateWorkspaceAppStateBody,
        WorkspaceAppError, WorkspaceAppSource,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
    secrets_routes,
};

type Refusal = (StatusCode, Json<Value>);
type RouteResult = Result<Json<Value>, Refusal>;

pub(crate) fn app_secrets_proxy_router(state: AppState) -> Router {
    Router::new()
        .route("/status", get(secrets_routes::status))
        .route("/unlock", post(secrets_routes::unlock))
        .route("/lock", post(secrets_routes::lock))
        .route("/logout", post(secrets_routes::logout))
        .route("/auto-unlock", post(secrets_routes::auto_unlock))
        .route("/sync", post(secrets_routes::sync))
        .route(
            "/items",
            get(secrets_routes::list_items).post(secrets_routes::save_item),
        )
        .route(
            "/items/{name}",
            get(secrets_routes::get_item_metadata).delete(secrets_routes::delete_item),
        )
        .route("/items/{name}/value", post(secrets_routes::reveal_value))
        .route("/organizations", get(secrets_routes::organizations))
        .route("/collections", get(secrets_routes::collections))
        .with_state(state)
}

pub(crate) fn router() -> Router<AppState> {
    let local_owner_routes = Router::new()
        .route("/api/apps/local-origin", get(local_origin))
        .route_layer(middleware::from_fn(local_owner_only));

    let owner_routes = Router::new()
        .route("/api/apps/{app_id}/bind", post(bind_app))
        .route("/api/apps/saved/{slug}", delete(delete_saved_app_by_slug))
        .route(
            "/api/apps/saved/{workspace_id}/{slug}",
            delete(delete_saved_app),
        )
        .route(
            "/api/workspaces/{workspace_id}/apps/{slug}",
            delete(delete_saved_app),
        )
        .route("/api/apps/{app_id}/content", any(app_content_entry))
        .route("/api/apps/{app_id}/content/", any(app_content_entry))
        .route(
            "/api/apps/{app_id}/content/{*rel_path}",
            any(app_content_asset),
        )
        .route_layer(middleware::from_fn(owner_only));

    Router::new()
        .merge(local_owner_routes)
        .merge(owner_routes)
        .route("/api/apps", get(list_apps))
        .route("/api/apps/open", post(open_app))
        .route("/api/apps/launch", post(launch_app))
        .route("/api/apps/install", post(install_app))
        .route("/api/apps/uninstall", post(uninstall_app))
        .route("/api/apps/{app_id}/save", post(save_app))
        .route("/api/apps/{app_id}/handles", post(set_app_handles))
        .route("/api/apps/{app_id}/post", post(post_app_message))
        .route(
            "/api/apps/{app_id}/state",
            get(get_app_state).post(update_app_state),
        )
        .route("/api/apps/{app_id}/backend-logs", get(get_backend_logs))
        .route("/api/apps/{app_id}/reload", post(reload_app))
        .route("/api/apps/{app_id}", delete(close_app))
        .route_layer(middleware::from_fn(local_or_owner_mesh_only))
}

fn is_local_owner(request: &Request) -> bool {
    matches!(
        (
            request.extensions().get::<CallerIdentity>(),
            request.extensions().get::<AuthenticatedOrigin>()
        ),
        (
            Some(CallerIdentity::Local),
            Some(AuthenticatedOrigin::Owner)
        )
    ) && !request.headers().contains_key("x-codeterm-tab-id")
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

async fn local_or_owner_mesh_only(request: Request, next: Next) -> AxumResponse {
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
                "message": "Workspace apps require a local caller or paired owner Mesh session"
            })),
        )
            .into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn local_owner_only(request: Request, next: Next) -> AxumResponse {
    if !is_local_owner(&request) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "local_owner_only",
                "message": "This workspace app operation requires the local owner UI"
            })),
        )
            .into_response();
    }
    next.run(request).await
}

async fn owner_only(request: Request, next: Next) -> AxumResponse {
    if !is_local_owner(&request) && !is_mesh_owner(&request) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "owner_only",
                "message": "This workspace app operation requires the owner UI"
            })),
        )
            .into_response();
    }
    next.run(request).await
}

fn caller_tab_id(caller: &CallerIdentity, headers: &HeaderMap) -> Result<Option<String>, Refusal> {
    match caller {
        CallerIdentity::Tab(tab) => Ok(Some(tab.tab_id.clone())),
        CallerIdentity::Local => Ok(headers
            .get("x-codeterm-tab-id")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)),
        CallerIdentity::Peer {
            access_level: AccessLevel::Full,
            ..
        } if !headers.contains_key("x-codeterm-tab-id") => Ok(None),
        _ => Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "local_only",
                "message": "Workspace apps require a local caller or paired owner Mesh session"
            })),
        )),
    }
}

fn map_error(error: WorkspaceAppError) -> Refusal {
    match error {
        WorkspaceAppError::AppAlreadyRunning {
            app_id,
            controller_tab_id,
            controller_tab_title,
        } => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "app_already_running",
                "app_id": app_id,
                "controller_tab_id": controller_tab_id,
                "controller_tab_title": controller_tab_title,
            })),
        ),
        WorkspaceAppError::ControlledByAnotherTab {
            controller_tab_id,
            controller_tab_title,
        } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_controlled_by_another_tab",
                "controller_tab_id": controller_tab_id,
                "controller_tab_title": controller_tab_title,
            })),
        ),
        WorkspaceAppError::AppBundledWithTeam {
            bundled_by_team,
            message,
        } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_bundled_with_team",
                "bundled_by_team": bundled_by_team,
                "message": message,
            })),
        ),
        WorkspaceAppError::AppBundledWithPlugin {
            bundled_by_plugin,
            message,
        } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_bundled_with_plugin",
                "bundled_by_plugin": bundled_by_plugin,
                "message": message,
            })),
        ),
        WorkspaceAppError::OwnerOnly(message) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "owner_only", "message": message })),
        ),
        WorkspaceAppError::Forbidden(message) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden", "message": message })),
        ),
        WorkspaceAppError::NotFound(message) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "not_found", "message": message })),
        ),
        WorkspaceAppError::BadRequest(message) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request", "message": message })),
        ),
        WorkspaceAppError::BackendStartFailed(message) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "backend_start_failed", "message": message })),
        ),
        WorkspaceAppError::Internal(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "internal_error", "message": message })),
        ),
    }
}

async fn run_blocking<T: Serialize + Send + 'static>(
    work: impl FnOnce() -> Result<T, WorkspaceAppError> + Send + 'static,
) -> RouteResult {
    let value = tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))?
        .map_err(map_error)?;
    serde_json::to_value(value)
        .map(Json)
        .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))
}

#[derive(Deserialize)]
struct ListAppsQuery {
    workspace_id: Option<String>,
    scope: Option<String>,
    team_id: Option<String>,
    tab_id: Option<String>,
}

async fn list_apps(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Query(query): Query<ListAppsQuery>,
) -> RouteResult {
    let _tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let filter = ListAppsFilter {
        workspace_id: query.workspace_id,
        scope: query.scope,
        team_id: query.team_id,
        tab_id: query.tab_id,
    };
    run_blocking(move || svc.workspace_apps().list(&svc, &filter)).await
}

async fn open_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<OpenWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let api_port = state.api_port;
    run_blocking(move || {
        svc.workspace_apps()
            .open(&svc, tab_id.as_deref(), req, api_port)
    })
    .await
}

async fn launch_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<LaunchWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let api_port = state.api_port;
    run_blocking(move || {
        svc.workspace_apps()
            .launch(&svc, tab_id.as_deref(), req, api_port)
    })
    .await
}

async fn install_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<InstallWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().install(&svc, tab_id.as_deref(), req)).await
}

async fn uninstall_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<UninstallWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().uninstall(&svc, tab_id.as_deref(), req)).await
}

async fn save_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(req): Json<SaveWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .save(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
}

async fn bind_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(req): Json<BindWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .bind(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
}

async fn set_app_handles(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(req): Json<SetWorkspaceAppHandlesRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .set_handles(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
}

async fn post_app_message(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(body): Json<PostWorkspaceAppBody>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        let (handle, payload) = body.into_parts();
        let id = svc.workspace_apps().post_message(
            &svc,
            tab_id.as_deref(),
            &app_id,
            handle.as_deref(),
            payload,
        )?;
        Ok(json!({ "ok": true, "app_id": id }))
    })
    .await
}

async fn update_app_state(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(body): Json<UpdateWorkspaceAppStateBody>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .update_state(&svc, tab_id.as_deref(), &app_id, body.into_state())
    })
    .await
}

async fn get_app_state(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .get_state(&svc, tab_id.as_deref(), &app_id)
    })
    .await
}

#[derive(Deserialize)]
struct BackendLogsQuery {
    tail: Option<usize>,
}

async fn get_backend_logs(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Query(query): Query<BackendLogsQuery>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let tail = query.tail.unwrap_or(100).clamp(1, 200);
    run_blocking(move || {
        svc.workspace_apps()
            .backend_logs_for_caller(&svc, tab_id.as_deref(), &app_id, tail)
    })
    .await
}

async fn reload_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .reload(&svc, tab_id.as_deref(), &app_id)
    })
    .await
}

async fn close_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        let id = svc
            .workspace_apps()
            .close(&svc, tab_id.as_deref(), &app_id)?;
        Ok(json!({ "ok": true, "app_id": id }))
    })
    .await
}

async fn delete_saved_app_by_slug(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(slug): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .delete_saved(&svc, tab_id.as_deref(), None, &slug)?;
        Ok(json!({ "ok": true, "slug": slug }))
    })
    .await
}

async fn delete_saved_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path((workspace_id, slug)): Path<(String, String)>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .delete_saved(&svc, tab_id.as_deref(), Some(&workspace_id), &slug)?;
        Ok(json!({ "ok": true, "workspace_id": workspace_id, "slug": slug }))
    })
    .await
}

async fn local_origin(State(state): State<AppState>) -> RouteResult {
    let svc = state.svc.clone();
    let mesh = state.mesh.clone();
    run_blocking(move || {
        let origin = svc
            .workspace_apps()
            .ensure_server_origin(&svc, Some(mesh))?;
        Ok(json!({ "origin": origin }))
    })
    .await
}

async fn app_content_entry(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> AxumResponse {
    serve_app_content(&state, &app_id, None, method, uri, headers, body).await
}

async fn app_content_asset(
    State(state): State<AppState>,
    Path((app_id, rel_path)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> AxumResponse {
    serve_app_content(&state, &app_id, Some(rel_path), method, uri, headers, body).await
}

async fn serve_app_content(
    state: &AppState,
    app_id: &str,
    rel_path: Option<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> AxumResponse {
    let Some((source, backend_target)) = state.svc.workspace_apps().resolve_content_target(app_id)
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "not_found",
                "message": format!("App '{app_id}' not found")
            })),
        )
            .into_response();
    };
    if let Some(rel) = rel_path.as_deref().filter(|p| !p.is_empty()) {
        if app_server::strip_secrets_proxy_path(rel).is_some() {
            if !state
                .svc
                .workspace_apps()
                .is_secrets_proxy_allowed(&state.svc, app_id)
            {
                return app_server::secrets_forbidden_response();
            }
            return app_server::forward_secrets_request(
                app_secrets_proxy_router(state.clone()),
                rel,
                &uri,
                true,
                method,
                headers,
                body,
            )
            .await;
        }
    }
    match source {
        WorkspaceAppSource::Dir { path, entry } => {
            if let (Some(rel), Some((port, mount))) = (
                rel_path.as_deref().filter(|p| !p.is_empty()),
                backend_target,
            ) {
                if app_server::matches_backend_mount(rel, &mount) {
                    return app_server::proxy_managed_backend(
                        port,
                        Some(rel),
                        uri.query(),
                        method,
                        headers,
                        body,
                        false,
                    )
                    .await;
                }
            }
            if method != Method::GET && method != Method::HEAD {
                return (StatusCode::METHOD_NOT_ALLOWED, "Method not allowed").into_response();
            }
            let target = rel_path.filter(|p| !p.is_empty()).unwrap_or(entry);
            app_server::serve_dir_content(PathBuf::from(path), target, method, headers).await
        }
        WorkspaceAppSource::Backend => {
            let Some((port, _)) = backend_target else {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({
                        "error": "backend_unavailable",
                        "message": "Managed app backend is not running"
                    })),
                )
                    .into_response();
            };
            app_server::proxy_managed_backend(
                port,
                rel_path.as_deref().filter(|p| !p.is_empty()),
                uri.query(),
                method,
                headers,
                body,
                true,
            )
            .await
        }
        WorkspaceAppSource::Url { url } => {
            let forbidden = state
                .svc
                .workspace_apps()
                .forbidden_ports(&state.svc, state.api_port);
            app_server::proxy_local_url_content(
                &url,
                rel_path.as_deref(),
                uri.query(),
                &forbidden,
                method,
                headers,
            )
            .await
        }
    }
}

#[cfg(test)]
mod scope_tests;
#[cfg(test)]
mod secrets_proxy_tests;
#[cfg(test)]
mod tests;

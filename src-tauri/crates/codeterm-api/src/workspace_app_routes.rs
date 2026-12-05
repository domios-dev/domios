use std::path::PathBuf;

use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response as AxumResponse},
    routing::{any, delete, get, post},
    Extension, Json, Router,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::workspace_apps::{
        app_server, AppSourceRequest, AskWorkspaceAppRequest, BindWorkspaceAppRequest,
        DockWorkspaceAppRequest, DropError, ForkWorkspaceAppRequest, InspectAppQuery,
        InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter, OpenAppLinkRequest,
        OpenWorkspaceAppRequest, PostWorkspaceAppBody, RevealPathError, SaveWorkspaceAppRequest,
        SetWorkspaceAppOpenHandlesRequest, SubmitInspectResultRequest, UndockWorkspaceAppRequest,
        UnforkWorkspaceAppRequest, UninstallWorkspaceAppRequest, UpdateInspectFrameRequest,
        UpdateWorkspaceAppStateBody, WorkspaceAppError, WorkspaceAppSource,
        DOMAPP_MAX_UPLOAD_BODY_BYTES, MAX_INSPECT_RESULT_BODY_BYTES,
    },
};

mod browser_runtime;
mod domapp;
pub(crate) mod root;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    auth::{AuthenticatedOrigin, CallerIdentity},
    routes::AppState,
};

type Refusal = (StatusCode, Json<Value>);
type RouteResult = Result<Json<Value>, Refusal>;

pub(crate) fn router() -> Router<AppState> {
    let local_owner_routes = Router::new()
        .route("/api/apps/local-origin", get(local_origin))
        .route("/api/apps/{app_id}/reveal-path", post(reveal_app_path))
        .route("/api/apps/{app_id}/drop-files", post(drop_app_files))
        .route(
            "/api/apps/{app_id}/inspect-frame",
            post(update_inspect_frame),
        )
        .route(
            "/api/apps/{app_id}/inspect-result",
            post(submit_inspect_result).layer(DefaultBodyLimit::max(MAX_INSPECT_RESULT_BODY_BYTES)),
        )
        .route_layer(middleware::from_fn(local_owner_only));

    let owner_routes = Router::new()
        .route("/api/browser/runtime", get(browser_runtime::get))
        .route("/api/browser/runtime/choice", post(browser_runtime::choice))
        .route(
            "/api/browser/runtime/install",
            post(browser_runtime::install),
        )
        .route(
            "/api/browser/runtime/install/cancel",
            post(browser_runtime::cancel),
        )
        .route(
            "/api/browser/runtime/recheck",
            post(browser_runtime::recheck),
        )
        .route(
            "/api/apps/{app_id}/runtime/install",
            post(install_app_runtime),
        )
        .route(
            "/api/apps/root/previous",
            delete(root::delete_previous_apps_root),
        )
        .route("/api/apps/{app_id}/ask", post(ask_app))
        .route("/api/apps/{app_id}/bind", post(bind_app))
        .route("/api/apps/unfork", post(unfork_app))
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
        .route(
            "/api/apps/root",
            get(root::get_apps_root).post(root::set_apps_root),
        )
        .route("/api/apps/saved/{slug}/docs", get(get_saved_app_docs))
        .route("/api/apps/saved/{slug}/embeds", get(get_saved_app_embeds))
        .route("/api/apps/open", post(open_app))
        .route("/api/apps/launch", post(launch_app))
        .route("/api/apps/open-link", post(open_app_link))
        .route("/api/apps/fork", post(fork_app))
        .route("/api/apps/source", post(app_source))
        .route("/api/apps/export", post(domapp::export_app))
        .route(
            "/api/apps/saved/{slug}/export",
            get(domapp::download_export),
        )
        .route(
            "/api/apps/import/preview",
            post(domapp::preview_import).layer(DefaultBodyLimit::max(DOMAPP_MAX_UPLOAD_BODY_BYTES)),
        )
        .route(
            "/api/apps/import",
            post(domapp::confirm_import).layer(DefaultBodyLimit::max(DOMAPP_MAX_UPLOAD_BODY_BYTES)),
        )
        .route("/api/apps/install", post(install_app))
        .route("/api/apps/uninstall", post(uninstall_app))
        .route("/api/apps/{app_id}/save", post(save_app))
        .route("/api/apps/{app_id}/handles", post(set_app_handles))
        .route("/api/apps/{app_id}/post", post(post_app_message))
        .route(
            "/api/apps/{app_id}/state",
            get(get_app_state).post(update_app_state),
        )
        .route("/api/apps/{app_id}/inspect", get(inspect_app))
        .route("/api/apps/{app_id}/backend-logs", get(get_backend_logs))
        .route("/api/apps/{app_id}/reload", post(reload_app))
        .route(
            "/api/apps/{app_id}/runtime/recheck",
            post(recheck_app_runtime),
        )
        .route("/api/apps/{app_id}/dock", post(dock_app))
        .route("/api/apps/{app_id}/undock", post(undock_app))
        .route("/api/apps/{app_id}/focus", post(focus_app))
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
        WorkspaceAppError::AppIsCore { slug, message } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "app_is_core",
                "slug": slug,
                "message": message,
            })),
        ),
        WorkspaceAppError::AppNotAvailable {
            slug,
            install_hint,
            message,
        } => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "ok": false,
                "error": "app_not_available",
                "slug": slug,
                "install_hint": install_hint,
                "message": message,
            })),
        ),
        WorkspaceAppError::ConsentRequired { reasons, message } => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "consent_required",
                "reasons": reasons,
                "message": message,
            })),
        ),
        WorkspaceAppError::InvalidPackage(message) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "invalid_package", "message": message })),
        ),
        WorkspaceAppError::PayloadTooLarge(message) => (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "payload_too_large", "message": message })),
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
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let filter = ListAppsFilter {
        workspace_id: query.workspace_id,
        scope: query.scope,
        team_id: query.team_id,
        tab_id: query.tab_id,
    };
    run_blocking(move || {
        svc.workspace_apps()
            .list_for_caller(&svc, tab_id.as_deref(), &filter)
    })
    .await
}

#[derive(Deserialize)]
struct LaunchAppBody {
    #[serde(flatten)]
    request: LaunchWorkspaceAppRequest,
    #[serde(default)]
    reveal: bool,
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
        let instance = svc
            .workspace_apps()
            .open(&svc, tab_id.as_deref(), req, api_port)?;
        codeterm_service_core::service::workspace_apps::deep_link::emit_app_focus(&svc, &instance);
        Ok(instance)
    })
    .await
}

async fn launch_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(body): Json<LaunchAppBody>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let api_port = state.api_port;
    run_blocking(move || {
        let instance =
            svc.workspace_apps()
                .launch(&svc, tab_id.as_deref(), body.request, api_port)?;
        if body.reveal {
            codeterm_service_core::service::workspace_apps::deep_link::emit_app_focus(
                &svc, &instance,
            );
        }
        Ok(instance)
    })
    .await
}

async fn open_app_link(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<OpenAppLinkRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let api_port = state.api_port;
    run_blocking(move || {
        svc.workspace_apps()
            .open_link(&svc, tab_id.as_deref(), req, api_port)
    })
    .await
}

async fn get_saved_app_docs(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(slug): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .read_app_docs(&svc, tab_id.as_deref(), &slug)
    })
    .await
}

async fn get_saved_app_embeds(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(slug): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .read_app_embeds(&svc, tab_id.as_deref(), &slug)
    })
    .await
}

async fn app_source(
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

async fn fork_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<ForkWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    let api_port = state.api_port;
    run_blocking(move || {
        svc.workspace_apps()
            .fork(&svc, tab_id.as_deref(), req, api_port)
    })
    .await
}

async fn unfork_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Json(req): Json<UnforkWorkspaceAppRequest>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().unfork(&svc, tab_id.as_deref(), req)).await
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

async fn ask_app(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    Json(req): Json<AskWorkspaceAppRequest>,
) -> RouteResult {
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().ask(&svc, &app_id, req)).await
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
    Json(req): Json<SetWorkspaceAppOpenHandlesRequest>,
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

async fn inspect_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Query(query): Query<InspectAppQuery>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    state
        .svc
        .workspace_apps()
        .inspect(&state.svc, tab_id.as_deref(), &app_id, query)
        .await
        .map(Json)
        .map_err(map_error)
}

async fn update_inspect_frame(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    Json(body): Json<UpdateInspectFrameRequest>,
) -> RouteResult {
    state
        .svc
        .workspace_apps()
        .update_inspect_frame(&app_id, body)
        .map_err(map_error)?;
    Ok(Json(json!({ "ok": true })))
}

async fn submit_inspect_result(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    Json(body): Json<SubmitInspectResultRequest>,
) -> RouteResult {
    let delivered = state
        .svc
        .workspace_apps()
        .submit_inspect_result(&app_id, body)
        .map_err(map_error)?;
    Ok(Json(json!({ "ok": true, "delivered": delivered })))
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

#[derive(Deserialize)]
struct InstallRuntimeBody {
    runtime: String,
}

async fn install_app_runtime(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    Json(body): Json<InstallRuntimeBody>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .install_runtime(&svc, tab_id.as_deref(), &app_id, &body.runtime)
    })
    .await
}

async fn recheck_app_runtime(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .recheck_runtime(&svc, tab_id.as_deref(), &app_id)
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

fn parse_optional_json_body<T: serde::de::DeserializeOwned + Default>(
    body: Bytes,
) -> Result<T, Refusal> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    serde_json::from_slice(&body).map_err(|err| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "invalid_request",
                "message": format!("Invalid request body: {err}"),
            })),
        )
    })
}

async fn dock_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    body: Bytes,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let req: DockWorkspaceAppRequest = parse_optional_json_body(body)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .dock(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
}

async fn undock_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
    body: Bytes,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let req: UndockWorkspaceAppRequest = parse_optional_json_body(body)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .undock(&svc, tab_id.as_deref(), &app_id, req)
    })
    .await
}

async fn focus_app(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Path(app_id): Path<String>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || svc.workspace_apps().focus(&svc, tab_id.as_deref(), &app_id)).await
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

#[derive(Deserialize)]
struct RevealAppPathBody {
    path: String,
}

async fn reveal_app_path(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    Json(body): Json<RevealAppPathBody>,
) -> RouteResult {
    let svc = state.svc.clone();
    let result = tokio::task::spawn_blocking(move || {
        svc.workspace_apps()
            .resolve_reveal_path(&svc, &app_id, &body.path)
    })
    .await
    .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))?;

    match result {
        Ok(resolved) => Ok(Json(json!({
            "ok": true,
            "path": resolved.to_string_lossy().into_owned(),
        }))),
        Err(err) => {
            let status = match &err {
                RevealPathError::InvalidPath(_) => StatusCode::BAD_REQUEST,
                RevealPathError::OutsideRoots(_) => StatusCode::FORBIDDEN,
                RevealPathError::NotFound(_) => StatusCode::NOT_FOUND,
            };
            Err((
                status,
                Json(json!({
                    "ok": false,
                    "error": err.code(),
                    "message": err.message(),
                })),
            ))
        }
    }
}

#[derive(Deserialize)]
struct DropAppFilesBody {
    paths: Vec<String>,
    #[serde(default)]
    drop_id: Option<String>,
    #[serde(default)]
    max_bytes: Option<u64>,
}

async fn drop_app_files(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    Json(body): Json<DropAppFilesBody>,
) -> RouteResult {
    let svc = state.svc.clone();
    let drop_id = body
        .drop_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("drop_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
    let sources: Vec<PathBuf> = body.paths.into_iter().map(PathBuf::from).collect();
    let max_bytes = body.max_bytes;
    let drop_id_for_task = drop_id.clone();

    let result = tokio::task::spawn_blocking(move || {
        svc.workspace_apps().import_dropped_files(
            &svc,
            &app_id,
            &sources,
            &drop_id_for_task,
            max_bytes,
        )
    })
    .await
    .map_err(|e| map_error(WorkspaceAppError::Internal(e.to_string())))?;

    match result {
        Ok(files) => Ok(Json(json!({
            "ok": true,
            "drop_id": drop_id,
            "files": files,
        }))),
        Err(err) => {
            let status = match &err {
                DropError::AppNotFound(_) => StatusCode::NOT_FOUND,
                DropError::SizeCapExceeded { .. } => StatusCode::PAYLOAD_TOO_LARGE,
                DropError::EmptyDrop
                | DropError::TooManyFiles { .. }
                | DropError::DirectoryNotAllowed { .. }
                | DropError::InvalidSource { .. } => StatusCode::BAD_REQUEST,
                DropError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
            };
            let mut payload = json!({
                "ok": false,
                "drop_id": drop_id,
                "error": err.code(),
                "message": err.message(),
            });
            if let DropError::SizeCapExceeded {
                total_bytes,
                max_bytes,
            } = err
            {
                payload["total_bytes"] = json!(total_bytes);
                payload["max_bytes"] = json!(max_bytes);
            }
            Err((status, Json(payload)))
        }
    }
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
    let Some((source, backend_target, upstream)) =
        state.svc.workspace_apps().resolve_content_target(app_id)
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
    let core_backend = codeterm_service_core::service::workspace_apps::core_apps::core_backend_slug(
        &source,
        upstream.as_deref(),
    );
    if core_backend
        == Some(
            codeterm_service_core::service::workspace_apps::canvas_boards::storage::CANVAS_APP_SLUG,
        )
    {
        if let Some(subpath) = rel_path
            .as_deref()
            .map(|p| p.trim_start_matches('/'))
            .and_then(|p| p.strip_prefix("api/"))
        {
            let Some(scope) = state.svc.workspace_apps().resolve_content_scope(app_id) else {
                return (StatusCode::NOT_FOUND, "App not found").into_response();
            };
            return codeterm_service_core::service::workspace_apps::canvas_boards::handle_app_api_request(
                state.svc.clone(), scope, subpath, uri.query(), method, headers, body,
            ).await;
        }
    }
    match source {
        WorkspaceAppSource::Dir { path, entry } => {
            if let Some(rel) = rel_path.as_deref().filter(|p| !p.is_empty()) {
                match backend_target {
                    Some(app_server::BackendProxyTarget::Running { port, mount })
                        if app_server::matches_backend_mount(rel, &mount) =>
                    {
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
                    Some(app_server::BackendProxyTarget::Unavailable { mount, error })
                        if app_server::matches_backend_mount(rel, &mount) =>
                    {
                        return app_server::backend_unavailable_response(error.as_deref());
                    }
                    _ => {}
                }
            }
            if method != Method::GET && method != Method::HEAD {
                return (StatusCode::METHOD_NOT_ALLOWED, "Method not allowed").into_response();
            }
            match rel_path.filter(|p| !p.is_empty()) {
                Some(target) => {
                    app_server::serve_dir_content_or_entry(
                        PathBuf::from(path),
                        target,
                        entry,
                        method,
                        headers,
                    )
                    .await
                }
                None => {
                    app_server::serve_dir_content(PathBuf::from(path), entry, method, headers).await
                }
            }
        }
        WorkspaceAppSource::Backend => match backend_target {
            Some(app_server::BackendProxyTarget::Running { port, .. }) => {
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
            Some(app_server::BackendProxyTarget::Unavailable { error, .. }) => {
                app_server::backend_unavailable_response(error.as_deref())
            }
            None => app_server::backend_unavailable_response(None),
        },
        WorkspaceAppSource::Url { url, .. } => {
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
        WorkspaceAppSource::Builtin { id } => {
            app_server::serve_builtin_content(&id, rel_path.as_deref(), method)
        }
        WorkspaceAppSource::Core { slug, entry } => {
            app_server::serve_core_content(&slug, &entry, rel_path.as_deref(), method)
        }
        WorkspaceAppSource::Surface { .. } => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "invalid_request",
                "message": "Native surface apps do not serve iframe content"
            })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod ask_tests;
#[cfg(test)]
mod domapp_tests;
#[cfg(test)]
mod scope_tests;
#[cfg(test)]
mod tests;

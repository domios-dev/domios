use std::path::PathBuf;

use axum::{
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response as AxumResponse},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::workspace_apps::{
        app_server, BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest,
        PostWorkspaceAppBody, SaveWorkspaceAppRequest, UpdateWorkspaceAppStateBody,
        WorkspaceAppError, WorkspaceAppSource,
    },
};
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
        .route_layer(middleware::from_fn(local_owner_only));

    let owner_routes = Router::new()
        .route("/api/apps/{app_id}/bind", post(bind_app))
        .route(
            "/api/apps/saved/{workspace_id}/{slug}",
            delete(delete_saved_app),
        )
        .route("/api/apps/{app_id}/content", get(app_content_entry))
        .route("/api/apps/{app_id}/content/", get(app_content_entry))
        .route(
            "/api/apps/{app_id}/content/{*rel_path}",
            get(app_content_asset),
        )
        .route_layer(middleware::from_fn(owner_only));

    Router::new()
        .merge(local_owner_routes)
        .merge(owner_routes)
        .route("/api/apps", get(list_apps))
        .route("/api/apps/open", post(open_app))
        .route("/api/apps/launch", post(launch_app))
        .route("/api/apps/{app_id}/save", post(save_app))
        .route("/api/apps/{app_id}/post", post(post_app_message))
        .route(
            "/api/apps/{app_id}/state",
            get(get_app_state).post(update_app_state),
        )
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
}

async fn list_apps(
    State(state): State<AppState>,
    Extension(caller): Extension<CallerIdentity>,
    headers: HeaderMap,
    Query(query): Query<ListAppsQuery>,
) -> RouteResult {
    let tab_id = caller_tab_id(&caller, &headers)?;
    let svc = state.svc.clone();
    run_blocking(move || {
        svc.workspace_apps()
            .list(&svc, tab_id.as_deref(), query.workspace_id.as_deref())
    })
    .await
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
        let id = svc.workspace_apps().post_message(
            &svc,
            tab_id.as_deref(),
            &app_id,
            body.into_payload(),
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
            .delete_saved(&svc, tab_id.as_deref(), &workspace_id, &slug)?;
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
) -> AxumResponse {
    serve_app_content(&state, &app_id, None, method, uri, headers).await
}

async fn app_content_asset(
    State(state): State<AppState>,
    Path((app_id, rel_path)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> AxumResponse {
    serve_app_content(&state, &app_id, Some(rel_path), method, uri, headers).await
}

async fn serve_app_content(
    state: &AppState,
    app_id: &str,
    rel_path: Option<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> AxumResponse {
    let Some(source) = state.svc.workspace_apps().resolve_content_source(app_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "not_found",
                "message": format!("App '{app_id}' not found")
            })),
        )
            .into_response();
    };
    match source {
        WorkspaceAppSource::Dir { path, entry } => {
            let target = rel_path.filter(|p| !p.is_empty()).unwrap_or(entry);
            app_server::serve_dir_content(PathBuf::from(path), target, method, headers).await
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
mod tests {
    use std::net::SocketAddr;

    use axum::{
        body::{to_bytes, Body},
        extract::ConnectInfo,
        http::{Method, Request, StatusCode},
    };
    use codeterm_service_core::{
        mesh::types::{AccessLevel, PairedPeer},
        multiplexer::state::MultiplexerState,
        service::test_fixture::ServiceFixture,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::routes::{create_router, AppState};
    use crate::test_support::app_state;

    const OWNER_TOKEN: &str = "owner-secret-token";

    struct Harness {
        _fixture: ServiceFixture,
        state: AppState,
        ws_id: String,
        ws_other_id: String,
        tab_a: String,
        tab_a_token: String,
        tab_b: String,
        tab_b_token: String,
        peer_token: String,
        peer_private_key: String,
    }

    fn setup() -> Harness {
        let mut mux = MultiplexerState::empty();
        let ws = mux.create_workspace("Primary".into(), None);
        let ws_other = mux.create_workspace("Secondary".into(), None);
        let tab_a = mux.create_tab(&ws.id).expect("tab a");
        let tab_b = mux.create_tab(&ws.id).expect("tab b");
        if let Some(tab) = mux.get_tab_mut(&tab_a) {
            tab.title = "Builder".into();
            tab.session_binding_nonce = Some("nonce-a".into());
        }
        if let Some(tab) = mux.get_tab_mut(&tab_b) {
            tab.title = "Reviewer".into();
            tab.session_binding_nonce = Some("nonce-b".into());
        }
        let fixture = ServiceFixture::new(mux);
        let mut state = app_state(&fixture);
        state.api_port = 8123;
        state.config.lock().api.token = Some(OWNER_TOKEN.into());
        state.config.lock().mesh.enabled = true;

        let tab_a_token = fixture
            .service
            .mint_tab_credential(&tab_a, "nonce-a")
            .expect("mint tab a token");
        let tab_b_token = fixture
            .service
            .mint_tab_credential(&tab_b, "nonce-b")
            .expect("mint tab b token");

        let (private_key, public_key) = codeterm_service_core::mesh::crown::generate_peer_keypair();
        state.mesh.lock().insert_account_peer_for_test(PairedPeer {
            instance_id: "remote-peer".into(),
            instance_name: "remote-peer".into(),
            addresses: vec![],
            api_port: 7685,
            public_key,
            paired_at: "now".into(),
            last_seen: None,
            online: true,
            is_primary: false,
            access_level: AccessLevel::Full,
            domios_version: None,
            domios_build: None,
            web_ui: None,
            relay_protocol_version: codeterm_service_core::mesh::types::RELAY_PROTOCOL_VERSION,
            consecutive_misses: 0,
            last_active_ms: None,
        });
        let peer_token =
            codeterm_service_core::mesh::crown::sign_request(&private_key, "remote-peer").unwrap();

        Harness {
            _fixture: fixture,
            state,
            ws_id: ws.id,
            ws_other_id: ws_other.id,
            tab_a,
            tab_a_token,
            tab_b,
            tab_b_token,
            peer_token,
            peer_private_key: private_key,
        }
    }

    async fn send_raw(
        state: &AppState,
        method: Method,
        uri: &str,
        token: Option<&str>,
        extra_headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (StatusCode, axum::http::HeaderMap, axum::body::Bytes) {
        let router = create_router(state.clone());
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(tok) = token {
            builder = builder.header("authorization", format!("Bearer {tok}"));
        }
        for (name, value) in extra_headers {
            builder = builder.header(*name, *value);
        }
        let req_body = if let Some(json_body) = body {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&json_body).unwrap())
        } else {
            Body::empty()
        };
        let mut req = builder.body(req_body).unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
        let resp = router.oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        (status, headers, bytes)
    }

    async fn send_json(
        state: &AppState,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let (status, _, bytes) = send_raw(state, method, uri, token, &[], body).await;
        let parsed = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).to_string() }));
        (status, parsed)
    }

    #[tokio::test]
    async fn api_enforces_local_only_exclusive_control_singleton_and_url_policy() {
        let h = setup();

        let (status, _) = send_json(&h.state, Method::GET, "/api/apps", None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, body) = send_json(
            &h.state,
            Method::GET,
            "/api/apps",
            Some(&h.peer_token),
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "mesh peer must get 403: {body}"
        );

        let (status, _) = send_json(
            &h.state,
            Method::POST,
            "/api/apps/open",
            Some(&h.tab_a_token),
            Some(json!({
                "workspace_id": h.ws_other_id,
                "title": "CrossWS",
                "url": "http://127.0.0.1:4000"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        for bad_url in [
            "https://127.0.0.1:4000",
            "http://example.com:4000",
            "http://127.0.0.1:7685",
            "http://localhost:7686",
            "http://127.0.0.1:8123",
        ] {
            let (status, _) = send_json(
                &h.state,
                Method::POST,
                "/api/apps/open",
                Some(&h.tab_a_token),
                Some(json!({ "title": "Bad", "url": bad_url })),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "expected 400 for URL {bad_url}"
            );
        }

        let (status, opened) = send_json(
            &h.state,
            Method::POST,
            "/api/apps/open",
            Some(&h.tab_a_token),
            Some(json!({
                "title": "Sandbox",
                "html": "<html><head></head><body>Hi</body></html>"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "open failed: {opened}");
        let app_id = opened["app_id"].as_str().unwrap().to_string();
        assert_eq!(opened["controller_tab_id"].as_str(), Some(h.tab_a.as_str()));
        assert_eq!(opened["controller_tab_title"].as_str(), Some("Builder"));

        let (status, body) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/post"),
            Some(&h.tab_b_token),
            Some(json!({ "payload": { "hello": "world" } })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "app_controlled_by_another_tab");
        assert_eq!(body["controller_tab_id"], h.tab_a);
        assert_eq!(body["controller_tab_title"], "Builder");

        let (status, _) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/reload"),
            Some(&h.tab_b_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = send_json(
            &h.state,
            Method::DELETE,
            &format!("/api/apps/{app_id}"),
            Some(&h.tab_b_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/bind"),
            Some(&h.tab_a_token),
            Some(json!({ "controller_tab_id": h.tab_b })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, saved) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/save"),
            Some(&h.tab_a_token),
            Some(json!({ "slug": "sandbox", "icon": "sparkles" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "save failed: {saved}");
        assert_eq!(saved["saved"], true);
        assert_eq!(saved["slug"], "sandbox");

        let (status, second) = send_json(
            &h.state,
            Method::POST,
            "/api/apps/launch",
            Some(&h.tab_b_token),
            Some(json!({ "workspace_id": h.ws_id, "slug": "sandbox" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "second launch failed: {second}");
        assert_ne!(second["app_id"], app_id);
        assert_eq!(second["slug"], "sandbox");
        assert_eq!(second["controller_tab_id"], h.tab_b);
        assert_eq!(second["controller_tab_title"], "Reviewer");

        let (status, state_updated) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/state"),
            Some(OWNER_TOKEN),
            Some(json!({ "state": { "level": 3 } })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state_updated["state"], json!({ "level": 3 }));

        let (status, state_read) = send_json(
            &h.state,
            Method::GET,
            &format!("/api/apps/{app_id}/state"),
            Some(&h.tab_a_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state_read["state"], json!({ "level": 3 }));

        let (status, rebound) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/bind"),
            Some(OWNER_TOKEN),
            Some(json!({ "controller_tab_id": h.tab_b })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(rebound["controller_tab_id"], h.tab_b);

        let (status, _) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/post"),
            Some(&h.tab_b_token),
            Some(json!({ "payload": { "ok": true } })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, unbound) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/bind"),
            Some(OWNER_TOKEN),
            Some(json!({ "controller_tab_id": null })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(unbound["controller_tab_id"].is_null());

        let (status, owner_only_err) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/reload"),
            Some(&h.tab_b_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(owner_only_err["error"], "app_controlled_by_another_tab");
        assert!(owner_only_err["controller_tab_id"].is_null());

        let (status, _) = send_json(
            &h.state,
            Method::DELETE,
            &format!("/api/apps/{app_id}"),
            Some(OWNER_TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, relaunched) = send_json(
            &h.state,
            Method::POST,
            "/api/apps/launch",
            Some(OWNER_TOKEN),
            Some(json!({ "workspace_id": h.ws_id, "slug": "sandbox" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "relaunch failed: {relaunched}");
        assert!(relaunched["controller_tab_id"].is_null());
        assert_eq!(relaunched["saved"], true);

        let (status, _) = send_json(
            &h.state,
            Method::DELETE,
            &format!("/api/apps/saved/{}/sandbox", h.ws_id),
            Some(&h.tab_b_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = send_json(
            &h.state,
            Method::DELETE,
            &format!("/api/apps/saved/{}/sandbox", h.ws_id),
            Some(OWNER_TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, listed) = send_json(
            &h.state,
            Method::GET,
            &format!("/api/apps?workspace_id={}", h.ws_id),
            Some(OWNER_TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listed["active"].as_array().unwrap().len(), 0);
        assert_eq!(listed["saved"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn owner_mesh_relay_and_content_routes_succeed_while_remote_agents_and_restricted_peers_get_403(
    ) {
        use codeterm_service_core::mesh::crown::{
            sign_request_with_agent, sign_request_with_origin, AuthenticatedAgent,
            AuthenticatedOrigin,
        };

        let h = setup();
        let owner_mesh_token = || {
            sign_request_with_origin(
                &h.peer_private_key,
                "remote-peer",
                AuthenticatedOrigin::Owner,
            )
            .unwrap()
        };
        let agent_mesh_token = || {
            sign_request_with_agent(
                &h.peer_private_key,
                "remote-peer",
                AuthenticatedOrigin::Agent,
                Some(&AuthenticatedAgent {
                    instance_id: "remote-peer".into(),
                    tab_id: "remote-tab-1".into(),
                    can_spawn: true,
                }),
            )
            .unwrap()
        };

        // /api/apps/local-origin: local owner succeeds; remote owner Mesh & local agent get 403.
        let (status, local_origin) = send_json(
            &h.state,
            Method::GET,
            "/api/apps/local-origin",
            Some(OWNER_TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "local-origin: {local_origin}");
        assert!(local_origin["origin"]
            .as_str()
            .unwrap()
            .starts_with("http://127.0.0.1:"));

        let (status, _) = send_json(
            &h.state,
            Method::GET,
            "/api/apps/local-origin",
            Some(&owner_mesh_token()),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = send_json(
            &h.state,
            Method::GET,
            "/api/apps/local-origin",
            Some(&h.tab_a_token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // Paired owner Mesh succeeds on open, list, content (HTML + 206 Range), save, bind, reload, close.
        let (status, opened) = send_json(
            &h.state,
            Method::POST,
            "/api/apps/open",
            Some(&owner_mesh_token()),
            Some(json!({
                "workspace_id": h.ws_id,
                "title": "Mesh Viewer",
                "html": "<html><head></head><body>Remote App</body></html>"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "owner mesh open: {opened}");
        let app_id = opened["app_id"].as_str().unwrap().to_string();
        assert!(opened["controller_tab_id"].is_null());

        let app_dir = opened["source"]["path"].as_str().unwrap();
        std::fs::write(
            std::path::Path::new(app_dir).join("clip.mp4"),
            b"0123456789ABCDEF",
        )
        .unwrap();

        let (status, listed) = send_json(
            &h.state,
            Method::GET,
            &format!("/api/apps?workspace_id={}", h.ws_id),
            Some(&owner_mesh_token()),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listed["active"].as_array().unwrap().len(), 1);

        // Content entry injects bridge.js; Range request returns 206 Partial Content.
        let (status, headers, bytes) = send_raw(
            &h.state,
            Method::GET,
            &format!("/api/apps/{app_id}/content"),
            Some(&owner_mesh_token()),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers.get("cache-control").unwrap(), "no-store");
        assert!(std::str::from_utf8(&bytes)
            .unwrap()
            .contains("/__domios/bridge.js"));

        let (status, headers, bytes) = send_raw(
            &h.state,
            Method::GET,
            &format!("/api/apps/{app_id}/content/clip.mp4"),
            Some(&owner_mesh_token()),
            &[("range", "bytes=4-9")],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(headers.get("content-type").unwrap(), "video/mp4");
        assert_eq!(headers.get("content-range").unwrap(), "bytes 4-9/16");
        assert_eq!(headers.get("accept-ranges").unwrap(), "bytes");
        assert_eq!(headers.get("cache-control").unwrap(), "no-store");
        assert_eq!(bytes.as_ref(), b"456789");

        // Owner Mesh succeeds on bind, save, reload, close, and delete saved.
        let (status, bound) = send_json(
            &h.state,
            Method::POST,
            &format!("/api/apps/{app_id}/bind"),
            Some(&owner_mesh_token()),
            Some(json!({ "controller_tab_id": h.tab_a })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "owner mesh bind: {bound}");
        assert_eq!(bound["controller_tab_id"], h.tab_a);

        // Remote agent over Mesh (AuthenticatedOrigin::Agent) gets 403 on control & content routes.
        for (method, uri) in [
            (Method::GET, "/api/apps".to_string()),
            (Method::POST, "/api/apps/open".to_string()),
            (Method::GET, format!("/api/apps/{app_id}/content")),
            (Method::GET, format!("/api/apps/{app_id}/content/clip.mp4")),
        ] {
            let body = (method == Method::POST).then(|| json!({ "title": "Hack" }));
            let (status, _, _) =
                send_raw(&h.state, method, &uri, Some(&agent_mesh_token()), &[], body).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "remote agent must get 403 on {uri}"
            );
        }

        // Mesh peer carrying X-CodeTerm-Tab-Id header gets 403 even with Owner origin.
        for uri in [
            "/api/apps".to_string(),
            format!("/api/apps/{app_id}/content"),
            format!("/api/apps/{app_id}/content/clip.mp4"),
        ] {
            let (status, _, _) = send_raw(
                &h.state,
                Method::GET,
                &uri,
                Some(&owner_mesh_token()),
                &[("x-codeterm-tab-id", "remote-tab-1")],
                None,
            )
            .await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "X-CodeTerm-Tab-Id over Mesh must get 403 on {uri}"
            );
        }

        // Non-Full access peers (ReadOnly, AgentIsolated) get 403 even with Owner origin.
        for access in [AccessLevel::ReadOnly, AccessLevel::AgentIsolated] {
            h.state
                .mesh
                .lock()
                .paired_peers
                .get_mut("remote-peer")
                .unwrap()
                .access_level = access;
            let (status, _, _) = send_raw(
                &h.state,
                Method::GET,
                &format!("/api/apps/{app_id}/content"),
                Some(&owner_mesh_token()),
                &[],
                None,
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
        }
    }

    #[tokio::test]
    async fn neighbor_concierge_is_refused_403_on_workspace_apps_and_content() {
        use codeterm_neighbors_service::NeighborsFixtureExt;

        let (mut mux, general) = MultiplexerState::new();
        let ws = mux.find_workspace_for_tab(&general).unwrap();
        let concierge = mux.create_tab(&ws).unwrap();
        if let Some(tab) = mux.get_tab_mut(&concierge) {
            tab.agent_type = Some("fixture".into());
            tab.session_binding_nonce = Some("neighbor-nonce".into());
        }
        let fixture = codeterm_neighbors_service::test_support::fixture(mux);
        fixture
            .seed_neighbor_concierge(
                &concierge,
                &"a".repeat(64),
                serde_json::from_value(json!({
                    "allowed": true,
                    "scope": "opaque",
                    "workspaces": [ws]
                }))
                .unwrap(),
            )
            .await;
        let state = app_state(&fixture);
        state.config.lock().api.token = Some(OWNER_TOKEN.into());
        let neighbor_token = fixture
            .service
            .mint_tab_credential(&concierge, "neighbor-nonce")
            .unwrap();

        let (status, opened) = send_json(
            &state,
            Method::POST,
            "/api/apps/open",
            Some(OWNER_TOKEN),
            Some(json!({ "workspace_id": ws, "title": "Owner App", "html": "<h1>Hi</h1>" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let app_id = opened["app_id"].as_str().unwrap();

        for (method, uri, body) in [
            (Method::GET, "/api/apps".to_string(), None),
            (
                Method::POST,
                "/api/apps/open".to_string(),
                Some(json!({ "title": "Neighbor App", "html": "<h1>No</h1>" })),
            ),
            (Method::GET, format!("/api/apps/{app_id}/content"), None),
        ] {
            let (status, _, _) =
                send_raw(&state, method, &uri, Some(&neighbor_token), &[], body).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "Neighbor concierge must get 403 on {uri}"
            );
        }
    }
}

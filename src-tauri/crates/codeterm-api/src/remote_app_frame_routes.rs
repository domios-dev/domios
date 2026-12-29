//! Ticketed remote frame endpoints for Workspace Apps (`/app-frames/<ticket>/...`).
//!
//! When the Domios web client runs on another device (Tailnet IP or HTTPS front such as
//! `tailscale serve`), loopback app origins (`http://app-<hash>.localhost:<port>`) are
//! unreachable. The local owner mints a short-lived opaque ticket bound to one app (local or
//! paired Mesh peer), its caller identity, and the remote-access epoch. Every `/app-frames/`
//! response is strictly isolated via CSP `sandbox` (without `allow-same-origin`) and
//! `frame-ancestors 'self'`, strips inbound cookies/auth and outbound cookie/CSP/CORS headers,
//! and allows CORS only for `Origin: null` on these ticketed paths.

use std::borrow::Cow;

use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::any,
    Json, Router,
};
use codeterm_service_core::service::workspace_apps::{
    app_server::{self, AppHostOrigins, BackendProxyTarget, MAX_HTML_INJECT_BYTES},
    remote_frames::{
        is_valid_ticket, ActiveRemoteFrame, RemoteFrameError, RemoteFrameOwner, RemoteFrameTarget,
    },
    types::WorkspaceAppSource,
    validation::validate_path_segment,
};
use serde::Deserialize;
use serde_json::json;

use crate::routes::AppState;

mod ws;

const REMOTE_FRAME_CSP: &str = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals; frame-ancestors 'self'";
const EXPOSE_HEADERS: &str =
    "Content-Range, Accept-Ranges, Content-Length, Content-Type, Content-Disposition, ETag";
const ALLOW_METHODS: &str = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
const DEFAULT_ALLOW_HEADERS: &str = "Content-Type, Accept, Range";
const BRIDGE_REL_PATH: &str = "__domios/bridge.js";
const MAX_TICKET_BODY_BYTES: usize = 4096;

pub(crate) fn is_app_frame_path(path: &str) -> bool {
    path == "/app-frames" || path.starts_with("/app-frames/")
}

pub(crate) fn redact_path_for_log(path: &str) -> Cow<'_, str> {
    if is_app_frame_path(path) {
        Cow::Borrowed("/app-frames/<redacted>")
    } else if path.starts_with("/api/mesh/relay-media/")
        || (path.contains("/media/")
            && path
                .split('/')
                .any(crate::tab_media_routes::valid_lease_token))
    {
        Cow::Borrowed("/api/media/<redacted>")
    } else {
        Cow::Borrowed(path)
    }
}

pub(crate) fn frame_router() -> Router<AppState> {
    Router::new()
        .route("/app-frames/{ticket}", any(serve_entry))
        .route("/app-frames/{ticket}/", any(serve_entry))
        .route("/app-frames/{ticket}/{*rel_path}", any(serve_asset))
        .layer(DefaultBodyLimit::disable())
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoteFrameRequest {
    #[serde(default)]
    peer_id: Option<String>,
    #[serde(default)]
    ticket: Option<String>,
    #[serde(default)]
    entry: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevokeRemoteFrameRequest {
    ticket: String,
}

fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let mut response = (
        status,
        Json(json!({ "error": code, "message": message.into() })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn extract_owner(state: &AppState, headers: &HeaderMap) -> RemoteFrameOwner {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    let token_fp = codeterm_service_core::service::tokens::token_fp(token);
    let client_id = headers
        .get("x-codeterm-client-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .map(str::to_owned);
    let remote_access_epoch = state.mesh.lock().remote_access_epoch();
    RemoteFrameOwner {
        token_fp,
        client_id,
        remote_access_epoch,
    }
}

fn extract_parent_origin(headers: &HeaderMap) -> Option<String> {
    if let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_concrete_origin)
    {
        return Some(origin);
    }
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.contains(['/', '\\', ' ']))?;
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|proto| matches!(*proto, "http" | "https"))
        .unwrap_or("http");
    parse_concrete_origin(&format!("{proto}://{host}"))
}

fn parse_concrete_origin(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?;
    if host.is_empty() || host.contains('*') {
        return None;
    }
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

fn validate_peer_access(state: &AppState, peer_id: &str) -> Result<(), Response> {
    let mesh = state.mesh.lock();
    let Some(paired) = mesh.paired_peers.get(peer_id) else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "Peer is not paired",
        ));
    };
    if !mesh.peer_requests_allowed(peer_id) {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "peer_unavailable",
            "Peer authentication backoff active",
        ));
    }
    if !codeterm_service_core::mesh::types::is_supported_relay_protocol(
        paired.relay_protocol_version,
    ) {
        return Err(json_error(
            StatusCode::UPGRADE_REQUIRED,
            "upgrade_required",
            "Peer relay protocol requires update",
        ));
    }
    Ok(())
}

/// `POST /api/apps/{app_id}/remote-frame` (local owner only): mint or renew a remote frame ticket.
pub(crate) async fn issue_or_renew_remote_frame(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_TICKET_BODY_BYTES {
        return json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Remote frame request body too large",
        );
    }
    let req: RemoteFrameRequest = if body.is_empty() {
        RemoteFrameRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(parsed) => parsed,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "Invalid remote frame request JSON",
                );
            }
        }
    };
    if validate_path_segment(&app_id, "app_id").is_err() {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request", "Invalid app_id");
    }

    let (target, entry) = if let Some(peer_id) = req
        .peer_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if validate_path_segment(peer_id, "peer_id").is_err() {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "Invalid peer_id",
            );
        }
        if let Err(refusal) = validate_peer_access(&state, peer_id) {
            return refusal;
        }
        let raw_entry = req
            .entry
            .as_deref()
            .unwrap_or("")
            .trim()
            .trim_start_matches('/');
        if !raw_entry.is_empty() && app_server::validate_proxy_rel_path(raw_entry).is_err() {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "Invalid remote app entry path",
            );
        }
        (
            RemoteFrameTarget::Peer {
                peer_id: peer_id.to_owned(),
                app_id: app_id.clone(),
            },
            raw_entry.to_owned(),
        )
    } else {
        match state.svc.workspace_apps().resolve_content_source(&app_id) {
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    format!("App '{app_id}' not found"),
                );
            }
            Some(WorkspaceAppSource::Surface { .. }) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "Native surface apps do not serve iframe content",
                );
            }
            Some(_) => {}
        }
        let entry = state
            .svc
            .workspace_apps()
            .active_entry_path(&app_id)
            .unwrap_or_default();
        (RemoteFrameTarget::Local { app_id }, entry)
    };

    let owner = extract_owner(&state, &headers);
    let parent_origin = extract_parent_origin(&headers);
    let tickets = state.svc.workspace_apps().remote_frames();
    let issued = match req.ticket.as_deref() {
        Some(existing) => tickets.renew(existing, &target, &owner, parent_origin),
        None => tickets.issue(target, owner, parent_origin),
    };
    let issued = match issued {
        Ok(issued) => issued,
        Err(RemoteFrameError::NotFound) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "ticket_unavailable",
                "Remote frame ticket expired or unknown",
            );
        }
        Err(RemoteFrameError::Forbidden) => {
            return json_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "Remote frame ticket does not match caller or app",
            );
        }
        Err(RemoteFrameError::CapacityFull) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "capacity_reached",
                "Remote frame ticket limit reached",
            );
        }
    };

    let base_url = format!("/app-frames/{}", issued.ticket);
    let url = if entry.is_empty() {
        format!("{base_url}/")
    } else {
        format!("{base_url}/{}", app_server::encode_rel_path(&entry))
    };

    let mut response = Json(json!({
        "ticket": issued.ticket,
        "url": url,
        "base_url": base_url,
        "expires_at": issued.expires_at_ms,
        "ttl_ms": issued.ttl_ms,
        "nonce": issued.nonce,
    }))
    .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `POST /api/apps/{app_id}/remote-frame/revoke` (local owner only): revoke a frame ticket.
pub(crate) async fn revoke_remote_frame(
    State(state): State<AppState>,
    Path(app_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_TICKET_BODY_BYTES {
        return json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Revoke request body too large",
        );
    }
    let req: RevokeRemoteFrameRequest = match serde_json::from_slice(&body) {
        Ok(parsed) => parsed,
        Err(_) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "Invalid revoke request JSON",
            );
        }
    };
    let owner = extract_owner(&state, &headers);
    state
        .svc
        .workspace_apps()
        .remote_frames()
        .revoke_ticket(&req.ticket, &app_id, &owner);
    let mut response = Json(json!({ "ok": true })).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn serve_entry(
    State(state): State<AppState>,
    Path(ticket): Path<String>,
    request: Request,
) -> Response {
    serve_ticketed(state, ticket, None, request).await
}

async fn serve_asset(
    State(state): State<AppState>,
    Path((ticket, rel_path)): Path<(String, String)>,
    request: Request,
) -> Response {
    serve_ticketed(state, ticket, Some(rel_path), request).await
}

fn origin_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
}

fn is_null_origin(headers: &HeaderMap) -> bool {
    origin_header(headers) == Some("null")
}

fn is_cors_preflight(method: &Method, headers: &HeaderMap) -> bool {
    *method == Method::OPTIONS && headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD)
}

fn is_state_changing(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    )
}

fn filter_requested_headers(headers: &HeaderMap) -> String {
    let Some(raw) = headers
        .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|value| value.to_str().ok())
    else {
        return DEFAULT_ALLOW_HEADERS.to_owned();
    };
    let mut allowed = Vec::new();
    for item in raw.split(',') {
        let trimmed = item.trim();
        if trimmed.is_empty()
            || trimmed.len() > 128
            || trimmed.eq_ignore_ascii_case("authorization")
            || trimmed.eq_ignore_ascii_case("cookie")
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            continue;
        }
        if allowed.len() >= 64 {
            break;
        }
        allowed.push(trimmed);
    }
    if allowed.is_empty() {
        DEFAULT_ALLOW_HEADERS.to_owned()
    } else {
        allowed.join(", ")
    }
}

fn preflight_response(headers: &HeaderMap) -> Response {
    if !is_null_origin(headers) {
        return finalize_error(StatusCode::FORBIDDEN, "Origin not allowed", false);
    }
    let allow_headers = filter_requested_headers(headers);
    let mut response = StatusCode::NO_CONTENT.into_response();
    let out = response.headers_mut();
    out.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("null"),
    );
    out.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(ALLOW_METHODS),
    );
    if let Ok(value) = HeaderValue::from_str(&allow_headers) {
        out.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, value);
    }
    out.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    out.insert(
        header::VARY,
        HeaderValue::from_static(
            "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        ),
    );
    apply_mandatory_security_headers(out, false);
    response
}

fn finalize_error(status: StatusCode, message: &'static str, allow_null_origin: bool) -> Response {
    let mut response = (status, message).into_response();
    let headers = response.headers_mut();
    apply_mandatory_security_headers(headers, false);
    apply_cors_headers(headers, allow_null_origin);
    response
}

fn apply_mandatory_security_headers(headers: &mut HeaderMap, allow_private_media_cache: bool) {
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(REMOTE_FRAME_CSP),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    let cache = if allow_private_media_cache {
        HeaderValue::from_static("private")
    } else {
        HeaderValue::from_static("no-store")
    };
    headers.insert(header::CACHE_CONTROL, cache);
}

fn apply_cors_headers(headers: &mut HeaderMap, allow_null_origin: bool) {
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    if allow_null_origin {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("null"),
        );
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(EXPOSE_HEADERS),
        );
    }
}

fn strip_inbound_credentials(headers: &mut HeaderMap) {
    headers.remove(header::COOKIE);
    headers.remove(header::AUTHORIZATION);
}

fn strip_dangerous_upstream_headers(headers: &mut HeaderMap) {
    let to_remove: Vec<HeaderName> = headers
        .keys()
        .filter(|name| {
            let lower = name.as_str();
            matches!(
                lower,
                "set-cookie"
                    | "clear-site-data"
                    | "service-worker-allowed"
                    | "content-security-policy"
                    | "content-security-policy-report-only"
                    | "x-frame-options"
            ) || lower.starts_with("access-control-")
        })
        .cloned()
        .collect();
    for name in to_remove {
        headers.remove(name);
    }
}

fn has_encoded_path_separator(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("%2f") || lower.contains("%5c")
}

fn confine_redirect_location(headers: &mut HeaderMap, ticket: &str) -> bool {
    let Some(raw_value) = headers.get(header::LOCATION) else {
        return true;
    };
    let Ok(raw) = raw_value.to_str() else {
        headers.remove(header::LOCATION);
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("//")
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
    {
        headers.remove(header::LOCATION);
        return false;
    }
    let (before_fragment, fragment_part) = match trimmed.split_once('#') {
        Some((before, fragment)) => (before, Some(fragment)),
        None => (trimmed, None),
    };
    let (path_part, query_part) = match before_fragment.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (before_fragment, None),
    };
    // External schemes (http://, https://, javascript:, data:, etc.) and encoded path separators are blocked.
    if path_part.contains(':') || has_encoded_path_separator(path_part) {
        headers.remove(header::LOCATION);
        return false;
    }
    if let Some(after_slash) = path_part.strip_prefix('/') {
        let already_scoped = after_slash == format!("app-frames/{ticket}")
            || after_slash.starts_with(&format!("app-frames/{ticket}/"));
        let rel = if already_scoped {
            after_slash
                .strip_prefix(&format!("app-frames/{ticket}"))
                .unwrap_or("")
                .trim_start_matches('/')
        } else {
            after_slash
        };
        if !rel.is_empty() && app_server::validate_proxy_rel_path(rel).is_err() {
            headers.remove(header::LOCATION);
            return false;
        }
        let mut rewritten = if rel.is_empty() {
            format!("/app-frames/{ticket}/")
        } else {
            format!("/app-frames/{ticket}/{rel}")
        };
        if let Some(query) = query_part {
            rewritten.push('?');
            rewritten.push_str(query);
        }
        if let Some(fragment) = fragment_part {
            rewritten.push('#');
            rewritten.push_str(fragment);
        }
        match HeaderValue::from_str(&rewritten) {
            Ok(value) => {
                headers.insert(header::LOCATION, value);
                return true;
            }
            Err(_) => {
                headers.remove(header::LOCATION);
                return false;
            }
        }
    }
    // Relative path without leading slash: disallow traversal segments.
    if !path_part.is_empty() && app_server::validate_proxy_rel_path(path_part).is_err() {
        headers.remove(header::LOCATION);
        return false;
    }
    true
}

fn is_html_response(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"))
}

fn bridge_origins_for_frame(state: &AppState, frame: &ActiveRemoteFrame) -> Vec<String> {
    let mut origins = state
        .svc
        .try_ext::<AppHostOrigins>()
        .map(|host| host.origins().to_vec())
        .unwrap_or_else(|| {
            AppHostOrigins::from_config(&state.config.lock().api, state.frontend_dev_url.as_ref())
                .origins()
                .to_vec()
        });
    if let Some(parent) = &frame.parent_origin {
        if !origins.contains(parent) {
            origins.push(parent.clone());
        }
    }
    origins
}

fn serve_bridge(
    state: &AppState,
    frame: &ActiveRemoteFrame,
    method: &Method,
    allow_null_origin: bool,
) -> Response {
    if *method != Method::GET && *method != Method::HEAD {
        return finalize_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "Method not allowed",
            allow_null_origin,
        );
    }
    let origins = bridge_origins_for_frame(state, frame);
    let script =
        app_server::render_remote_frame_bridge_js(&origins, &frame.nonce, frame.target.app_id());
    let len = script.len();
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(script)
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/javascript; charset=utf-8"),
    );
    if let Ok(len_val) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, len_val);
    }
    apply_mandatory_security_headers(headers, false);
    apply_cors_headers(headers, allow_null_origin);
    response
}

fn target_is_static_asset(
    state: &AppState,
    target: &RemoteFrameTarget,
    rel_path: Option<&str>,
) -> bool {
    let RemoteFrameTarget::Local { app_id } = target else {
        return false;
    };
    let Some((source, backend_target, upstream)) =
        state.svc.workspace_apps().resolve_content_target(app_id)
    else {
        return false;
    };
    let rel = rel_path.unwrap_or("").trim_start_matches('/');
    if rel.starts_with("api/") {
        let core_backend =
            codeterm_service_core::service::workspace_apps::core_apps::core_backend_slug(
                &source,
                upstream.as_deref(),
            );
        if core_backend
            == Some(
                codeterm_service_core::service::workspace_apps::canvas_boards::storage::CANVAS_APP_SLUG,
            )
        {
            return false;
        }
    }
    if let Some(
        BackendProxyTarget::Running { mount, .. } | BackendProxyTarget::Unavailable { mount, .. },
    ) = backend_target
    {
        if !rel.is_empty() && app_server::matches_backend_mount(rel, &mount) {
            return false;
        }
    }
    matches!(
        source,
        WorkspaceAppSource::Dir { .. }
            | WorkspaceAppSource::Builtin { .. }
            | WorkspaceAppSource::Core { .. }
    )
}

async fn finalize_frame_response(
    mut response: Response,
    ticket: &str,
    method: &Method,
    is_static_asset: bool,
    allow_null_origin: bool,
) -> Response {
    strip_dangerous_upstream_headers(response.headers_mut());

    if response.status().is_redirection()
        && !confine_redirect_location(response.headers_mut(), ticket)
    {
        return finalize_error(
            StatusCode::BAD_GATEWAY,
            "Blocked unsafe redirect from workspace app",
            allow_null_origin,
        );
    }

    let is_html = is_html_response(response.headers());
    if is_html && *method == Method::GET {
        let (mut parts, body) = response.into_parts();
        if let Ok(raw) = to_bytes(body, MAX_HTML_INJECT_BYTES).await {
            let rewritten = match String::from_utf8(raw.to_vec()) {
                Ok(text) => Bytes::from(app_server::rewrite_bridge_script_src(
                    &text,
                    &format!("/app-frames/{ticket}/{BRIDGE_REL_PATH}"),
                )),
                Err(err) => Bytes::from(err.into_bytes()),
            };
            parts.headers.remove(header::CONTENT_ENCODING);
            if let Ok(len) = HeaderValue::from_str(&rewritten.len().to_string()) {
                parts.headers.insert(header::CONTENT_LENGTH, len);
            }
            response = Response::from_parts(parts, Body::from(rewritten));
        } else {
            return finalize_error(
                StatusCode::BAD_GATEWAY,
                "Workspace app HTML exceeds size limit",
                allow_null_origin,
            );
        }
    }

    let status = response.status();
    let allow_private_media_cache = is_static_asset
        && !is_html
        && matches!(status, StatusCode::OK | StatusCode::PARTIAL_CONTENT)
        && response.headers().contains_key(header::ACCEPT_RANGES);
    let headers = response.headers_mut();
    apply_mandatory_security_headers(headers, allow_private_media_cache);
    apply_cors_headers(headers, allow_null_origin);
    response
}

async fn serve_ticketed(
    state: AppState,
    ticket: String,
    rel_path: Option<String>,
    mut request: Request,
) -> Response {
    let allow_null_origin = is_null_origin(request.headers());
    if !is_valid_ticket(&ticket) {
        return finalize_error(
            StatusCode::NOT_FOUND,
            "Workspace app frame unavailable",
            allow_null_origin,
        );
    }
    let current_epoch = state.mesh.lock().remote_access_epoch();
    let Some(active) = state
        .svc
        .workspace_apps()
        .remote_frames()
        .validate_active(&ticket, current_epoch)
    else {
        return finalize_error(
            StatusCode::NOT_FOUND,
            "Workspace app frame unavailable",
            allow_null_origin,
        );
    };

    if is_cors_preflight(request.method(), request.headers()) {
        return preflight_response(request.headers());
    }

    if is_state_changing(request.method())
        && origin_header(request.headers()).is_some_and(|origin| origin != "null")
    {
        return finalize_error(StatusCode::FORBIDDEN, "Origin not allowed", false);
    }

    if rel_path.as_deref().map(|path| path.trim_start_matches('/')) == Some(BRIDGE_REL_PATH) {
        return serve_bridge(&state, &active, request.method(), allow_null_origin);
    }

    if let Some(rel) = rel_path.as_deref().filter(|path| !path.is_empty()) {
        if app_server::validate_proxy_rel_path(rel).is_err() {
            return finalize_error(
                StatusCode::FORBIDDEN,
                "Invalid workspace app path",
                allow_null_origin,
            );
        }
    }

    if ws::is_ws_upgrade_request(request.method(), request.headers()) {
        return ws::handle_ws_upgrade(state, ticket, active, rel_path, request).await;
    }

    let is_static = target_is_static_asset(&state, &active.target, rel_path.as_deref());
    strip_inbound_credentials(request.headers_mut());

    let method = request.method().clone();
    let uri: Uri = request.uri().clone();
    let headers = request.headers().clone();
    let body = request.into_body();

    let raw_response = match active.target {
        RemoteFrameTarget::Local { app_id } => {
            crate::workspace_app_routes::serve_app_content(
                &state,
                &app_id,
                rel_path,
                method.clone(),
                uri,
                headers,
                body,
            )
            .await
        }
        RemoteFrameTarget::Peer { peer_id, app_id } => {
            app_server::proxy_mesh_app_content(
                state.mesh.clone(),
                peer_id,
                app_id,
                rel_path,
                uri.query(),
                method.clone(),
                headers,
                body,
            )
            .await
        }
    };

    finalize_frame_response(raw_response, &ticket, &method, is_static, allow_null_origin).await
}

#[cfg(test)]
mod tests;

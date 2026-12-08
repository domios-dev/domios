use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{any, get},
    Router,
};
use parking_lot::Mutex;
use url::Url;

use super::builtin_apps;
use super::canvas_boards;
use super::core_apps;
use super::types::{AppScope, WorkspaceAppError};
use super::validation::{resolve_safe_file, PathResolveError};
use crate::service::ServiceContext;
use crate::MeshStateHandle;

mod bridge;
mod mesh;

pub use bridge::{inject_bridge_and_base, inject_bridge_script, BRIDGE_JS, BRIDGE_SCRIPT_PATH};
pub use mesh::proxy_local_url_content;

const STREAM_CHUNK_BYTES: usize = 65536;
pub(super) const MAX_PROXY_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_HTML_INJECT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BackendProxyTarget {
    Running {
        port: u16,
        mount: String,
    },
    Unavailable {
        mount: String,
        error: Option<String>,
    },
}

#[derive(Clone, Debug)]
pub enum AppServerTarget {
    Dir {
        root: PathBuf,
        entry: String,
        backend: Option<BackendProxyTarget>,
        core_backend: Option<String>,
        scope: AppScope,
    },
    Backend {
        backend: BackendProxyTarget,
    },
    Builtin {
        id: String,
    },
    Core {
        slug: String,
        entry: String,
        scope: AppScope,
        backend: Option<BackendProxyTarget>,
    },
}

pub type AppTargetLookup = Arc<dyn Fn(&str) -> Option<AppServerTarget> + Send + Sync>;
pub type MeshStateSlot = Arc<Mutex<Option<MeshStateHandle>>>;

#[derive(Clone)]
pub(super) struct AppServerState {
    pub(super) lookup: AppTargetLookup,
    pub(super) mesh: MeshStateSlot,
    pub(super) svc: std::sync::Weak<ServiceContext>,
}

pub(super) static LOOPBACK_PROXY_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_default()
});

pub struct AppServerHandle {
    port: u16,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
}

impl AppServerHandle {
    pub fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for AppServerHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

pub fn start_app_server(
    rt: &tokio::runtime::Handle,
    lookup: AppTargetLookup,
    mesh: MeshStateSlot,
    svc: std::sync::Weak<ServiceContext>,
) -> Result<AppServerHandle, WorkspaceAppError> {
    let std_listener = std::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .map_err(|e| WorkspaceAppError::Internal(format!("bind isolated app server: {e}")))?;
    let port = std_listener
        .local_addr()
        .map_err(|e| WorkspaceAppError::Internal(format!("read app server port: {e}")))?
        .port();
    std_listener
        .set_nonblocking(true)
        .map_err(|e| WorkspaceAppError::Internal(format!("configure app server socket: {e}")))?;

    let _guard = rt.enter();
    let listener = tokio::net::TcpListener::from_std(std_listener)
        .map_err(|e| WorkspaceAppError::Internal(format!("adopt app server listener: {e}")))?;

    let router = build_router(AppServerState { lookup, mesh, svc });
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    rt.spawn(async move {
        let server = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        if let Err(error) = server.await {
            log::warn!("[workspace-apps] isolated app server exited: {error}");
        }
    });

    Ok(AppServerHandle {
        port,
        shutdown: Some(shutdown_tx),
    })
}

fn build_router(state: AppServerState) -> Router {
    Router::new()
        .route(BRIDGE_SCRIPT_PATH, get(bridge::serve_bridge_js))
        .route("/apps/{app_id}", any(serve_entry))
        .route("/apps/{app_id}/", any(serve_entry))
        .route("/apps/{app_id}/{*rel_path}", any(serve_asset))
        .route("/mesh-apps/{peer_id}/{app_id}", any(mesh::serve_mesh_entry))
        .route(
            "/mesh-apps/{peer_id}/{app_id}/",
            any(mesh::serve_mesh_entry),
        )
        .route(
            "/mesh-apps/{peer_id}/{app_id}/{*rel_path}",
            any(mesh::serve_mesh_asset),
        )
        .with_state(state)
}

pub fn matches_backend_mount(rel_path: &str, mount: &str) -> bool {
    let prefix = mount.trim_matches('/');
    if prefix.is_empty() {
        return false;
    }
    let rel = rel_path.trim_start_matches('/');
    rel == prefix
        || rel
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

async fn serve_entry(
    State(state): State<AppServerState>,
    AxumPath(app_id): AxumPath<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(target) = (state.lookup)(&app_id) else {
        return text_status(StatusCode::NOT_FOUND, "Workspace app not found");
    };
    match target {
        AppServerTarget::Dir { root, entry, .. } => {
            if method != Method::GET && method != Method::HEAD {
                return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
            }
            serve_resolved_file(root, entry, method, headers).await
        }
        AppServerTarget::Backend { backend } => match backend {
            BackendProxyTarget::Running { port, .. } => {
                note_proxy_agent_activity(&state, &app_id, None, &method, &headers);
                proxy_managed_backend(port, None, uri.query(), method, headers, body, true).await
            }
            BackendProxyTarget::Unavailable { error, .. } => {
                backend_unavailable_response(error.as_deref())
            }
        },
        AppServerTarget::Builtin { id } => serve_builtin_content(&id, None, method),
        AppServerTarget::Core { slug, entry, .. } => {
            serve_core_content(&slug, &entry, None, method)
        }
    }
}

async fn serve_asset(
    State(state): State<AppServerState>,
    AxumPath((app_id, rel_path)): AxumPath<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(target) = (state.lookup)(&app_id) else {
        return text_status(StatusCode::NOT_FOUND, "Workspace app not found");
    };
    let canvas_scope = match &target {
        AppServerTarget::Core { slug, scope, .. }
            if slug == canvas_boards::storage::CANVAS_APP_SLUG =>
        {
            Some(scope.clone())
        }
        AppServerTarget::Dir {
            core_backend: Some(slug),
            scope,
            ..
        } if slug == canvas_boards::storage::CANVAS_APP_SLUG => Some(scope.clone()),
        _ => None,
    };
    if let Some((scope, subpath)) =
        canvas_scope.zip(rel_path.trim_start_matches('/').strip_prefix("api/"))
    {
        let Some(svc) = state.svc.upgrade() else {
            return text_status(
                StatusCode::SERVICE_UNAVAILABLE,
                "Canvas service unavailable",
            );
        };
        return canvas_boards::handle_app_api_request(
            svc,
            scope,
            subpath,
            uri.query(),
            method,
            headers,
            body,
        )
        .await;
    }
    match target {
        AppServerTarget::Dir {
            root,
            entry,
            backend,
            ..
        } => {
            match backend {
                Some(BackendProxyTarget::Running { port, mount })
                    if matches_backend_mount(&rel_path, &mount) =>
                {
                    note_proxy_agent_activity(&state, &app_id, Some(&rel_path), &method, &headers);
                    return proxy_managed_backend(
                        port,
                        Some(&rel_path),
                        uri.query(),
                        method,
                        headers,
                        body,
                        false,
                    )
                    .await;
                }
                Some(BackendProxyTarget::Unavailable { mount, error })
                    if matches_backend_mount(&rel_path, &mount) =>
                {
                    return backend_unavailable_response(error.as_deref());
                }
                _ => {}
            }
            if method != Method::GET && method != Method::HEAD {
                return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
            }
            serve_resolved_file_or_spa_entry(root, rel_path, entry, method, headers).await
        }
        AppServerTarget::Backend { backend } => match backend {
            BackendProxyTarget::Running { port, .. } => {
                note_proxy_agent_activity(&state, &app_id, Some(&rel_path), &method, &headers);
                proxy_managed_backend(
                    port,
                    Some(&rel_path),
                    uri.query(),
                    method,
                    headers,
                    body,
                    true,
                )
                .await
            }
            BackendProxyTarget::Unavailable { error, .. } => {
                backend_unavailable_response(error.as_deref())
            }
        },
        AppServerTarget::Builtin { id } => serve_builtin_content(&id, Some(&rel_path), method),
        AppServerTarget::Core {
            slug,
            entry,
            backend,
            ..
        } => {
            match backend {
                Some(BackendProxyTarget::Running { port, mount })
                    if matches_backend_mount(&rel_path, &mount) =>
                {
                    note_proxy_agent_activity(&state, &app_id, Some(&rel_path), &method, &headers);
                    return proxy_managed_backend(
                        port,
                        Some(&rel_path),
                        uri.query(),
                        method,
                        headers,
                        body,
                        false,
                    )
                    .await;
                }
                Some(BackendProxyTarget::Unavailable { mount, error })
                    if matches_backend_mount(&rel_path, &mount) =>
                {
                    return backend_unavailable_response(error.as_deref());
                }
                _ => {}
            }
            serve_core_content(&slug, &entry, Some(&rel_path), method)
        }
    }
}

fn serve_embedded_asset_with_base(
    content_type: &'static str,
    raw_bytes: &'static [u8],
    is_html: bool,
    base_href: Option<&str>,
    method: Method,
) -> Response {
    let payload: Vec<u8> = if is_html {
        match std::str::from_utf8(raw_bytes) {
            Ok(html) => inject_bridge_and_base(html, base_href).into_bytes(),
            Err(_) => raw_bytes.to_vec(),
        }
    } else {
        raw_bytes.to_vec()
    };
    let len = payload.len();
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(payload)
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    if let Ok(len_val) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, len_val);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn serve_embedded_asset(
    content_type: &'static str,
    raw_bytes: &'static [u8],
    is_html: bool,
    method: Method,
) -> Response {
    serve_embedded_asset_with_base(content_type, raw_bytes, is_html, None, method)
}

fn spa_fallback_base_href(rel_path: &str) -> Option<String> {
    let trimmed = rel_path.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains(['\\', ':', '\0'])
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    let segments: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() || segments.iter().any(|seg| *seg == "." || *seg == "..") {
        return None;
    }
    let last = segments.last().copied().unwrap_or("");
    if last.contains('.') {
        return None;
    }
    let parent_depth = if trimmed.ends_with('/') {
        segments.len()
    } else {
        segments.len().saturating_sub(1)
    };
    if parent_depth == 0 {
        Some("./".to_string())
    } else {
        Some("../".repeat(parent_depth))
    }
}

pub fn serve_builtin_content(id: &str, rel_path: Option<&str>, method: Method) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let Some((content_type, raw_bytes, is_html)) =
        builtin_apps::resolve_builtin_asset(id, rel_path)
    else {
        return text_status(StatusCode::NOT_FOUND, "File not found");
    };
    serve_embedded_asset(content_type, raw_bytes, is_html, method)
}

pub fn serve_core_content(
    slug: &str,
    entry: &str,
    rel_path: Option<&str>,
    method: Method,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    if let Some((content_type, raw_bytes, is_html)) =
        core_apps::resolve_core_asset(slug, entry, rel_path)
    {
        return serve_embedded_asset(content_type, raw_bytes, is_html, method);
    }
    if let Some(base_href) = rel_path.and_then(spa_fallback_base_href) {
        if let Some((content_type, raw_bytes, is_html)) =
            core_apps::resolve_core_asset(slug, entry, None)
        {
            return serve_embedded_asset_with_base(
                content_type,
                raw_bytes,
                is_html,
                Some(&base_href),
                method,
            );
        }
    }
    text_status(StatusCode::NOT_FOUND, "File not found")
}

pub fn backend_unavailable_response(error: Option<&str>) -> Response {
    let body = match error.map(str::trim).filter(|s| !s.is_empty()) {
        Some(detail) => format!("Managed app backend is unavailable: {detail}"),
        None => "Managed app backend is not running".to_string(),
    };
    let mut response = (StatusCode::BAD_GATEWAY, body).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

pub(super) fn text_status(status: StatusCode, message: &'static str) -> Response {
    let mut response = (status, message).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub fn content_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("wasm") => "application/wasm",
        Some("glb") => "model/gltf-binary",
        Some("gltf") => "model/gltf+json",
        Some("wav") => "audio/wav",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("txt") => "text/plain; charset=utf-8",
        Some("csv") => "text/csv; charset=utf-8",
        Some("ico") => "image/x-icon",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, PartialEq, Eq)]
struct ByteRange {
    start: u64,
    end: u64,
    partial: bool,
}

fn parse_byte_range(value: Option<&str>, size: u64) -> Result<ByteRange, ()> {
    let Some(value) = value else {
        return Ok(ByteRange {
            start: 0,
            end: size.saturating_sub(1),
            partial: false,
        });
    };
    if size == 0 || value.len() > 128 {
        return Err(());
    }
    let value = value.strip_prefix("bytes=").ok_or(())?;
    if value.contains(',') {
        return Err(());
    }
    let (start_str, end_str) = value.split_once('-').ok_or(())?;
    let parse_num = |text: &str| {
        if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) {
            text.parse::<u64>().map_err(|_| ())
        } else {
            Err(())
        }
    };
    let (start, end) = if start_str.is_empty() {
        let suffix = parse_num(end_str)?;
        if suffix == 0 {
            return Err(());
        }
        (size.saturating_sub(suffix), size - 1)
    } else {
        let start = parse_num(start_str)?;
        let end = if end_str.is_empty() {
            size - 1
        } else {
            parse_num(end_str)?.min(size - 1)
        };
        (start, end)
    };
    if start > end || start >= size {
        return Err(());
    }
    Ok(ByteRange {
        start,
        end,
        partial: true,
    })
}

fn extract_range(headers: &HeaderMap, size: u64) -> Result<ByteRange, ()> {
    let ranges: Vec<_> = headers.get_all(header::RANGE).iter().collect();
    if ranges.len() > 1 {
        return Err(());
    }
    let header_str = ranges
        .first()
        .map(|val| val.to_str().map_err(|_| ()))
        .transpose()?;
    parse_byte_range(header_str, size)
}

fn range_not_satisfiable(size: u64) -> Response {
    let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
    let headers = response.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&format!("bytes */{size}")) {
        headers.insert(header::CONTENT_RANGE, val);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn apply_standard_headers(
    response: &mut Response,
    content_type: &'static str,
    length: u64,
    total_size: u64,
    range: &ByteRange,
) {
    *response.status_mut() = if range.partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    if let Ok(len) = HeaderValue::from_str(&length.to_string()) {
        headers.insert(header::CONTENT_LENGTH, len);
    }
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if range.partial {
        if let Ok(cr) = HeaderValue::from_str(&format!(
            "bytes {}-{}/{}",
            range.start, range.end, total_size
        )) {
            headers.insert(header::CONTENT_RANGE, cr);
        }
    }
}

async fn serve_resolved_file(
    root: PathBuf,
    rel_path: String,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let resolved = tokio::task::spawn_blocking(move || {
        let path = resolve_safe_file(&root, &rel_path)?;
        let size = std::fs::metadata(&path)
            .map_err(|_| PathResolveError::NotFound)?
            .len();
        Ok::<_, PathResolveError>((path, size))
    })
    .await;

    let (file_path, file_size) = match resolved {
        Ok(Ok(pair)) => pair,
        Ok(Err(PathResolveError::Forbidden)) => {
            return text_status(StatusCode::FORBIDDEN, "Path outside workspace app root");
        }
        Ok(Err(PathResolveError::NotFound)) => {
            return text_status(StatusCode::NOT_FOUND, "File not found");
        }
        Err(_) => return text_status(StatusCode::INTERNAL_SERVER_ERROR, "File lookup failed"),
    };

    let content_type = content_type_for_path(&file_path);
    if content_type == "text/html; charset=utf-8" {
        return serve_html_file(file_path, method, headers).await;
    }

    let Ok(range) = extract_range(&headers, file_size) else {
        return range_not_satisfiable(file_size);
    };
    let length = if file_size == 0 {
        0
    } else {
        range.end - range.start + 1
    };

    let body = if method == Method::HEAD || length == 0 {
        Body::empty()
    } else {
        let path = file_path.clone();
        let mut offset = range.start;
        let end = range.end;
        Body::from_stream(async_stream::stream! {
            while offset <= end {
                let count = (end - offset + 1).min(STREAM_CHUNK_BYTES as u64) as usize;
                let path_clone = path.clone();
                let current_offset = offset;
                let chunk = tokio::task::spawn_blocking(move || {
                    let mut file = File::open(&path_clone)?;
                    file.seek(SeekFrom::Start(current_offset))?;
                    let mut buf = vec![0u8; count];
                    let read = file.read(&mut buf)?;
                    buf.truncate(read);
                    Ok::<_, std::io::Error>(buf)
                })
                .await
                .unwrap_or_else(|e| Err(std::io::Error::other(e)));
                match chunk {
                    Ok(buf) if buf.is_empty() => break,
                    Ok(buf) => {
                        offset += buf.len() as u64;
                        yield Ok::<_, std::io::Error>(Bytes::from(buf));
                    }
                    Err(error) => {
                        yield Err(error);
                        break;
                    }
                }
            }
        })
    };

    let mut response = Response::new(body);
    apply_standard_headers(&mut response, content_type, length, file_size, &range);
    response
}

async fn serve_resolved_file_or_spa_entry(
    root: PathBuf,
    rel_path: String,
    entry: String,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let fallback_base = spa_fallback_base_href(&rel_path);
    let root_for_probe = root.clone();
    let rel_for_probe = rel_path.clone();
    let probe =
        tokio::task::spawn_blocking(move || resolve_safe_file(&root_for_probe, &rel_for_probe))
            .await;
    match probe {
        Ok(Ok(_)) => serve_resolved_file(root, rel_path, method, headers).await,
        Ok(Err(PathResolveError::Forbidden)) => {
            text_status(StatusCode::FORBIDDEN, "Path outside workspace app root")
        }
        Ok(Err(PathResolveError::NotFound)) => {
            if let Some(base_href) = fallback_base {
                let entry_probe =
                    tokio::task::spawn_blocking(move || resolve_safe_file(&root, &entry)).await;
                if let Ok(Ok(entry_path)) = entry_probe {
                    return serve_html_file_with_base(
                        entry_path,
                        Some(&base_href),
                        method,
                        headers,
                    )
                    .await;
                }
            }
            text_status(StatusCode::NOT_FOUND, "File not found")
        }
        Err(_) => text_status(StatusCode::INTERNAL_SERVER_ERROR, "File lookup failed"),
    }
}

async fn serve_html_file(file_path: PathBuf, method: Method, headers: HeaderMap) -> Response {
    serve_html_file_with_base(file_path, None, method, headers).await
}

async fn serve_html_file_with_base(
    file_path: PathBuf,
    base_href: Option<&str>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let owned_base = base_href.map(str::to_owned);
    let bytes = match tokio::task::spawn_blocking(move || std::fs::read(&file_path)).await {
        Ok(Ok(raw)) => match String::from_utf8(raw) {
            Ok(text) => inject_bridge_and_base(&text, owned_base.as_deref()).into_bytes(),
            Err(err) => err.into_bytes(),
        },
        Ok(Err(_)) => return text_status(StatusCode::NOT_FOUND, "File not found"),
        Err(_) => return text_status(StatusCode::INTERNAL_SERVER_ERROR, "HTML read failed"),
    };

    let total_size = bytes.len() as u64;
    let Ok(range) = extract_range(&headers, total_size) else {
        return range_not_satisfiable(total_size);
    };
    let length = if total_size == 0 {
        0
    } else {
        range.end - range.start + 1
    };

    let body = if method == Method::HEAD || length == 0 {
        Body::empty()
    } else {
        Body::from(bytes[range.start as usize..=range.end as usize].to_vec())
    };
    let mut response = Response::new(body);
    apply_standard_headers(
        &mut response,
        "text/html; charset=utf-8",
        length,
        total_size,
        &range,
    );
    response
}

pub async fn serve_dir_content(
    root: PathBuf,
    rel_path: String,
    method: Method,
    headers: HeaderMap,
) -> Response {
    serve_resolved_file(root, rel_path, method, headers).await
}

pub async fn serve_dir_content_or_entry(
    root: PathBuf,
    rel_path: String,
    entry: String,
    method: Method,
    headers: HeaderMap,
) -> Response {
    serve_resolved_file_or_spa_entry(root, rel_path, entry, method, headers).await
}

pub(super) fn is_dot_segment(segment: &str) -> bool {
    matches!(
        segment.to_ascii_lowercase().replace("%2e", ".").as_str(),
        "." | ".."
    )
}

fn note_proxy_agent_activity(
    state: &AppServerState,
    app_id: &str,
    rel_path: Option<&str>,
    method: &Method,
    headers: &HeaderMap,
) {
    let caller = headers
        .get("x-codeterm-tab-id")
        .or_else(|| headers.get("x-domios-tab-id"))
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(caller) = caller else {
        return;
    };
    let Some(svc) = state.svc.upgrade() else {
        return;
    };
    let verb = rel_path
        .and_then(|path| {
            path.split('/')
                .rev()
                .find(|seg| !seg.is_empty() && !seg.eq_ignore_ascii_case("api"))
        })
        .unwrap_or_else(|| method.as_str());
    svc.note_workspace_app_caller_activity(app_id, Some(caller), verb);
}

pub(super) fn validate_proxy_rel_path(rel_path: &str) -> Result<(), &'static str> {
    if rel_path.contains(['\\', '\0', '@']) || rel_path.chars().any(char::is_control) {
        return Err("Invalid workspace app path");
    }
    let lower = rel_path.to_ascii_lowercase();
    for scheme in ["http://", "https://", "file://", "ftp://", "data:"] {
        if lower.contains(scheme) {
            return Err("Invalid workspace app path");
        }
    }
    if rel_path.split('/').any(is_dot_segment) {
        return Err("Path traversal is forbidden");
    }
    Ok(())
}

pub(super) fn encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(super) fn encode_rel_path(rel_path: &str) -> String {
    rel_path
        .trim_start_matches('/')
        .split('/')
        .map(encode_path_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn is_stripped_backend_response_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("set-cookie") || name.eq_ignore_ascii_case("service-worker-allowed")
}

pub(super) fn map_proxy_method(method: &Method) -> Option<reqwest::Method> {
    match *method {
        Method::GET => Some(reqwest::Method::GET),
        Method::HEAD => Some(reqwest::Method::HEAD),
        Method::POST => Some(reqwest::Method::POST),
        Method::PUT => Some(reqwest::Method::PUT),
        Method::PATCH => Some(reqwest::Method::PATCH),
        Method::DELETE => Some(reqwest::Method::DELETE),
        Method::OPTIONS => Some(reqwest::Method::OPTIONS),
        _ => None,
    }
}

pub async fn proxy_managed_backend(
    port: u16,
    rel_path: Option<&str>,
    query: Option<&str>,
    method: Method,
    headers: HeaderMap,
    body: Body,
    inject_bridge_on_html: bool,
) -> Response {
    let Some(upstream_method) = map_proxy_method(&method) else {
        return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    };
    let Ok(mut target_url) = Url::parse(&format!("http://127.0.0.1:{port}/")) else {
        return text_status(StatusCode::BAD_GATEWAY, "Invalid managed backend target");
    };
    if let Some(rel) = rel_path.filter(|path| !path.is_empty()) {
        if let Err(msg) = validate_proxy_rel_path(rel) {
            return text_status(StatusCode::FORBIDDEN, msg);
        }
        target_url.set_path(&format!("/{}", encode_rel_path(rel)));
    }
    target_url.set_query(query.filter(|q| !q.is_empty()));
    target_url.set_fragment(None);

    let mut req = LOOPBACK_PROXY_CLIENT.request(upstream_method, target_url);
    for (name, value) in &headers {
        let lower = name.as_str();
        if is_hop_by_hop_header(lower)
            || matches!(
                lower,
                "host" | "content-length" | "accept-encoding" | "x-codeterm-tab-id"
            )
        {
            continue;
        }
        if let Ok(req_name) = reqwest::header::HeaderName::from_bytes(lower.as_bytes()) {
            if let Ok(req_val) = reqwest::header::HeaderValue::from_bytes(value.as_bytes()) {
                req = req.header(req_name, req_val);
            }
        }
    }

    if method != Method::GET && method != Method::HEAD {
        match to_bytes(body, MAX_PROXY_BODY_BYTES).await {
            Ok(bytes) if !bytes.is_empty() => req = req.body(bytes),
            Ok(_) => {}
            Err(_) => return text_status(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
        }
    }

    let upstream = match req.send().await {
        Ok(resp) => resp,
        Err(_) => {
            return text_status(
                StatusCode::BAD_GATEWAY,
                "Failed to reach managed app backend",
            );
        }
    };

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let is_html = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"));
    let should_inject = inject_bridge_on_html && is_html && method != Method::HEAD;

    let mut copied_headers = HeaderMap::new();
    for (name, value) in upstream.headers() {
        let lower = name.as_str();
        if is_hop_by_hop_header(lower)
            || is_stripped_backend_response_header(lower)
            || (should_inject && matches!(lower, "content-length" | "content-encoding"))
        {
            continue;
        }
        if let (Ok(h_name), Ok(h_val)) = (
            HeaderName::from_bytes(lower.as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            copied_headers.append(h_name, h_val);
        }
    }
    copied_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    copied_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );

    if should_inject {
        let Ok(raw) = upstream.bytes().await else {
            return text_status(StatusCode::BAD_GATEWAY, "Failed reading backend HTML");
        };
        let payload = if raw.len() <= MAX_HTML_INJECT_BYTES {
            match String::from_utf8(raw.to_vec()) {
                Ok(text) => Bytes::from(inject_bridge_script(&text)),
                Err(err) => Bytes::from(err.into_bytes()),
            }
        } else {
            raw
        };
        if let Ok(len) = HeaderValue::from_str(&payload.len().to_string()) {
            copied_headers.insert(header::CONTENT_LENGTH, len);
        }
        let mut out = Response::new(Body::from(payload));
        *out.status_mut() = status;
        *out.headers_mut() = copied_headers;
        return out;
    }

    let resp_body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(upstream.bytes_stream())
    };
    let mut out = Response::new(resp_body);
    *out.status_mut() = status;
    *out.headers_mut() = copied_headers;
    out
}

#[cfg(test)]
mod tests;

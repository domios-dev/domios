use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::{
    body::{Body, Bytes},
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use parking_lot::Mutex;

use super::builtin_apps;
use super::canvas_boards;
use super::core_apps;
use super::types::AppScope;
use super::validation::{resolve_safe_file, PathResolveError};
use crate::service::ServiceContext;
use crate::MeshStateHandle;

mod backend_proxy;
mod bridge;
mod frame_policy;
mod mesh;
pub mod origin;
mod range;
mod sites;

use backend_proxy::note_proxy_agent_activity;
pub use backend_proxy::{
    encode_path_segment, encode_rel_path, proxy_managed_backend, validate_proxy_rel_path,
};
pub use bridge::{
    inject_bridge_and_base, inject_bridge_script, render_remote_frame_bridge_js,
    rewrite_bridge_script_src, BRIDGE_SCRIPT_PATH,
};
pub use frame_policy::AppHostOrigins;
pub use mesh::{proxy_local_url_content, proxy_mesh_app_content};
use range::{extract_range, range_not_satisfiable, ByteRange};
pub use sites::{AppSitePool, OriginPortFallback, OriginPortStatus};

const STREAM_CHUNK_BYTES: usize = 65536;
pub const MAX_PROXY_BODY_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_HTML_INJECT_BYTES: usize = 4 * 1024 * 1024;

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
    pub(super) gate: Arc<origin::SiteGate>,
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
    shutdown: Vec<tokio::sync::oneshot::Sender<()>>,
}

impl AppServerHandle {
    pub fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for AppServerHandle {
    fn drop(&mut self) {
        for tx in self.shutdown.drain(..) {
            let _ = tx.send(());
        }
    }
}

fn build_router(state: AppServerState) -> Router {
    Router::new()
        .route(BRIDGE_SCRIPT_PATH, any(serve_bridge_asset))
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
        .layer(axum::extract::DefaultBodyLimit::disable())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            frame_policy::add_frame_ancestors,
        ))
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

async fn serve_bridge_asset(
    State(state): State<AppServerState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    // Every method reaches the site check first, so a cross-site write is always the explicit 403.
    if let Some(refused) = sites::refuse_foreign_asset(&state.gate, &method, &headers) {
        return refused;
    }
    if method != Method::GET && method != Method::HEAD {
        return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    bridge::serve_bridge_js(&frame_policy::host_origins(&state)).await
}

fn refuse_foreign_app(
    state: &AppServerState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    app_id: &str,
) -> Option<Response> {
    sites::refuse_foreign_site(
        &state.gate,
        method,
        uri,
        headers,
        &origin::SiteKey::App(app_id.to_string()),
    )
}

async fn serve_entry(
    State(state): State<AppServerState>,
    AxumPath(app_id): AxumPath<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Some(refused) = refuse_foreign_app(&state, &method, &uri, &headers, &app_id) {
        return refused;
    }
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
    if let Some(refused) = refuse_foreign_app(&state, &method, &uri, &headers, &app_id) {
        return refused;
    }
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

#[cfg(test)]
mod tests;

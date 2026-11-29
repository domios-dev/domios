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
use futures_util::StreamExt;
use parking_lot::Mutex;
use url::Url;

use super::types::WorkspaceAppError;
use super::validation::{
    resolve_safe_file, validate_local_url, validate_path_segment, PathResolveError,
};
use crate::MeshStateHandle;

const STREAM_CHUNK_BYTES: usize = 65536;
const MAX_PROXY_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_HTML_INJECT_BYTES: usize = 4 * 1024 * 1024;
const BRIDGE_SCRIPT_PATH: &str = "/__domios/bridge.js";
const BRIDGE_SCRIPT_TAG: &str = "<script src=\"/__domios/bridge.js\"></script>";

const BRIDGE_JS: &str = r#"(function () {
  if (window.domios && window.domios.__bridgeReady) return;
  var PROTOCOL = "domios.app/1";
  var pathMatch = /^\/(?:apps|mesh-apps\/[^/]+)\/([^/]+)/.exec(window.location.pathname || "");
  var appId = pathMatch ? decodeURIComponent(pathMatch[1]) : null;
  var messageListeners = [];
  var handleListeners = Object.create(null);
  var themeListeners = [];
  var currentTheme = { mode: "dark", vars: {} };
  var hasTheme = false;

  function ensureHostChromeStyle(mode) {
    var scheme = mode === "light" ? "light" : "dark";
    var thumb = scheme === "light" ? "rgba(15, 23, 42, 0.22)" : "rgba(148, 163, 184, 0.24)";
    var thumbHover = scheme === "light" ? "rgba(15, 23, 42, 0.38)" : "rgba(148, 163, 184, 0.42)";
    var root = document.documentElement;
    if (root && root.style) {
      root.style.colorScheme = scheme;
    }
    var styleId = "domios-host-chrome";
    var css =
      ":root{color-scheme:" + scheme + ";}" +
      "*{scrollbar-width:thin;scrollbar-color:" + thumb + " transparent;}" +
      "::-webkit-scrollbar{width:6px;height:6px;}" +
      "::-webkit-scrollbar-track{background:transparent;}" +
      "::-webkit-scrollbar-button{display:none;width:0;height:0;}" +
      "::-webkit-scrollbar-corner{background:transparent;}" +
      "::-webkit-scrollbar-thumb{background:" + thumb + ";border-radius:999px;}" +
      "::-webkit-scrollbar-thumb:hover{background:" + thumbHover + ";}";
    var el = document.getElementById(styleId);
    if (!el) {
      el = document.createElement("style");
      el.id = styleId;
      var parent = document.head || document.documentElement;
      if (parent) parent.appendChild(el);
    }
    if (el && el.textContent !== css) {
      el.textContent = css;
    }
  }

  ensureHostChromeStyle("dark");

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    currentTheme = theme;
    hasTheme = true;
    api.theme = currentTheme;
    var root = document.documentElement;
    if (root) {
      if (typeof theme.mode === "string") {
        root.dataset.domiosTheme = theme.mode;
        ensureHostChromeStyle(theme.mode);
      }
      var vars = theme.vars || theme.cssVars || theme.tokens || theme;
      if (root.style && vars && typeof vars === "object") {
        Object.keys(vars).forEach(function (key) {
          if (key.indexOf("--") === 0 && typeof vars[key] === "string") {
            root.style.setProperty(key, vars[key]);
          }
        });
      }
    }
    themeListeners.slice().forEach(function (cb) {
      try { cb(currentTheme); } catch (_) {}
    });
  }

  function post(message) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(message, "*");
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.protocol && data.protocol !== PROTOCOL) return;
    if (data.type === "domios:init") {
      if (typeof data.appId === "string") {
        appId = data.appId;
        api.appId = appId;
      }
      if (typeof data.title === "string") {
        api.title = data.title;
      }
      if (data.controllerTabId !== undefined) {
        api.controllerTabId = data.controllerTabId;
      }
      if (Array.isArray(data.openHandles)) {
        api.openHandles = data.openHandles.slice();
      }
      if (data.theme && typeof data.theme === "object") {
        applyTheme(data.theme);
      }
    } else if (data.type === "domios:theme") {
      applyTheme(data.theme);
    } else if (data.type === "domios:message") {
      var handleName = typeof data.handle === "string" && data.handle ? data.handle : null;
      var meta = {
        handle: handleName,
        senderTabId: typeof data.sender_tab_id === "string" ? data.sender_tab_id : null,
        senderTabTitle: typeof data.sender_tab_title === "string" ? data.sender_tab_title : null
      };
      messageListeners.slice().forEach(function (cb) {
        try { cb(data.payload, meta); } catch (_) {}
      });
      if (handleName) {
        var exact = handleListeners[handleName];
        if (exact) {
          exact.slice().forEach(function (cb) {
            try { cb(data.payload, meta); } catch (_) {}
          });
        }
        var wild = handleListeners["*"];
        if (wild) {
          wild.slice().forEach(function (cb) {
            try { cb(data.payload, meta); } catch (_) {}
          });
        }
      }
    }
  });

  var api = {
    __bridgeReady: true,
    protocol: PROTOCOL,
    appId: appId,
    title: null,
    controllerTabId: null,
    openHandles: [],
    theme: currentTheme,
    ready: function () {
      post({ protocol: PROTOCOL, type: "domios:ready" });
    },
    sendToAgent: function (text) {
      post({ protocol: PROTOCOL, type: "domios:send", text: String(text) });
    },
    action: function (action, payload) {
      post({ protocol: PROTOCOL, type: "domios:action", action: String(action), payload: payload });
    },
    setState: function (state) {
      post({ protocol: PROTOCOL, type: "domios:state", state: state });
    },
    onMessage: function (cb) {
      if (typeof cb !== "function") return function () {};
      messageListeners.push(cb);
      return function () {
        var idx = messageListeners.indexOf(cb);
        if (idx >= 0) messageListeners.splice(idx, 1);
      };
    },
    onHandle: function (name, cb) {
      var key = typeof name === "string" ? name.trim().toLowerCase() : "";
      if (!key || typeof cb !== "function") return function () {};
      if (!handleListeners[key]) handleListeners[key] = [];
      handleListeners[key].push(cb);
      return function () {
        var list = handleListeners[key];
        if (!list) return;
        var idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) delete handleListeners[key];
      };
    },
    onTheme: function (cb) {
      if (typeof cb !== "function") return function () {};
      themeListeners.push(cb);
      if (hasTheme) {
        try { cb(currentTheme); } catch (_) {}
      }
      return function () {
        var idx = themeListeners.indexOf(cb);
        if (idx >= 0) themeListeners.splice(idx, 1);
      };
    }
  };

  window.domios = api;
})();
"#;

#[derive(Clone, Debug)]
pub enum AppServerTarget {
    Dir {
        root: PathBuf,
        entry: String,
        backend: Option<(u16, String)>,
    },
    Backend {
        port: u16,
    },
}

pub type AppTargetLookup = Arc<dyn Fn(&str) -> Option<AppServerTarget> + Send + Sync>;
pub type MeshStateSlot = Arc<Mutex<Option<MeshStateHandle>>>;

#[derive(Clone)]
struct AppServerState {
    lookup: AppTargetLookup,
    mesh: MeshStateSlot,
}

static LOOPBACK_PROXY_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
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

    let router = build_router(AppServerState { lookup, mesh });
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
        .route(BRIDGE_SCRIPT_PATH, get(serve_bridge_js))
        .route("/apps/{app_id}", any(serve_entry))
        .route("/apps/{app_id}/", any(serve_entry))
        .route("/apps/{app_id}/{*rel_path}", any(serve_asset))
        .route("/mesh-apps/{peer_id}/{app_id}", get(serve_mesh_entry))
        .route("/mesh-apps/{peer_id}/{app_id}/", get(serve_mesh_entry))
        .route(
            "/mesh-apps/{peer_id}/{app_id}/{*rel_path}",
            get(serve_mesh_asset),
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

async fn serve_bridge_js() -> Response {
    let mut response = (StatusCode::OK, BRIDGE_JS).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/javascript; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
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
        AppServerTarget::Backend { port } => {
            proxy_managed_backend(port, None, uri.query(), method, headers, body, true).await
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
    match target {
        AppServerTarget::Dir { root, backend, .. } => {
            if let Some((port, mount)) = backend {
                if matches_backend_mount(&rel_path, &mount) {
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
            }
            if method != Method::GET && method != Method::HEAD {
                return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
            }
            serve_resolved_file(root, rel_path, method, headers).await
        }
        AppServerTarget::Backend { port } => {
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
    }
}

fn text_status(status: StatusCode, message: &'static str) -> Response {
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

pub fn inject_bridge_script(html: &str) -> String {
    if html.contains(BRIDGE_SCRIPT_PATH) {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.find("</head>") {
        let mut out = String::with_capacity(html.len() + BRIDGE_SCRIPT_TAG.len());
        out.push_str(&html[..pos]);
        out.push_str(BRIDGE_SCRIPT_TAG);
        out.push_str(&html[pos..]);
        out
    } else {
        let mut out = String::with_capacity(html.len() + BRIDGE_SCRIPT_TAG.len());
        out.push_str(BRIDGE_SCRIPT_TAG);
        out.push_str(html);
        out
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

async fn serve_html_file(file_path: PathBuf, method: Method, headers: HeaderMap) -> Response {
    let bytes = match tokio::task::spawn_blocking(move || std::fs::read(&file_path)).await {
        Ok(Ok(raw)) => match String::from_utf8(raw) {
            Ok(text) => inject_bridge_script(&text).into_bytes(),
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

fn is_dot_segment(segment: &str) -> bool {
    matches!(
        segment.to_ascii_lowercase().replace("%2e", ".").as_str(),
        "." | ".."
    )
}

fn validate_proxy_rel_path(rel_path: &str) -> Result<(), &'static str> {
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

fn encode_path_segment(segment: &str) -> String {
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

fn encode_rel_path(rel_path: &str) -> String {
    rel_path
        .trim_start_matches('/')
        .split('/')
        .map(encode_path_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn extract_forward_range(
    headers: &HeaderMap,
) -> Result<Option<String>, (StatusCode, &'static str)> {
    let ranges: Vec<_> = headers.get_all(header::RANGE).iter().collect();
    if ranges.len() > 1 {
        return Err((
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Multiple Range headers are unsupported",
        ));
    }
    let Some(value) = ranges.first() else {
        return Ok(None);
    };
    let text = value
        .to_str()
        .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid Range header"))?;
    if text.len() > 128 {
        return Err((
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Range header exceeds limit",
        ));
    }
    Ok(Some(text.to_owned()))
}

fn copy_upstream_header(
    from: &reqwest::Response,
    name: reqwest::header::HeaderName,
) -> Option<HeaderValue> {
    from.headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| HeaderValue::from_str(text).ok())
}

fn build_proxied_response(
    upstream: reqwest::Response,
    method: &Method,
    fence: Option<(MeshStateHandle, String)>,
) -> Response {
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = copy_upstream_header(&upstream, reqwest::header::CONTENT_TYPE);
    let content_length = copy_upstream_header(&upstream, reqwest::header::CONTENT_LENGTH);
    let content_range = copy_upstream_header(&upstream, reqwest::header::CONTENT_RANGE);
    let accept_ranges =
        copy_upstream_header(&upstream, reqwest::header::ACCEPT_RANGES).or_else(|| {
            (status == StatusCode::PARTIAL_CONTENT).then(|| HeaderValue::from_static("bytes"))
        });

    let body = if *method == Method::HEAD {
        Body::empty()
    } else if let Some((mesh, peer_id)) = fence {
        let blocked = Box::pin(crate::mesh::account_mesh::wait_until_blocked(mesh, peer_id));
        Body::from_stream(upstream.bytes_stream().take_until(blocked))
    } else {
        Body::from_stream(upstream.bytes_stream())
    };

    let mut out = Response::new(body);
    *out.status_mut() = status;
    let out_headers = out.headers_mut();
    if let Some(value) = content_type {
        out_headers.insert(header::CONTENT_TYPE, value);
    }
    if let Some(value) = content_length {
        out_headers.insert(header::CONTENT_LENGTH, value);
    }
    if let Some(value) = content_range {
        out_headers.insert(header::CONTENT_RANGE, value);
    }
    if let Some(value) = accept_ranges {
        out_headers.insert(header::ACCEPT_RANGES, value);
    }
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    out
}

pub async fn proxy_local_url_content(
    base_url: &str,
    rel_path: Option<&str>,
    query: Option<&str>,
    forbidden_ports: &[u16],
    method: Method,
    headers: HeaderMap,
) -> Response {
    let upstream_method = match method {
        Method::GET => reqwest::Method::GET,
        Method::HEAD => reqwest::Method::HEAD,
        _ => return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
    };
    let Ok(validated) = validate_local_url(base_url, forbidden_ports) else {
        return text_status(StatusCode::BAD_REQUEST, "Invalid local app URL");
    };
    let Ok(mut target_url) = Url::parse(&validated) else {
        return text_status(StatusCode::BAD_REQUEST, "Invalid local app URL");
    };
    if let Some(rel) = rel_path.filter(|path| !path.is_empty()) {
        if let Err(msg) = validate_proxy_rel_path(rel) {
            return text_status(StatusCode::FORBIDDEN, msg);
        }
        let encoded = encode_rel_path(rel);
        target_url.set_path(&format!("/{encoded}"));
        target_url.set_query(query.filter(|q| !q.is_empty()));
    } else if let Some(q) = query.filter(|q| !q.is_empty()) {
        target_url.set_query(Some(q));
    }
    target_url.set_fragment(None);

    let range_header = match extract_forward_range(&headers) {
        Ok(range) => range,
        Err((status, msg)) => return text_status(status, msg),
    };

    let mut req = LOOPBACK_PROXY_CLIENT.request(upstream_method, target_url);
    if let Some(range) = range_header {
        req = req.header(reqwest::header::RANGE, range);
    }
    if let Some(accept) = headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
    {
        req = req.header(reqwest::header::ACCEPT, accept);
    }

    match req.send().await {
        Ok(upstream) => build_proxied_response(upstream, &method, None),
        Err(_) => text_status(
            StatusCode::BAD_GATEWAY,
            "Failed to reach local workspace app server",
        ),
    }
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

fn map_proxy_method(method: &Method) -> Option<reqwest::Method> {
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

async fn serve_mesh_entry(
    State(state): State<AppServerState>,
    AxumPath((peer_id, app_id)): AxumPath<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    serve_mesh_content(state, peer_id, app_id, None, method, uri, headers).await
}

async fn serve_mesh_asset(
    State(state): State<AppServerState>,
    AxumPath((peer_id, app_id, rel_path)): AxumPath<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    serve_mesh_content(state, peer_id, app_id, Some(rel_path), method, uri, headers).await
}

async fn serve_mesh_content(
    state: AppServerState,
    peer_id: String,
    app_id: String,
    rel_path: Option<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let upstream_method = match method {
        Method::GET => reqwest::Method::GET,
        Method::HEAD => reqwest::Method::HEAD,
        _ => return text_status(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
    };
    if validate_path_segment(&peer_id, "peer_id").is_err()
        || validate_path_segment(&app_id, "app_id").is_err()
    {
        return text_status(StatusCode::BAD_REQUEST, "Invalid mesh app target");
    }
    if let Some(rel) = rel_path.as_deref().filter(|path| !path.is_empty()) {
        if let Err(msg) = validate_proxy_rel_path(rel) {
            return text_status(StatusCode::FORBIDDEN, msg);
        }
    }
    let range_header = match extract_forward_range(&headers) {
        Ok(range) => range,
        Err((status, msg)) => return text_status(status, msg),
    };

    let Some(mesh_handle) = state.mesh.lock().clone() else {
        return text_status(
            StatusCode::SERVICE_UNAVAILABLE,
            "Mesh transport unavailable",
        );
    };

    let peer_lookup = peer_id.clone();
    let mesh_for_client = mesh_handle.clone();
    let client_result = tokio::task::spawn_blocking(move || {
        let ((primary, alternatives), (instance_id, private_key)) = {
            let mesh = mesh_for_client.lock();
            let Some(paired) = mesh.paired_peers.get(&peer_lookup) else {
                return Err((StatusCode::NOT_FOUND, "Peer is not paired"));
            };
            if !mesh.peer_requests_allowed(&peer_lookup) {
                return Err((
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Peer authentication backoff active",
                ));
            }
            if !crate::mesh::types::is_supported_relay_protocol(paired.relay_protocol_version) {
                return Err((
                    StatusCode::UPGRADE_REQUIRED,
                    "Peer relay protocol requires update",
                ));
            }
            let Some(endpoints) = mesh.peer_route_endpoints(&peer_lookup) else {
                return Err((StatusCode::BAD_GATEWAY, "Peer has no routable address"));
            };
            let Some(credentials) = mesh.signing_credentials() else {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Mesh signing credentials unavailable",
                ));
            };
            (endpoints, credentials)
        };
        let token = crate::mesh::crown::sign_request_with_origin(
            &private_key,
            &instance_id,
            crate::mesh::crown::AuthenticatedOrigin::Owner,
        )
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to sign mesh request",
            )
        })?;
        Ok(crate::mesh::transport::PeerClient::new_signed_route(
            primary,
            alternatives,
            &token,
        ))
    })
    .await;

    let client = match client_result {
        Ok(Ok(client)) => client,
        Ok(Err((status, msg))) => return text_status(status, msg),
        Err(_) => {
            return text_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Mesh client lookup failed",
            )
        }
    };

    let encoded_app = encode_path_segment(&app_id);
    let mut target_path = match rel_path.as_deref().filter(|path| !path.is_empty()) {
        Some(rel) => format!("/api/apps/{encoded_app}/content/{}", encode_rel_path(rel)),
        None => format!("/api/apps/{encoded_app}/content"),
    };
    if let Some(query) = uri.query().filter(|q| !q.is_empty()) {
        target_path.push('?');
        target_path.push_str(query);
    }

    match client
        .open_relay_app_content(upstream_method, &target_path, range_header.as_deref())
        .await
    {
        Ok(upstream) => build_proxied_response(upstream, &method, Some((mesh_handle, peer_id))),
        Err(_) => text_status(StatusCode::GATEWAY_TIMEOUT, "Mesh peer unreachable"),
    }
}

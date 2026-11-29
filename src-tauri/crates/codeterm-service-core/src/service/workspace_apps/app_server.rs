use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{
    body::{Body, Bytes},
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};

use super::types::WorkspaceAppError;
use super::validation::{resolve_safe_file, PathResolveError};

const STREAM_CHUNK_BYTES: usize = 65536;
const BRIDGE_SCRIPT_PATH: &str = "/__domios/bridge.js";
const BRIDGE_SCRIPT_TAG: &str = "<script src=\"/__domios/bridge.js\"></script>";

const BRIDGE_JS: &str = r#"(function () {
  if (window.domios && window.domios.__bridgeReady) return;
  var PROTOCOL = "domios.app/1";
  var pathMatch = /^\/apps\/([^/]+)/.exec(window.location.pathname || "");
  var appId = pathMatch ? decodeURIComponent(pathMatch[1]) : null;
  var messageListeners = [];
  var themeListeners = [];
  var currentTheme = { mode: "dark", vars: {} };
  var hasTheme = false;

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    currentTheme = theme;
    hasTheme = true;
    api.theme = currentTheme;
    var root = document.documentElement;
    if (root) {
      if (typeof theme.mode === "string") {
        root.dataset.domiosTheme = theme.mode;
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
      if (data.theme && typeof data.theme === "object") {
        applyTheme(data.theme);
      }
    } else if (data.type === "domios:theme") {
      applyTheme(data.theme);
    } else if (data.type === "domios:message") {
      messageListeners.slice().forEach(function (cb) {
        try { cb(data.payload); } catch (_) {}
      });
    }
  });

  var api = {
    __bridgeReady: true,
    protocol: PROTOCOL,
    appId: appId,
    title: null,
    controllerTabId: null,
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

pub type DirSourceLookup = Arc<dyn Fn(&str) -> Option<(PathBuf, String)> + Send + Sync>;

#[derive(Clone)]
struct AppServerState {
    lookup: DirSourceLookup,
}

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
    lookup: DirSourceLookup,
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

    let router = build_router(AppServerState { lookup });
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
        .route("/apps/{app_id}", get(serve_entry))
        .route("/apps/{app_id}/", get(serve_entry))
        .route("/apps/{app_id}/{*rel_path}", get(serve_asset))
        .with_state(state)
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
    headers: HeaderMap,
) -> Response {
    let Some((root, entry)) = (state.lookup)(&app_id) else {
        return text_status(StatusCode::NOT_FOUND, "Workspace app not found");
    };
    serve_resolved_file(root, entry, method, headers).await
}

async fn serve_asset(
    State(state): State<AppServerState>,
    AxumPath((app_id, rel_path)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let Some((root, _)) = (state.lookup)(&app_id) else {
        return text_status(StatusCode::NOT_FOUND, "Workspace app not found");
    };
    serve_resolved_file(root, rel_path, method, headers).await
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

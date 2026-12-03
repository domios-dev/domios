use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{
    body::{Body, Bytes},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use codeterm_local_preview::{
    artifact_directive::canvas_file_paths,
    html_preview::{
        open_passive_media_file, passive_media_mime, read_local_preview_file_guarded,
        PassiveMediaSource,
    },
    PreviewPolicy, PreviewRoots,
};
use parking_lot::Mutex;
use serde_json::json;

use super::super::types::AppScope;
use super::storage::{board_file_path, read_board_file, CanvasBoardError};
use crate::service::{local_preview, ServiceContext};

const STREAM_CHUNK_BYTES: usize = 65536;

fn configured_secret_paths(svc: &ServiceContext) -> Vec<PathBuf> {
    svc.try_ext::<crate::config::ConfigState>()
        .map(|cfg| {
            cfg.lock()
                .api
                .preview_secret_paths
                .iter()
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default()
}

fn scope_workspace_cwd(svc: &ServiceContext, scope: &AppScope) -> Option<PathBuf> {
    let mux = svc.mux.read();
    match scope {
        AppScope::Tab { tab_id } => mux
            .get_tab(tab_id)
            .and_then(|t| t.cwd.as_deref())
            .map(PathBuf::from),
        AppScope::Team { team_id } => mux
            .team_workspace(team_id)
            .and_then(|ws_id| mux.get_workspace(&ws_id).and_then(|ws| ws.cwd.clone()))
            .map(PathBuf::from),
        AppScope::General => None,
    }
}

/// Builds a `codeterm-local-preview` `PreviewPolicy` strictly authorizing ONLY paths referenced
/// on this board, while preserving secret-path denylists, private roots, and symlink guards.
pub fn build_board_preview_policy(
    svc: &ServiceContext,
    scope: &AppScope,
    board_raw_json: &str,
) -> Result<PreviewPolicy, CanvasBoardError> {
    let referenced = canvas_file_paths(board_raw_json).ok_or_else(CanvasBoardError::old_format)?;
    let agent_pads = svc.agent_pad_data_dir.join("runtime").join("agent-pads");
    let own_pad = match scope {
        AppScope::Tab { tab_id } => local_preview::agent_pad_root(svc, tab_id),
        _ => None,
    };
    let policy = PreviewPolicy::for_context(
        HashSet::new(),
        PreviewRoots {
            configured: configured_secret_paths(svc),
            private: [crate::paths::data_dir(), svc.agent_pad_data_dir.clone()]
                .iter()
                .map(|path| {
                    PathBuf::from(crate::paths::strip_verbatim_prefix(&path.to_string_lossy()))
                })
                .collect(),
            // Never auto-authorize unreferenced upload buckets for a canvas board.
            uploads: Vec::new(),
            own_pad,
            agent_pads: Some(PathBuf::from(crate::paths::strip_verbatim_prefix(
                &agent_pads.to_string_lossy(),
            ))),
            workspace: scope_workspace_cwd(svc, scope),
            ssh: dirs::home_dir().map(|home| home.join(".ssh")),
        },
    )
    .map_err(CanvasBoardError::Internal)?;
    Ok(policy.with_canvas_items(referenced))
}

fn load_board_policy(
    svc: &ServiceContext,
    scope: &AppScope,
    board_id: &str,
) -> Result<PreviewPolicy, CanvasBoardError> {
    let apps_paths = super::super::paths::AppsPaths::from_service(svc);
    let path = board_file_path(apps_paths.root(), scope, board_id)?;
    let (_, raw) = read_board_file(&path)?;
    build_board_preview_policy(svc, scope, &raw)
}

pub fn read_board_artifact_sync(
    svc: &ServiceContext,
    scope: &AppScope,
    board_id: &str,
    path: &str,
    kind: &str,
) -> Result<local_preview::html_preview::LocalPreviewFile, CanvasBoardError> {
    let policy = load_board_policy(svc, scope, board_id)?;
    local_preview::read_with_policy(policy, path, kind)
        .map_err(|_| CanvasBoardError::NotFound("Artifact unavailable".into()))
}

pub fn read_board_html_sync(
    svc: &ServiceContext,
    scope: &AppScope,
    board_id: &str,
    path: &str,
) -> Result<local_preview::html_preview::LocalPreviewFile, CanvasBoardError> {
    let policy = load_board_policy(svc, scope, board_id)?;
    read_local_preview_file_guarded(path, "page", |req, canonical| {
        policy.authorize(req, canonical)
    })
    .map_err(|_| CanvasBoardError::NotFound("HTML page unavailable".into()))
}

pub fn open_board_passive_media_sync(
    svc: &ServiceContext,
    scope: &AppScope,
    board_id: &str,
    path: &str,
) -> Result<PassiveMediaSource, (StatusCode, &'static str)> {
    if passive_media_mime(Path::new(path)).is_none() {
        return Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported passive media type",
        ));
    }
    let policy = load_board_policy(svc, scope, board_id)
        .map_err(|_| (StatusCode::NOT_FOUND, "Media unavailable"))?;
    open_passive_media_file(path, &policy).map_err(|_| (StatusCode::NOT_FOUND, "Media unavailable"))
}

pub async fn serve_board_artifact(
    svc: Arc<ServiceContext>,
    scope: AppScope,
    board_id: String,
    path: String,
    kind: String,
) -> Response {
    let result = tokio::task::spawn_blocking(move || {
        read_board_artifact_sync(&svc, &scope, &board_id, &path, &kind)
    })
    .await;
    match result {
        Ok(Ok(file)) => {
            let mut resp = Json(file).into_response();
            let headers = resp.headers_mut();
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            resp
        }
        Ok(Err(CanvasBoardError::OldFormat(msg))) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "old_format", "message": msg })),
        )
            .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "not_found", "message": "Artifact unavailable" })),
        )
            .into_response(),
    }
}

pub async fn serve_board_html(
    svc: Arc<ServiceContext>,
    scope: AppScope,
    board_id: String,
    path: String,
) -> Response {
    let result =
        tokio::task::spawn_blocking(move || read_board_html_sync(&svc, &scope, &board_id, &path))
            .await;
    match result {
        Ok(Ok(file)) => {
            let mut resp = Json(file).into_response();
            let headers = resp.headers_mut();
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            headers.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("default-src 'none'; sandbox; frame-ancestors 'none'"),
            );
            resp
        }
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "not_found", "message": "HTML page unavailable" })),
        )
            .into_response(),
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
            end: size.checked_sub(1).ok_or(())?,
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

pub async fn serve_board_media(
    svc: Arc<ServiceContext>,
    scope: AppScope,
    board_id: String,
    path: String,
    method: Method,
    headers: HeaderMap,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (StatusCode::METHOD_NOT_ALLOWED, "Method not allowed").into_response();
    }
    let opened = tokio::task::spawn_blocking(move || {
        open_board_passive_media_sync(&svc, &scope, &board_id, &path)
    })
    .await;

    let source = match opened {
        Ok(Ok(source)) => source,
        Ok(Err((status, msg))) => {
            let mut resp = (
                status,
                Json(json!({ "error": "media_refused", "message": msg })),
            )
                .into_response();
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp.headers_mut().insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            return resp;
        }
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "Media read failed").into_response(),
    };

    let size = source.size;
    let mime = source.mime;
    let ranges: Vec<_> = headers.get_all(header::RANGE).iter().collect();
    let parsed_range = if ranges.len() > 1 {
        Err(())
    } else {
        ranges
            .first()
            .map(|val| val.to_str().map_err(|_| ()))
            .transpose()
            .and_then(|val| parse_byte_range(val, size))
    };

    let Ok(range) = parsed_range else {
        let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
        let h = resp.headers_mut();
        if let Ok(val) = HeaderValue::from_str(&format!("bytes */{size}")) {
            h.insert(header::CONTENT_RANGE, val);
        }
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        return resp;
    };

    let length = range.end - range.start + 1;
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        let shared = Arc::new(Mutex::new(source));
        let mut offset = range.start;
        let end = range.end;
        Body::from_stream(async_stream::stream! {
            while offset <= end {
                let count = (end - offset + 1).min(STREAM_CHUNK_BYTES as u64) as usize;
                let reader = Arc::clone(&shared);
                let current_offset = offset;
                let chunk = tokio::task::spawn_blocking(move || {
                    reader.lock().read_exact_at(current_offset, count)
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
    *response.status_mut() = if range.partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let h = response.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    if let Ok(val) = HeaderValue::from_str(&length.to_string()) {
        h.insert(header::CONTENT_LENGTH, val);
    }
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    if range.partial {
        if let Ok(val) =
            HeaderValue::from_str(&format!("bytes {}-{}/{}", range.start, range.end, size))
        {
            h.insert(header::CONTENT_RANGE, val);
        }
    }
    response
}

use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use parking_lot::Mutex;
use serde_json::json;
use tower::ServiceExt;

use super::{is_dot_segment, text_status, validate_proxy_rel_path, MAX_PROXY_BODY_BYTES};

pub type SecretsProxySlot = Arc<Mutex<Option<Router>>>;

pub fn strip_secrets_proxy_path(rel_path: &str) -> Option<&str> {
    let trimmed = rel_path.trim_start_matches('/');
    if trimmed == "api/secrets" {
        Some("")
    } else {
        trimmed.strip_prefix("api/secrets/")
    }
}

pub fn secrets_forbidden_response() -> Response {
    let mut response = (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": "forbidden",
            "message": "Secrets API is only available to secret-backend plugin apps"
        })),
    )
        .into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn build_sub_uri(raw_after_secrets: &str, query: Option<&str>) -> Result<Uri, ()> {
    let trimmed = raw_after_secrets.trim_start_matches('/');
    if trimmed.contains(['\\', '\0', '@']) || trimmed.chars().any(char::is_control) {
        return Err(());
    }
    if !trimmed.is_empty() && trimmed.split('/').any(is_dot_segment) {
        return Err(());
    }
    let path_part = if trimmed.is_empty() {
        "/".to_string()
    } else {
        format!("/{trimmed}")
    };
    let full = match query.filter(|q| !q.is_empty()) {
        Some(q) => format!("{path_part}?{q}"),
        None => path_part,
    };
    full.parse::<Uri>().map_err(|_| ())
}

/// Extract the percent-encoded sub-URI after `/apps/<app_id>/api/secrets` (loopback)
/// or `/api/apps/<app_id>/content/api/secrets` (Owner Mesh content route).
pub fn extract_secrets_sub_uri(uri: &Uri, content_route: bool) -> Result<Uri, ()> {
    let raw_path = uri.path();
    let after_prefix = if content_route {
        let rest = raw_path.strip_prefix("/api/apps/").ok_or(())?;
        let (_, after_id) = rest.split_once('/').ok_or(())?;
        after_id.strip_prefix("content/").ok_or(())?
    } else {
        let rest = raw_path.strip_prefix("/apps/").ok_or(())?;
        let (_, after_id) = rest.split_once('/').ok_or(())?;
        after_id
    };
    let after_secrets = if after_prefix == "api/secrets" {
        ""
    } else {
        after_prefix.strip_prefix("api/secrets/").ok_or(())?
    };
    build_sub_uri(after_secrets, uri.query())
}

/// Forward an authorized `./api/secrets/*` request directly to the daemon's in-process
/// secrets sub-router without exposing `CODETERM_API_TOKEN` or logging any payload.
pub async fn forward_secrets_request(
    router: Router,
    rel_path: &str,
    uri: &Uri,
    content_route: bool,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(msg) = validate_proxy_rel_path(rel_path) {
        return text_status(StatusCode::FORBIDDEN, msg);
    }
    let Ok(sub_uri) = extract_secrets_sub_uri(uri, content_route) else {
        return text_status(StatusCode::BAD_REQUEST, "Invalid secrets API path");
    };

    let body_bytes = if method == Method::GET || method == Method::HEAD {
        axum::body::Bytes::new()
    } else {
        match to_bytes(body, MAX_PROXY_BODY_BYTES).await {
            Ok(bytes) => bytes,
            Err(_) => return text_status(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
        }
    };

    let mut builder = Request::builder().method(method).uri(sub_uri);
    for header_name in [header::CONTENT_TYPE, header::ACCEPT] {
        if let Some(value) = headers.get(&header_name) {
            builder = builder.header(header_name, value.clone());
        }
    }
    let req = match builder.body(Body::from(body_bytes)) {
        Ok(req) => req,
        Err(_) => return text_status(StatusCode::BAD_REQUEST, "Invalid secrets proxy request"),
    };

    let mut response = match router.oneshot(req).await {
        Ok(resp) => resp,
        Err(err) => match err {},
    };
    let out_headers = response.headers_mut();
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

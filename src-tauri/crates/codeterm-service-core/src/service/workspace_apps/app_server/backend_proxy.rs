//! Reverse proxy from an app's site to its managed backend (and shared proxy helpers).

use axum::{
    body::{to_bytes, Body, Bytes},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::Response,
};
use url::Url;

use super::{
    inject_bridge_script, is_dot_segment, text_status, AppServerState, LOOPBACK_PROXY_CLIENT,
    MAX_HTML_INJECT_BYTES, MAX_PROXY_BODY_BYTES,
};

pub(super) fn note_proxy_agent_activity(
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

pub fn validate_proxy_rel_path(rel_path: &str) -> Result<(), &'static str> {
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

pub fn encode_path_segment(segment: &str) -> String {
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

pub fn encode_rel_path(rel_path: &str) -> String {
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

/// A backend never sets credentials or widens who may read it: the app's own frame is its only
/// legitimate browser caller, and it is same-origin, so CORS grants could only serve other sites.
fn is_stripped_backend_response_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "set-cookie" | "clear-site-data" | "service-worker-allowed"
    ) || lower.starts_with("access-control-")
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
                "host"
                    | "content-length"
                    | "accept-encoding"
                    | "cookie"
                    | "authorization"
                    | "x-codeterm-tab-id"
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

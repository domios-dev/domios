use axum::{
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

pub const BRIDGE_SCRIPT_PATH: &str = "/__domios/bridge.js";
const BRIDGE_SCRIPT_TAG: &str = "<script src=\"/__domios/bridge.js\"></script>";

pub const BRIDGE_JS: &str = include_str!("bridge.js");

pub(super) async fn serve_bridge_js() -> Response {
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

pub fn inject_bridge_script(html: &str) -> String {
    inject_bridge_and_base(html, None)
}

pub fn inject_bridge_and_base(html: &str, base_href: Option<&str>) -> String {
    let mut out = html.to_string();
    if let Some(href) = base_href.filter(|h| !h.is_empty()) {
        let lower = out.to_ascii_lowercase();
        if !lower.contains("<base ") && !lower.contains("<base>") {
            let base_tag = format!("<base href=\"{href}\" />");
            if let Some(head_pos) = lower.find("<head>") {
                let insert_at = head_pos + "<head>".len();
                out.insert_str(insert_at, &base_tag);
            } else if let Some(head_close) = lower.find("</head>") {
                out.insert_str(head_close, &base_tag);
            } else {
                out.insert_str(0, &base_tag);
            }
        }
    }
    if out.contains(BRIDGE_SCRIPT_PATH) {
        return out;
    }
    let lower = out.to_ascii_lowercase();
    if let Some(pos) = lower.find("</head>") {
        let mut injected = String::with_capacity(out.len() + BRIDGE_SCRIPT_TAG.len());
        injected.push_str(&out[..pos]);
        injected.push_str(BRIDGE_SCRIPT_TAG);
        injected.push_str(&out[pos..]);
        injected
    } else {
        let mut injected = String::with_capacity(out.len() + BRIDGE_SCRIPT_TAG.len());
        injected.push_str(BRIDGE_SCRIPT_TAG);
        injected.push_str(&out);
        injected
    }
}

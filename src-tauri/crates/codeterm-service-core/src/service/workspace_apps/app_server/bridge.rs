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

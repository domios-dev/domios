use axum::{
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

pub const BRIDGE_SCRIPT_PATH: &str = "/__domios/bridge.js";
const BRIDGE_SCRIPT_TAG: &str = "<script src=\"/__domios/bridge.js\"></script>";

/// Served only through [`bridge_js_for`], bound to this instance's Domios UI.
const BRIDGE_JS: &str = include_str!("bridge.js");
/// Replaced with the JSON list of Domios UI origins the bridge may talk to.
const HOST_ORIGINS_PLACEHOLDER: &str = "/*__DOMIOS_HOST_ORIGINS__*/[]";
/// Replaced for sandboxed `/app-frames/<ticket>/` frames with the per-frame secret nonce.
const FRAME_NONCE_PLACEHOLDER: &str = "/*__DOMIOS_FRAME_NONCE__*/null";
/// Replaced for sandboxed `/app-frames/<ticket>/` frames with the concrete app id.
const FRAME_APP_ID_PLACEHOLDER: &str = "/*__DOMIOS_FRAME_APP_ID__*/null";

/// The bridge script bound to this instance's Domios UI origins.
pub(super) fn bridge_js_for(host_origins: &[String]) -> String {
    let origins = serde_json::to_string(host_origins).unwrap_or_else(|_| "[]".into());
    BRIDGE_JS.replacen(HOST_ORIGINS_PLACEHOLDER, &origins, 1)
}

/// The bridge script bound to one sandboxed remote app frame (`nonce` + `app_id`).
pub fn render_remote_frame_bridge_js(host_origins: &[String], nonce: &str, app_id: &str) -> String {
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "null".into());
    let app_id_json = serde_json::to_string(app_id).unwrap_or_else(|_| "null".into());
    bridge_js_for(host_origins)
        .replacen(FRAME_NONCE_PLACEHOLDER, &nonce_json, 1)
        .replacen(FRAME_APP_ID_PLACEHOLDER, &app_id_json, 1)
}

/// Rewrites the injected desktop bridge `<script>` tag to a ticket-scoped path, or injects it.
pub fn rewrite_bridge_script_src(html: &str, bridge_path: &str) -> String {
    let tag = format!("<script src=\"{bridge_path}\"></script>");
    if html.contains(&tag) {
        return html.to_owned();
    }
    if html.contains(BRIDGE_SCRIPT_TAG) {
        return html.replacen(BRIDGE_SCRIPT_TAG, &tag, 1);
    }
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.find("</head>") {
        let mut injected = String::with_capacity(html.len() + tag.len());
        injected.push_str(&html[..pos]);
        injected.push_str(&tag);
        injected.push_str(&html[pos..]);
        injected
    } else {
        let mut injected = String::with_capacity(html.len() + tag.len());
        injected.push_str(&tag);
        injected.push_str(html);
        injected
    }
}

pub(super) async fn serve_bridge_js(host_origins: &super::AppHostOrigins) -> Response {
    let script = bridge_js_for(host_origins.origins());
    let mut response = (StatusCode::OK, script).into_response();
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

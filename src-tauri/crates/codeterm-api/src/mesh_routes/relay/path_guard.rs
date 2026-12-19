/// Rejects relay paths that could leave `/api/` on loopback (userinfo, schemes,
/// protocol-relative) or re-resolve to another tab (dot segments, backslashes).
pub(super) fn validate_relay_path(path: &str) -> Result<(), String> {
    if !path.starts_with("/api/") {
        return Err(format!("Relay path must start with /api/: {path}"));
    }
    if path.contains('@') {
        return Err(format!(
            "Relay path must not contain '@' (SSRF via userinfo): {path}"
        ));
    }
    if path.starts_with("//") {
        return Err(format!(
            "Relay path must not start with // (protocol-relative): {path}"
        ));
    }
    let bare = codeterm_service_core::api_support::access_policy::request_path(path);
    if bare == "/api/mesh/relay"
        || codeterm_service_core::api_support::access_policy::is_local_only_path(bare)
    {
        return Err(format!("Relay target is local-only or nested: {path}"));
    }
    if bare.contains('\\') || bare.split('/').any(is_dot_segment) {
        return Err(format!(
            "Relay path must not contain dot segments or backslashes: {path}"
        ));
    }
    // Block explicit scheme prefixes embedded in the path (e.g. /api/http://evil).
    for scheme in &["http://", "https://", "file://", "ftp://", "data:"] {
        if path.contains(scheme) {
            return Err(format!(
                "Relay path must not contain scheme '{scheme}': {path}"
            ));
        }
    }
    Ok(())
}

pub(super) fn is_runtime_login_code_relay(
    method: &str,
    path: &str,
    body: &serde_json::Value,
) -> bool {
    let bare = path.split('?').next().unwrap_or(path);
    method.eq_ignore_ascii_case("POST")
        && bare.starts_with("/api/tabs/")
        && bare.ends_with("/agent/runtime/login")
        && (body.get("action").and_then(serde_json::Value::as_str) == Some("code")
            || body.get("code").is_some_and(|value| !value.is_null()))
}

pub(super) fn refuse_non_owner_login_code(
    allowed: bool,
    is_login_code: bool,
    body: &mut serde_json::Value,
) -> Result<(), (axum::http::StatusCode, String)> {
    if is_login_code && !allowed {
        zeroize_login_body(body);
        return Err((
            axum::http::StatusCode::FORBIDDEN,
            "Only the local owner may submit a remote sign-in code".into(),
        ));
    }
    Ok(())
}

pub(super) fn is_legacy_workspace_app_path(bare: &str) -> bool {
    let Some(rest) = bare.strip_prefix("/api/workspaces/") else {
        return false;
    };
    let mut parts = rest.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(ws), Some("apps"), Some(slug), None) if !ws.is_empty() && !slug.is_empty()
    )
}

pub(super) fn is_plugin_package_path(bare: &str) -> bool {
    if matches!(
        bare,
        "/api/plugins/export" | "/api/plugins/import" | "/api/plugins/import/preview"
    ) {
        return true;
    }
    let Some(rest) = bare.strip_prefix("/api/plugins/") else {
        return false;
    };
    let mut parts = rest.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(id), Some("export"), None) if !id.is_empty()
    )
}

pub(super) fn is_workspace_app_path(path: &str) -> bool {
    let bare = codeterm_service_core::api_support::access_policy::request_path(path);
    bare == "/api/apps"
        || bare.starts_with("/api/apps/")
        || bare == "/api/browser/runtime"
        || bare.starts_with("/api/browser/runtime/")
        || bare == "/api/canvas/boards"
        || bare.starts_with("/api/canvas/boards/")
        || is_legacy_workspace_app_path(bare)
        || is_plugin_package_path(bare)
}

pub(super) fn is_local_only_workspace_app_path(bare: &str) -> bool {
    bare == "/api/apps/local-origin"
        || (bare.starts_with("/api/apps/")
            && (bare.ends_with("/remote-frame") || bare.ends_with("/remote-frame/revoke")))
}

pub(super) fn preflight_outbound(
    identity: &crate::auth::CallerIdentity,
    headers: &axum::http::HeaderMap,
    req: &mut super::PeerRelayCommand,
) -> Result<bool, (axum::http::StatusCode, String)> {
    let is_local = matches!(identity, crate::auth::CallerIdentity::Local);
    if is_workspace_app_path(&req.path) {
        let bare = codeterm_service_core::api_support::access_policy::request_path(&req.path);
        if is_local_only_workspace_app_path(bare) {
            return Err((
                axum::http::StatusCode::FORBIDDEN,
                "Workspace app frame endpoint is local-only".into(),
            ));
        }
        if !is_local || headers.contains_key("x-codeterm-tab-id") {
            return Err((
                axum::http::StatusCode::FORBIDDEN,
                "Remote agents and Neighbors cannot access workspace apps over Mesh".into(),
            ));
        }
    }
    let is_login_code = is_runtime_login_code_relay(&req.method, &req.path, &req.body);
    refuse_non_owner_login_code(is_local, is_login_code, &mut req.body)?;
    Ok(is_login_code)
}

/// An answer to a prompt always counts: this side cannot know that it is a password.
fn answers_prompt(method: &str, path: &str) -> bool {
    let bare = path.split('?').next().unwrap_or(path);
    method.eq_ignore_ascii_case("POST")
        && bare.starts_with("/api/tabs/")
        && bare.ends_with("/prompt/respond")
}

fn is_sensitive_relay(method: &str, path: &str, body: &serde_json::Value) -> bool {
    let bare = path.split('?').next().unwrap_or(path);
    is_runtime_login_code_relay(method, path, body)
        || answers_prompt(method, path)
        || (method.eq_ignore_ascii_case("POST") && bare == "/api/secure-input/deliver")
}

pub(super) fn zeroize_if_sensitive(method: &str, path: &str, body: &mut serde_json::Value) {
    if answers_prompt(method, path) {
        if let Some(text) = body.get_mut("text") {
            // Moved, not copied, under a key the shared wiper knows.
            zeroize_login_body(&mut serde_json::json!({ "value": text.take() }));
        }
    }
    if is_sensitive_relay(method, path, body) {
        zeroize_login_body(body);
    }
}

pub(super) fn zeroize_login_body(body: &mut serde_json::Value) {
    codeterm_service_core::service::secure_input::zeroize_secure_input_json_value(body);
}

fn is_dot_segment(segment: &str) -> bool {
    matches!(
        segment.to_ascii_lowercase().replace("%2e", ".").as_str(),
        "." | ".."
    )
}

#[cfg(test)]
mod tests;

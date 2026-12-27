use axum::{
    extract::Request,
    http::{Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GateDecision {
    Allow,
    QuietHookOk,
    RejectShuttingDown,
}

pub(crate) fn classify_request(shutting_down: bool, method: &Method, path: &str) -> GateDecision {
    if !shutting_down {
        return GateDecision::Allow;
    }
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) || path == "/api/app/quit" {
        return GateDecision::Allow;
    }
    if is_tab_hook_path(path) {
        return GateDecision::QuietHookOk;
    }
    GateDecision::RejectShuttingDown
}

fn is_tab_hook_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/tabs/") else {
        return false;
    };
    let Some((tab_id, event)) = rest.split_once("/hook/") else {
        return false;
    };
    !tab_id.is_empty() && !tab_id.contains('/') && !event.is_empty()
}

pub(crate) async fn middleware(request: Request, next: Next) -> Response {
    match classify_request(
        codeterm_service_core::crash::shutdown::is_shutting_down(),
        request.method(),
        request.uri().path(),
    ) {
        GateDecision::Allow => next.run(request).await,
        GateDecision::QuietHookOk => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "shutting_down": true })),
        )
            .into_response(),
        GateDecision::RejectShuttingDown => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": "server is shutting down" })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_gate_rejects_mutations_with_503_while_allowing_hooks_and_quit() {
        assert_eq!(
            classify_request(false, &Method::POST, "/api/tabs/t1/chat-send"),
            GateDecision::Allow
        );
        for (method, path) in [
            (Method::POST, "/api/tabs/t1/chat-send"),
            (Method::POST, "/api/mem/save"),
            (Method::DELETE, "/api/tabs/t1"),
            (Method::PUT, "/api/config"),
            (Method::PATCH, "/api/workspaces/w1"),
        ] {
            assert_eq!(
                classify_request(true, &method, path),
                GateDecision::RejectShuttingDown,
                "{method} {path}"
            );
        }
        for path in [
            "/api/tabs/t1/hook/stop",
            "/api/tabs/t1/hook/provider_event",
            "/api/tabs/t1/hook/permission",
        ] {
            assert_eq!(
                classify_request(true, &Method::POST, path),
                GateDecision::QuietHookOk,
                "{path}"
            );
        }
        assert_eq!(
            classify_request(true, &Method::POST, "/api/app/quit"),
            GateDecision::Allow
        );
        assert_eq!(
            classify_request(true, &Method::GET, "/api/health"),
            GateDecision::Allow
        );
    }
}

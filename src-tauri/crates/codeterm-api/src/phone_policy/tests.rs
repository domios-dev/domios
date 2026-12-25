use super::is_phone_route_allowed;
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
};
use codeterm_neighbors_service::service::account_mesh::tailnet::TailnetListener;
use codeterm_service_core::{
    mesh::account_mesh::AccountPresence, multiplexer::state::MultiplexerState,
    service::test_fixture::ServiceFixture,
};
use regex::Regex;
use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::path::Path;
use tower::ServiceExt;

use crate::routes::create_router;

const EXPECTED_ALLOWED: &[(Method, &str)] = &[
    (Method::GET, "/api/health"),
    (Method::GET, "/api/mux/state"),
    (Method::GET, "/api/agents/providers"),
    (Method::GET, "/api/events/stream"),
    (Method::GET, "/api/notifications"),
    (Method::GET, "/api/tabs/{id}/chat-send"),
    (Method::GET, "/api/tabs/{id}/media/{lease}"),
    (Method::POST, "/api/attachments/upload"),
    (Method::POST, "/api/tabs/{id}/chat-raw/start"),
    (Method::POST, "/api/tabs/{id}/chat-raw/stop"),
    (Method::POST, "/api/tabs/{id}/chat-raw/backfill"),
    (Method::POST, "/api/tabs/{id}/chat-raw/history"),
    (Method::POST, "/api/tabs/{id}/chat-raw/resume"),
    (Method::POST, "/api/tabs/{id}/chat-send"),
    (Method::POST, "/api/tabs/{id}/chat-send/admissions"),
    (Method::POST, "/api/tabs/{id}/stop"),
    (Method::POST, "/api/tabs/{id}/prompt/respond"),
    (
        Method::POST,
        "/api/tabs/{id}/agent/runtime/questions/{item}/answer",
    ),
    (Method::POST, "/api/notifications/{id}/answer"),
    (Method::POST, "/api/tabs/{id}/agent/switch-provider"),
    (Method::POST, "/api/tabs/{id}/agent/restart"),
    (Method::POST, "/api/tabs/{id}/media/lease"),
    (Method::POST, "/api/dictation/start"),
    (Method::POST, "/api/dictation/{session}/frame/{sequence}"),
    (Method::POST, "/api/dictation/{session}/finish/{sequence}"),
    (Method::POST, "/api/dictation/{session}/cancel"),
];

fn collect_rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n == "tests") {
                continue;
            }
            collect_rs_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs")
            && !path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.contains("test"))
        {
            out.push(path);
        }
    }
}

fn collect_registered_api_routes() -> BTreeSet<String> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&manifest_dir, &mut files);
    let route_re = Regex::new(r#"\.route\(\s*"(/api/[^"]+)""#).unwrap();
    let mut routes = BTreeSet::new();
    for file in files {
        let Ok(content) = std::fs::read_to_string(&file) else {
            continue;
        };
        for caps in route_re.captures_iter(&content) {
            if let Some(m) = caps.get(1) {
                routes.insert(m.as_str().to_string());
            }
        }
    }
    for constant in [
        crate::mobile_pairing_routes::EXCHANGE_PATH,
        crate::stream_mux::ws::WS_PATH,
        crate::stream_mux::ws::WS_TICKET_PATH,
        codeterm_service_core::service::web_access::PEBBLE_WEBHOOK_PATH,
        crate::inbound_webhook::ci::PATH,
    ] {
        routes.insert(constant.to_string());
    }
    routes
}

fn instantiate_route(pattern: &str) -> String {
    let mut out = String::new();
    let mut rest = pattern;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let Some(end) = rest[start..].find('}') else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        };
        let param = &rest[start + 1..start + end];
        if param.starts_with('*') {
            out.push_str("sample/file");
        } else if param == "lease" {
            out.push_str(&"a".repeat(64));
        } else if param.contains("sequence") || param.contains("seq") {
            out.push_str("1");
        } else {
            out.push_str("sample-id");
        }
        rest = &rest[start + end + 1..];
    }
    out.push_str(rest);
    out
}

#[test]
fn table_walks_all_registered_routes_and_refuses_everything_outside_allow_list() {
    let routes = collect_registered_api_routes();
    assert!(
        routes.len() >= 100,
        "route scanner must find registered API routes (found {})",
        routes.len()
    );

    let expected_concrete: BTreeSet<(String, String)> = EXPECTED_ALLOWED
        .iter()
        .map(|(method, pattern)| (method.as_str().to_string(), instantiate_route(pattern)))
        .collect();

    for (method, pattern) in EXPECTED_ALLOWED {
        let concrete = instantiate_route(pattern);
        assert!(
            is_phone_route_allowed(method, &concrete),
            "expected allow-listed route to be permitted: {method} {concrete} (pattern {pattern})"
        );
    }

    let methods = [
        Method::GET,
        Method::POST,
        Method::PUT,
        Method::PATCH,
        Method::DELETE,
    ];
    for pattern in &routes {
        let concrete = instantiate_route(pattern);
        for method in &methods {
            let key = (method.as_str().to_string(), concrete.clone());
            let should_allow = expected_concrete.contains(&key);
            assert_eq!(
                is_phone_route_allowed(method, &concrete),
                should_allow,
                "unexpected phone allow-list decision for {method} {concrete} (pattern {pattern})"
            );
        }
    }

    // Path traversal and malformed segments must never bypass the allow-list.
    for bad in [
        "/api/tabs/../config",
        "/api/tabs/%2e%2e/chat-send",
        "/api/tabs/tab-1/chat-send/extra",
        "/api/tabs/tab-1/media/not-a-64-hex-lease",
        "/api/dictation/sess-1/frame/notanumber",
        "/api/notifications/../clear",
    ] {
        assert!(!is_phone_route_allowed(&Method::GET, bad), "refuse {bad}");
        assert!(!is_phone_route_allowed(&Method::POST, bad), "refuse {bad}");
    }
    assert!(!is_phone_route_allowed(
        &Method::GET,
        "/api/tabs/tab-1/media/lease"
    ));
}

#[tokio::test]
async fn router_enforces_default_deny_for_phone_tokens_across_privileged_routes() {
    let fixture = ServiceFixture::new(MultiplexerState::empty());
    let state = crate::test_support::app_state(&fixture);
    {
        let mut cfg = state.config.lock();
        cfg.api.token = Some("owner-secret".into());
        cfg.mesh.enabled = true;
    }
    {
        let mut mesh = state.mesh.lock();
        let mut account = mesh.account_state().clone();
        account.presence = AccountPresence::Unavailable;
        mesh.apply_account_state(account);
    }
    let created = state.svc.phone_pairing.create_code();
    let exchanged = state
        .svc
        .phone_pairing
        .exchange_code(
            "100.64.0.42".parse().unwrap(),
            &created.code,
            Some("Samsung A53"),
        )
        .unwrap();
    let app = create_router(state);

    let send = |method: &str, uri: &str| {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {}", exchanged.token))
            .body(Body::empty())
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(
            "100.64.0.42:55555".parse::<SocketAddr>().unwrap(),
        ));
        req.extensions_mut().insert(TailnetListener);
        req
    };

    let denied_routes = [
        ("GET", "/api/config"),
        ("PATCH", "/api/config"),
        ("GET", "/api/secrets/status"),
        ("GET", "/api/secrets/items"),
        ("POST", "/api/secrets/items/foo/value"),
        ("GET", "/api/network"),
        ("GET", "/api/network/web-token"),
        ("POST", "/api/network/serve/enable"),
        ("POST", "/api/network/serve/disable"),
        ("POST", "/api/mobile/pair/codes"),
        ("GET", "/api/mobile/phones"),
        ("DELETE", "/api/mobile/phones/p-1"),
        ("GET", "/api/services"),
        ("POST", "/api/services"),
        ("POST", "/api/mesh/enabled"),
        ("POST", "/api/mesh/peers/p-1/access"),
        ("GET", "/api/mesh/inventory"),
        ("POST", "/api/update/install"),
        ("POST", "/api/app/restart"),
        ("POST", "/api/app/quit"),
        ("POST", "/api/plugins/action"),
        ("GET", "/api/shells"),
        ("POST", "/api/tabs"),
        ("POST", "/api/tabs/tab-1/exec"),
        ("POST", "/api/pty/spawn"),
        ("POST", "/api/pty/p-1/write"),
        ("GET", "/api/pty/p-1/read"),
        ("POST", "/api/cli/rpc"),
        ("GET", "/api/fs/list-dir"),
        ("GET", "/api/crons"),
        ("POST", "/api/crons"),
        ("GET", "/api/webhooks"),
        ("POST", "/api/stream-mux/ws-ticket"),
        ("GET", "/api/stream-mux"),
        ("GET", "/api/output/stream"),
        ("GET", "/api/tabs/tab-1/output/stream"),
        ("GET", "/api/tabs/tab-1/media/lease"),
        ("DELETE", "/api/tabs/tab-1/media/lease"),
        ("POST", "/api/tabs/tab-1/preview/read"),
        ("GET", "/api/debug/clock"),
        ("GET", "/api/identify"),
        ("POST", "/api/notifications"),
        ("POST", "/api/notifications/clear"),
        ("DELETE", "/api/notifications/n-1"),
        ("GET", "/api/some-future-unlisted-route"),
    ];

    for (method, uri) in denied_routes {
        let res = app.clone().oneshot(send(method, uri)).await.unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "phone must be refused with 403 on {method} {uri}"
        );
    }

    // Allow-listed routes pass auth_middleware (never 401/403 from auth).
    for (method, uri) in [
        ("GET", "/api/health"),
        ("GET", "/api/mux/state"),
        ("GET", "/api/agents/providers"),
        ("GET", "/api/notifications"),
    ] {
        let res = app.clone().oneshot(send(method, uri)).await.unwrap();
        assert_eq!(
            res.status(),
            StatusCode::OK,
            "allow-listed route should succeed for phone: {method} {uri}"
        );
    }
}

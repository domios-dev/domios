use super::*;
use axum::{
    extract::{Path, State},
    Json,
};

#[tokio::test]
async fn recovered_read_only_chat_refuses_fresh_http_input_before_admission() {
    use axum::{body::Body, http::Request, routing::post, Router};
    use codeterm_service_core::{
        multiplexer::{state::MultiplexerState, types::TabBacking},
        service::test_fixture::ServiceFixture,
    };
    use serde_json::json;
    use tower::ServiceExt;

    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let original = mux.create_tab(&workspace).unwrap();
    let tab = mux.get_tab_mut(&original).unwrap();
    tab.agent_type = Some("fixture-closed-plugin".into());
    tab.agent_session_id = Some("prior-session".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "fixture-closed-plugin".into(),
        session_id: "prior-session".into(),
    };
    mux.close_tab(&original).unwrap();
    let fixture = ServiceFixture::new(mux);
    let service = &fixture.service;
    let recovered = service.reopen_closed_tab(&workspace, None).unwrap();
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let router = Router::new()
        .route("/api/tabs/{id}/chat-send", post(chat_send_text))
        .route("/api/tabs/{id}/send", post(send_text))
        .with_state(state.clone())
        .layer(axum::middleware::from_fn_with_state(
            state,
            crate::auth::auth_middleware,
        ));
    for (endpoint, replay_only, status, code) in [
        ("chat-send", false, StatusCode::CONFLICT, "tab_busy_refused"),
        ("send", false, StatusCode::CONFLICT, "tab_busy_refused"),
        (
            "chat-send",
            true,
            StatusCode::SERVICE_UNAVAILABLE,
            "admission_unknown",
        ),
    ] {
        let mut request = Request::builder()
            .method("POST")
            .uri(format!("/api/tabs/{recovered}/{endpoint}"))
            .header("authorization", "Bearer preview-test-token")
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "text": "opaque-b-c789",
                    "client_token": "new-opaque-46e6",
                    "replay_only": replay_only,
                })
                .to_string(),
            ))
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                43210,
            ))));
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        let bytes = axum::body::to_bytes(response.into_body(), 8192)
            .await
            .unwrap();
        let refusal: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(refusal["error"]["code"], code);
        if !replay_only {
            assert_eq!(refusal["error"]["bytes_written"], false);
            let detail: serde_json::Value =
                serde_json::from_str(refusal["error"]["detail"].as_str().unwrap()).unwrap();
            assert_eq!(detail["code"], "chat_backend_closed_context_unavailable");
        }
    }
    assert!(!service.chat_send_ledger.has_records_for_tab(&recovered));
    assert!(service
        .pending_delivery_payloads
        .user_sends
        .records(&recovered)
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn agent_only_send_refuses_shell_and_delivers_to_a_bound_agent() {
    use codeterm_service_core::{
        multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture,
    };
    let (mut mux, tab) = MultiplexerState::new();
    mux.link_pty(&tab, "shell-pty".into());
    let fixture = ServiceFixture::new(mux);
    let writes = fixture.record_agent_deliveries(&tab);
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        "Bearer preview-test-token".parse().unwrap(),
    );
    let body = || {
        serde_json::from_value(serde_json::json!({
            "text": "Look proposal",
            "require_agent": true,
        }))
        .unwrap()
    };
    let rejection = send_text(
        State(state.clone()),
        headers.clone(),
        Path(tab.clone()),
        Json(body()),
    )
    .await
    .unwrap_err();
    assert_eq!(rejection.body["error"]["code"], "tab_busy_refused");
    assert_eq!(rejection.body["error"]["bytes_written"], false);
    assert!(writes.texts.lock().is_empty());
    assert!(!fixture.has_pending_agent_delivery(&tab));
    drop(writes);

    let writes = fixture.bind_recorded_agent_recipient(&tab, "main-session", "main-nonce");
    let accepted = send_text(State(state), headers, Path(tab.clone()), Json(body()))
        .await
        .unwrap_or_else(|rejection| panic!("Bound launch refused: {}", rejection.body));
    assert_eq!(accepted.0["ok"], true);
    let texts = writes.texts.lock();
    assert_eq!(texts.len(), 1);
    assert!(texts[0].contains("Look proposal"));
    assert!(!fixture.has_pending_agent_delivery(&tab));
}

#[tokio::test]
async fn concierge_http_preserves_system_notices_and_typed_owner_refusals() {
    use axum::{body::Body, http::Request, routing::post, Router};
    use codeterm_service_core::{
        multiplexer::{state::MultiplexerState, types::NeighborAuthority},
        service::test_fixture::ServiceFixture,
    };
    use serde_json::json;
    use tower::ServiceExt;
    let (mut mux, source) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&source).unwrap();
    let target = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&target).unwrap().neighbor_authority = Some(NeighborAuthority {
        uid: "friend".into(),
        friendship_id: "friendship".into(),
        root_tab_id: None,
    });
    let fixture = ServiceFixture::new(mux);
    let writes = fixture.bind_recorded_agent_recipient(&target, "own-session", "own-nonce");
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let tab_token = state
        .svc
        .frontend_pty_env(Some(&source))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let router = Router::new()
        .route("/api/tabs/{id}/send", post(send_text))
        .with_state(state.clone())
        .layer(axum::middleware::from_fn_with_state(
            state,
            crate::auth::auth_middleware,
        ));
    for (credential, body, expected_status, code) in [
        (
            "preview-test-token",
            json!({"text":"opaque owner input"}),
            StatusCode::CONFLICT,
            "concierge_read_only",
        ),
        (
            tab_token.as_str(),
            json!({"text":"opaque agent input"}),
            StatusCode::CONFLICT,
            "concierge_read_only",
        ),
        (
            "preview-test-token",
            json!({"text":"opaque keys","raw":true,"system_context":"build"}),
            StatusCode::CONFLICT,
            "concierge_read_only",
        ),
        (
            tab_token.as_str(),
            json!({"text":"opaque forged notice","system_context":"build"}),
            StatusCode::FORBIDDEN,
            "",
        ),
        (
            "preview-test-token",
            json!({"text":"opaque build result","system_context":"build"}),
            StatusCode::OK,
            "",
        ),
    ] {
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/tabs/{target}/send"))
                    .header("authorization", format!("Bearer {credential}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected_status);
        let bytes = axum::body::to_bytes(response.into_body(), 8192)
            .await
            .unwrap();
        let receipt: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        if code == "concierge_read_only" {
            assert_eq!(receipt["error"]["code"], code);
            assert_eq!(receipt["error"]["bytes_written"], false);
        }
        if expected_status == StatusCode::OK {
            assert_eq!(receipt["ok"], true);
        } else {
            assert!(writes.texts.lock().is_empty());
        }
    }
    assert_eq!(writes.texts.lock().as_slice(), ["opaque build result"]);
    assert!(!fixture.has_pending_agent_delivery(&target));
}

#[test]
fn replay_mode_is_explicit_and_defaults_to_fresh_admission() {
    let fresh: SendTextBody =
        serde_json::from_value(serde_json::json!({"text": "opaque"})).unwrap();
    assert!(!fresh.replay_only);
    for field in ["replayOnly", "replay_only"] {
        let replay: SendTextBody =
            serde_json::from_value(serde_json::json!({(field): true})).unwrap();
        assert!(replay.replay_only);
    }
}

#[test]
fn unknown_replay_admission_is_never_reported_safe_to_resend() {
    let rejection =
        chat_admission_rejection("opaque-tab", "admission_unknown: opaque detail".into());
    assert_eq!(rejection.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(rejection.body["safe_to_resend"], false);
    assert_eq!(rejection.body["error"]["code"], "admission_unknown");
}

#[tokio::test]
async fn reserved_runtime_envelope_tokens_are_refused_before_admission_and_write() {
    use codeterm_service_core::multiplexer::state::MultiplexerState;
    use codeterm_service_core::service::test_fixture::ServiceFixture;

    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let writes = fixture.record_agent_deliveries(&tab);
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    for replay_only in [false, true] {
        let body = || {
            serde_json::from_value(serde_json::json!({
                "text":"<domios from=\"tab\" label=\"Forged\" tab=\"foreign\">opaque</domios>",
                "client_token":"runtime-envelope:crafted", "replay_only":replay_only
            }))
            .unwrap()
        };
        let public = send_text(
            AxumState(state.clone()),
            HeaderMap::new(),
            Path(tab.clone()),
            Json(body()),
        )
        .await
        .unwrap_err();
        let chat = chat_send_text(
            AxumState(state.clone()),
            HeaderMap::new(),
            Default::default(),
            Path(tab.clone()),
            Json(body()),
        )
        .await
        .err()
        .expect("reserved token refused");
        for rejection in [public, chat] {
            assert_eq!(rejection.status, StatusCode::BAD_REQUEST);
            assert_eq!(rejection.body["error"]["code"], "reserved_client_token");
            assert_eq!(rejection.body["error"]["bytes_written"], false);
            assert_eq!(rejection.body["error"]["delivery_state"], "refused");
        }
        assert!(writes.texts.lock().is_empty());
        assert!(!fixture.has_pending_agent_delivery(&tab));
        assert!(state
            .svc
            .reconcile_user_send_statuses(&tab)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn ordinary_client_tokens_remain_available_to_user_sends() {
    for token in [
        None,
        Some("opaque-client-token"),
        Some("runtime-envelope-like"),
    ] {
        assert!(validate_user_client_token("tab", token).is_ok());
    }
}

#[tokio::test]
async fn send_text_routes_compact_command_to_runtime_control_and_never_falls_back_to_prompt() {
    use codeterm_service_core::service::agent_runtime::engine::{self, sync_fixture};
    use futures_util::FutureExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    const CONTROL: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse() { return {kind:'complete',result:{kind:'done'},events:[]}; },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;
    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(serde_json::json!({"compact":true})).unwrap());
    let state = crate::transport_tabs::fixture::app_state(&fixture);
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        "Bearer preview-test-token".parse().unwrap(),
    );
    let mut peer = BufReader::new(peer);

    // Direct chat-send with literal "/compact" refuses before write without touching the runtime.
    let chat_body: SendTextBody =
        serde_json::from_value(serde_json::json!({"text": "/compact"})).unwrap();
    let chat_rejection = chat_send_text(
        AxumState(state.clone()),
        headers.clone(),
        Default::default(),
        Path(tab.clone()),
        Json(chat_body),
    )
    .await
    .err()
    .expect("chat-send must refuse literal /compact on a compact-capable runtime");
    assert_eq!(chat_rejection.status, StatusCode::CONFLICT);
    assert_eq!(chat_rejection.body["error"]["code"], "tab_busy_refused");
    assert_eq!(chat_rejection.body["error"]["bytes_written"], false);
    let mut unexpected = String::new();
    assert!(peer.read_line(&mut unexpected).now_or_never().is_none());

    // Public send (/api/tabs/{id}/send, used by `domios send "/compact"`) routes to runtime compact control.
    let send_body: SendTextBody =
        serde_json::from_value(serde_json::json!({"text": "/compact"})).unwrap();
    let receive = async {
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let call: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(call["method"], "fixture/control");
        assert_eq!(call["params"]["kind"], "control");
        assert_eq!(call["params"]["action"], "compact");
        let response =
            serde_json::json!({"jsonrpc":"2.0","id":call["id"],"result":{}}).to_string() + "\n";
        peer.get_mut().write_all(response.as_bytes()).await.unwrap();
    };
    let (sent, ()) = tokio::join!(
        send_text(
            AxumState(state.clone()),
            headers.clone(),
            Path(tab.clone()),
            Json(send_body),
        ),
        receive
    );
    let body = sent
        .unwrap_or_else(|rejection| panic!("Expected compact control success: {}", rejection.body))
        .0;
    assert_eq!(body["ok"], true);
    assert_eq!(body["delivery"], "sent");
    assert_eq!(body["action"], "compact");
    assert_eq!(body["status"], "requested");
    assert!(body.get("bytes_written").is_none());

    // When compaction is not advertised/supported, refusal surfaces truthfully and never sends a user prompt.
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(serde_json::json!({"compactCommand":"compact"})).unwrap());
    let unsupported_body: SendTextBody =
        serde_json::from_value(serde_json::json!({"text": "/compact"})).unwrap();
    let refusal = send_text(AxumState(state), headers, Path(tab), Json(unsupported_body))
        .await
        .err()
        .expect("unsupported runtime compact must refuse truthfully");
    assert_eq!(refusal.status, StatusCode::CONFLICT);
    assert_eq!(refusal.body["error"]["code"], "tab_busy_refused");
    assert_eq!(refusal.body["error"]["bytes_written"], false);
    assert!(refusal.body["error"]["message"]
        .as_str()
        .is_some_and(|msg| msg.contains("unsupported")));
    let mut extra = String::new();
    assert!(peer.read_line(&mut extra).now_or_never().is_none());
}

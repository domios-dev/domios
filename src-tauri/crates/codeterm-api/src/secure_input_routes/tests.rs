use super::*;
use axum::{
    body::Body,
    http::Request,
    middleware,
    routing::{delete, post},
};
use codeterm_service_core::{
    mesh::types::{AccessLevel, PairedPeer, RelayCommand},
    multiplexer::state::MultiplexerState,
    service::secure_input::SecureInputStatus,
    service::test_fixture::ServiceFixture,
};
use tower::ServiceExt;

fn test_app(state: AppState) -> Router {
    router()
        .route("/api/secrets/items", post(crate::secrets_routes::save_item))
        .route(
            "/api/secrets/items/{name}/value",
            post(crate::secrets_routes::reveal_value),
        )
        .route(
            "/api/secrets/items/{name}",
            delete(crate::secrets_routes::delete_item),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state)
}

async fn json_request(
    app: &Router,
    method: &str,
    uri: &str,
    token: &str,
    body: Option<serde_json::Value>,
) -> (StatusCode, String) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"));
    let req_body = match body {
        Some(value) => {
            builder = builder.header("content-type", "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let resp = app
        .clone()
        .oneshot(builder.body(req_body).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

fn paired_peer(id: &str, name: &str, access_level: AccessLevel) -> PairedPeer {
    PairedPeer {
        instance_id: id.into(),
        instance_name: name.into(),
        addresses: Vec::new(),
        api_port: 7685,
        public_key: String::new(),
        paired_at: "2026-01-01T00:00:00Z".into(),
        last_seen: None,
        online: true,
        is_primary: false,
        access_level,
        domios_version: None,
        domios_build: None,
        web_ui: None,
        relay_protocol_version: 2,
        consecutive_misses: 0,
        last_active_ms: None,
    }
}

#[tokio::test]
async fn agent_can_request_and_read_status_but_cannot_submit_reveal_overwrite_or_delete() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    // 1. Agent tab creates a vault secure input request.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:deploy-pat",
            "kind": "token",
            "reason": "Needed by CI release helper",
            "overwrite": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "agent request failed: {body}");
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let req_id = created["requestId"].as_str().unwrap().to_owned();
    assert_eq!(created["status"], "pending");

    // 2. Agent tab can read its own request status, but CANNOT list all owner requests.
    let (status, _) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id}"),
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = json_request(
        &app,
        "GET",
        "/api/secure-input/requests",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 3. Agent tab CANNOT submit a value for its own request.
    let secret = "SUPER-SECRET-TOKEN-88412";
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        &agent_token,
        Some(serde_json::json!({ "value": secret })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Local Owner submits the value once; response never contains the secret.
    let (status, submit_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({ "value": secret })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner submit failed: {submit_body}");
    assert!(!submit_body.contains(secret));
    let submitted: serde_json::Value = serde_json::from_str(&submit_body).unwrap();
    assert_eq!(submitted["status"], "delivered");

    // 5. Replaying the same request is refused.
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({ "value": secret })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 6. Agent sees status=delivered, never the value, and CANNOT reveal, overwrite, or delete (P0-2).
    let (status, status_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id}"),
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!status_body.contains(secret));

    let (status, reveal_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/deploy-pat/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(!reveal_body.contains(secret));

    // Agent cannot overwrite a protected or reserved vault slot via save_item (P0-2).
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items",
        &agent_token,
        Some(serde_json::json!({
            "name": "deploy-pat",
            "value": "hijacked",
            "overwrite": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items",
        &agent_token,
        Some(serde_json::json!({
            "name": "domios:provider:anthropic:api_key",
            "value": "hijacked",
            "overwrite": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Agent cannot delete a protected slot (P0-2).
    let (status, _) = json_request(
        &app,
        "DELETE",
        "/api/secrets/items/deploy-pat",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 7. Local Owner can still reveal the slot directly when needed.
    let (status, owner_reveal) = json_request(
        &app,
        "POST",
        "/api/secrets/items/deploy-pat/value",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(owner_reveal.contains(secret));
}

#[tokio::test]
async fn unauthorized_machine_ambiguous_name_cross_tab_provider_key_and_neighbor_are_refused() {
    let (mut mux, tab) = MultiplexerState::new();
    let ws = mux.find_workspace_for_tab(&tab).unwrap();
    let other_tab = mux.create_tab(&ws).unwrap();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());

    let own_name = state.mesh.lock().status().instance_name;
    {
        let mut mesh = state.mesh.lock();
        mesh.paired_peers.insert(
            "peer-ro".into(),
            paired_peer("peer-ro", "readonly-box", AccessLevel::ReadOnly),
        );
        mesh.paired_peers.insert(
            "peer-shadow".into(),
            paired_peer("peer-shadow", &own_name, AccessLevel::Full),
        );
    }

    let app = test_app(state.clone());

    // Unknown machine is refused.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "machine": "nonexistent-peer",
            "target": "vault:ci-key",
            "kind": "key",
            "reason": "Need CI key",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Non-Full peer is refused.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "machine": "readonly-box",
            "target": "vault:ci-key",
            "kind": "key",
            "reason": "Need CI key",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Ambiguous machine name matching both local host and a paired peer is refused (P2-9).
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "machine": own_name,
            "target": "vault:ci-key",
            "kind": "key",
            "reason": "Ambiguous host name",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Reserved host vault slot is refused.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "target": "vault:domios.instance:api_token",
            "kind": "token",
            "reason": "Attempt host overwrite",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Arbitrary / non-closed consumer is refused.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "target": "shell:tab-1",
            "kind": "password",
            "reason": "Attempt arbitrary target",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Non-orchestrator agent tab cannot target another tab with ProviderKey (P1-7).
    let other_token = state
        .svc
        .frontend_pty_env(Some(&other_tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &other_token,
        Some(serde_json::json!({
            "target": "provider-key:anthropic",
            "tabId": tab,
            "kind": "key",
            "reason": "Cross-tab provider key attempt",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Neighbor tab is refused even for a local vault slot.
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    {
        let mut live_mux = state.svc.mux.write();
        live_mux.get_tab_mut(&tab).unwrap().neighbor_authority = Some(
            codeterm_service_core::multiplexer::types::NeighborAuthority {
                uid: "owner".into(),
                friendship_id: "a".repeat(64),
                root_tab_id: None,
            },
        );
    }
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:neighbor-attempt",
            "kind": "token",
            "reason": "Neighbor trying to prompt owner",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn deliver_endpoint_enforces_owner_authority_and_single_use_dedupe() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let own_id = state.mesh.lock().status().instance_id;
    let app = test_app(state.clone());

    let payload = serde_json::json!({
        "requestId": "sir_deliver_once",
        "targetInstallationId": own_id,
        "consumer": { "type": "vault_slot", "name": "remote-delivered-pat", "overwrite": true },
        "kind": "token",
        "expiresAtMs": secure_input::now_ms() + 60_000,
        "value": "SECRET-DELIVERED-ONCE-441",
    });

    // Agent tab cannot call /api/secure-input/deliver directly.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/deliver",
        &agent_token,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Owner call succeeds once.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/deliver",
        "owner-token",
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "deliver failed: {body}");
    assert!(!body.contains("SECRET-DELIVERED-ONCE-441"));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["status"],
        "delivered"
    );

    // Replay of same requestId is refused.
    let (status, replay_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/deliver",
        "owner-token",
        Some(payload),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&replay_body).unwrap()["status"],
        "refused"
    );
}

#[test]
fn remote_delivery_classification_reads_bytes_written_pointer_and_locks_uncertainty() {
    // P0-1: explicit bytes_written: false -> Refused.
    let pre_write = RelayResponse {
        ok: false,
        status: 503,
        data: Some(serde_json::json!({
            "ok": false,
            "outcome": "refused",
            "error": { "bytes_written": false, "code": "peer_unreachable" }
        })),
        error: Some("peer unreachable".into()),
    };
    assert_eq!(
        classify_remote_delivery_result(Err(pre_write)).status,
        SecureInputStatus::Refused
    );

    // P0-1: absent bytes_written -> Uncertain (never replay!).
    let unknown = RelayResponse {
        ok: false,
        status: 504,
        data: Some(serde_json::json!({
            "ok": false,
            "outcome": "unknown",
            "error": { "code": "timeout" }
        })),
        error: Some("timeout".into()),
    };
    assert_eq!(
        classify_remote_delivery_result(Err(unknown)).status,
        SecureInputStatus::Uncertain
    );

    // P0-1: bytes_written: true -> Uncertain (never replay!).
    let written = RelayResponse {
        ok: false,
        status: 502,
        data: Some(serde_json::json!({
            "ok": false,
            "error": { "bytes_written": true }
        })),
        error: Some("connection reset after write".into()),
    };
    assert_eq!(
        classify_remote_delivery_result(Err(written)).status,
        SecureInputStatus::Uncertain
    );

    // P1-3: RelayCommand Debug redacts body and zeroize_sensitive_body scrubs value/code/apiKey.
    let mut cmd = RelayCommand {
        method: "POST".into(),
        path: "/api/secure-input/deliver".into(),
        body: serde_json::json!({ "value": "TOP-SECRET-RELAY-771", "code": "CODE-991" }),
        delivery_id: Some("sir_1".into()),
    };
    let debug = format!("{cmd:?}");
    assert!(!debug.contains("TOP-SECRET-RELAY-771"));
    assert!(!debug.contains("CODE-991"));
    assert!(debug.contains("<redacted>"));
    cmd.zeroize_sensitive_body();
    assert!(!cmd.body.to_string().contains("TOP-SECRET-RELAY-771"));
    assert!(!cmd.body.to_string().contains("CODE-991"));
}

#[tokio::test]
async fn plugin_input_routes_enforce_eligibility_deliver_once_and_never_leak_secret() {
    use codeterm_plugin::js_runtime::{JsPluginInputHandler, PluginVm};
    use codeterm_plugin::plugin_input::{
        PluginInputKind, PluginInputMode, PluginInputRegistryHandle, PluginInputSlotDecl,
        PluginInputTrust,
    };
    use std::sync::Arc;

    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();

    let vm = Arc::new(
        PluginVm::from_source(
            "telegram-client",
            "module.exports.default = { onPluginInput() { return { ok: true }; } };".into(),
        )
        .expect("vm"),
    );
    let untrusted_vm = Arc::new(
        PluginVm::from_source(
            "community-plugin",
            "module.exports.default = { onPluginInput() { return { ok: true }; } };".into(),
        )
        .expect("vm"),
    );
    let registry = state.svc.ext::<PluginInputRegistryHandle>();
    registry.register(
        "telegram-client".into(),
        Arc::new(JsPluginInputHandler::new(
            vm,
            "telegram-client",
            "Telegram Client",
            PluginInputTrust::Official,
            true,
            vec![
                PluginInputSlotDecl {
                    id: "login_password".into(),
                    kind: PluginInputKind::Password,
                    mode: PluginInputMode::OneShot,
                    reason: "Telegram 2FA cloud password".into(),
                    vault_name: None,
                },
                PluginInputSlotDecl {
                    id: "api_hash".into(),
                    kind: PluginInputKind::Key,
                    mode: PluginInputMode::Persistent,
                    reason: "Telegram API hash".into(),
                    vault_name: Some("domios:plugin:telegram-client:api_hash".into()),
                },
            ],
        )),
    );
    registry.register(
        "community-plugin".into(),
        Arc::new(JsPluginInputHandler::new(
            untrusted_vm,
            "community-plugin",
            "Community Plugin",
            PluginInputTrust::Untrusted,
            true,
            vec![PluginInputSlotDecl {
                id: "secret".into(),
                kind: PluginInputKind::Password,
                mode: PluginInputMode::OneShot,
                reason: "Untrusted secret".into(),
                vault_name: None,
            }],
        )),
    );

    let app = test_app(state.clone());

    // Untrusted, unknown, undeclared slot, and kind mismatch are all refused with typed codes.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "plugin-input:community-plugin:secret",
            "kind": "password",
            "reason": "Needs password",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body.contains("plugin_untrusted"), "body: {body}");

    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "plugin-input:missing-plugin:pw",
            "kind": "password",
            "reason": "Needs password",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.contains("plugin_not_found"), "body: {body}");

    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "plugin-input:telegram-client:undeclared",
            "kind": "password",
            "reason": "Needs password",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body.contains("plugin_slot_not_declared"), "body: {body}");

    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "plugin-input:telegram-client:login_password",
            "kind": "token",
            "reason": "Wrong kind",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body.contains("plugin_slot_kind_mismatch"), "body: {body}");

    // Eligible one-shot request stamps host metadata, delivers once, and never leaks the value.
    let (status, create_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "plugin-input:telegram-client:login_password",
            "kind": "password",
            "reason": "Sign in to Telegram",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create failed: {create_body}");
    let created: serde_json::Value = serde_json::from_str(&create_body).unwrap();
    let req_id = created["requestId"].as_str().unwrap().to_owned();
    assert_eq!(created["pluginInput"]["displayName"], "Telegram Client");
    assert_eq!(created["pluginInput"]["mode"], "one_shot");

    let opaque = "OPAQUE-ROUTE-2FA-4410";
    let (status, submit_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({ "value": opaque })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "submit failed: {submit_body}");
    assert!(!submit_body.contains(opaque));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&submit_body).unwrap()["status"],
        "delivered"
    );

    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({ "value": opaque })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, status_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id}"),
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!status_body.contains(opaque));

    // Eligible persistent slot saves to Secrets and blocks agent reveal.
    let (status, persist_create) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "plugin-input:telegram-client:api_hash",
            "kind": "key",
            "reason": "Configure Telegram API hash",
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "persist create failed: {persist_create}"
    );
    let persist_json: serde_json::Value = serde_json::from_str(&persist_create).unwrap();
    let persist_id = persist_json["requestId"].as_str().unwrap().to_owned();
    assert_eq!(persist_json["pluginInput"]["mode"], "persistent");
    assert_eq!(
        persist_json["pluginInput"]["vaultName"],
        "domios:plugin:telegram-client:api_hash"
    );

    let opaque_key = "OPAQUE-ROUTE-API-HASH-9981";
    let (status, persist_submit) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{persist_id}/submit"),
        "owner-token",
        Some(serde_json::json!({ "value": opaque_key })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!persist_submit.contains(opaque_key));

    let (status, reveal_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/domios:plugin:telegram-client:api_hash/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(!reveal_body.contains(opaque_key));
}

#[tokio::test]
async fn provider_login_rejects_agent_or_spoofed_browser_url_and_hides_owner_action_from_agent_views(
) {
    let (mut mux, tab) = MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(codeterm_plugin::agent_claude::ClaudeProvider::new()));
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    // 1. Agent tab cannot inject any browserUrl redirect.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": format!("provider-login:{tab}"),
            "providerId": "claude",
            "account": "default",
            "loginId": "login-1",
            "nonce": "nonce-1",
            "epoch": 1,
            "kind": "code",
            "reason": "Complete Claude sign-in",
            "browserUrl": "https://claude.ai/oauth/authorize?client_id=x&state=agent-injected",
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "agent url should fail: {body}"
    );

    // 2. Even local owner cannot attach a spoofed/non-official HTTPS destination.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "target": format!("provider-login:{tab}"),
            "providerId": "claude",
            "account": "default",
            "loginId": "login-1",
            "nonce": "nonce-1",
            "epoch": 1,
            "kind": "code",
            "reason": "Complete Claude sign-in",
            "browserUrl": "https://evil.example/oauth/authorize?client_id=x&state=spoof",
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "spoofed url should fail: {body}"
    );
    assert!(
        body.contains("official HTTPS destination"),
        "spoofed url must fail official url verification: {body}"
    );

    // 3. Verified official HTTPS destination succeeds for local owner.
    let official_url =
        "https://claude.ai/oauth/authorize?client_id=x&state=owner-only-secret-state";
    let (status, created_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "target": format!("provider-login:{tab}"),
            "providerId": "claude",
            "account": "work",
            "loginId": "login-1",
            "nonce": "nonce-1",
            "epoch": 1,
            "kind": "code",
            "reason": "Complete Claude sign-in",
            "browserUrl": official_url,
            "accountLabel": "owner@example.test",
            "billingMode": "subscription",
            "cliAuthState": "signed_out",
            "sdkAuthState": "missing",
            "entitlementState": "blocked_unverified",
            "nextAction": "Open official Claude sign-in page",
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "owner official url failed: {created_body}"
    );
    let created: serde_json::Value = serde_json::from_str(&created_body).unwrap();
    assert_eq!(created["browserAction"]["destinationHost"], "claude.ai");
    assert_eq!(created["browserAction"]["url"], official_url);
    assert_eq!(
        created["browserAction"]["accountLabel"],
        "owner@example.test"
    );
    assert_eq!(created["browserAction"]["billingMode"], "subscription");
    assert_eq!(created["consumer"]["account"], "work");

    // 4. Request created by an agent tab with host-owned browser action stays redacted on GET.
    let agent_view = state
        .svc
        .secure_input()
        .create(
            SecureInputCreateParams {
                target_installation_id: state.mesh.lock().status().instance_id,
                target_machine_name: "local".into(),
                is_remote: false,
                consumer: SecureInputConsumer::ProviderLogin {
                    tab_id: tab.clone(),
                    provider_id: Some("claude".into()),
                    account: Some("work".into()),
                    login_id: Some("login-2".into()),
                    session_id: None,
                    nonce: Some("nonce-2".into()),
                    epoch: Some(2),
                    method_id: None,
                },
                kind: SecureInputKind::Code,
                reason: "Agent-triggered sign-in".into(),
                requester_tab_id: Some(tab.clone()),
                requester_peer_id: None,
                ttl_secs: Some(120),
                plugin_input: None,
                browser_action: Some(SecureInputBrowserAction {
                    url: official_url.into(),
                    destination_host: "claude.ai".into(),
                    account_label: Some("owner@example.test".into()),
                    billing_mode: Some("subscription".into()),
                    cli_auth_state: Some("signed_out".into()),
                    sdk_auth_state: Some("missing".into()),
                    entitlement_state: Some("blocked_unverified".into()),
                    next_action: Some("Open sign-in".into()),
                    recovery_action: None,
                    callback_supported: Some(true),
                }),
                target_profile: None,
                awaiting_owner_start: false,
                owner_start_methods: None,
            },
            secure_input::now_ms(),
        )
        .unwrap();

    let (status, agent_get) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{}", agent_view.request_id),
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !agent_get.contains("owner-only-secret-state") && !agent_get.contains("browserAction"),
        "agent GET must be status-only without browser link: {agent_get}"
    );

    let (status, owner_get) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{}", agent_view.request_id),
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(owner_get.contains("owner-only-secret-state"));
}

#[tokio::test]
async fn remote_browser_action_endpoint_enforces_owner_authority_installation_id_and_exact_scope() {
    let (mut mux, tab) = MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(codeterm_plugin::agent_claude::ClaudeProvider::new()));
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let own_id = state.mesh.lock().status().instance_id;
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    let scope = serde_json::json!({
        "targetInstallationId": own_id,
        "tabId": tab,
        "providerId": "claude",
        "account": "work",
        "loginId": "login-9",
        "nonce": "nonce-9",
        "epoch": 4,
    });

    // 1. Agent tab caller is forbidden from fetching owner browser actions.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/browser-action",
        &agent_token,
        Some(scope.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Wrong installation id is rejected with 409 CONFLICT.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/browser-action",
        "owner-token",
        Some(serde_json::json!({
            "targetInstallationId": "inst-foreign-peer",
            "tabId": tab,
            "providerId": "claude",
            "account": "work",
            "loginId": "login-9",
            "nonce": "nonce-9",
            "epoch": 4,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 3. Exact installation id with no matching pending CLI login returns 404 NOT_FOUND.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/browser-action",
        "owner-token",
        Some(scope),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 4. Downgraded ReadOnly peer is rejected before any remote browser-action lookup.
    state.mesh.lock().paired_peers.insert(
        "peer-ro-browser".into(),
        paired_peer("peer-ro-browser", "readonly-remote", AccessLevel::ReadOnly),
    );
    let err = crate::mesh_routes::relay::fetch_owner_remote_browser_action(
        &state,
        "peer-ro-browser",
        serde_json::json!({}),
    )
    .await
    .unwrap_err();
    assert_eq!(err.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn browser_action_refresh_and_stale_reconciliation_update_in_place_and_enforce_owner_authority(
) {
    let (mut mux, tab) = MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(codeterm_plugin::agent_claude::ClaudeProvider::new()));
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    state.mesh.lock().paired_peers.insert(
        "peer-full-late".into(),
        paired_peer("peer-full-late", "remote-work", AccessLevel::Full),
    );
    let app = test_app(state.clone());

    // 1. Remote request created before URL appears starts with browserAction=None.
    let pending = state
        .svc
        .secure_input()
        .create(
            SecureInputCreateParams {
                target_installation_id: "peer-full-late".into(),
                target_machine_name: "remote-work".into(),
                is_remote: true,
                consumer: SecureInputConsumer::ProviderLogin {
                    tab_id: "remote-tab-1".into(),
                    provider_id: Some("claude".into()),
                    account: Some("default".into()),
                    login_id: Some("login-late-1".into()),
                    session_id: None,
                    nonce: Some("nonce-late-1".into()),
                    epoch: Some(1),
                    method_id: None,
                },
                kind: SecureInputKind::Code,
                reason: "Late URL remote sign-in".into(),
                requester_tab_id: Some(tab.clone()),
                requester_peer_id: None,
                ttl_secs: Some(120),
                plugin_input: None,
                browser_action: None,
                target_profile: None,
                awaiting_owner_start: false,
                owner_start_methods: None,
            },
            secure_input::now_ms(),
        )
        .unwrap();
    let req_id = pending.request_id.clone();

    // 2. Agent tab is forbidden from invoking owner browser-action refresh or peer notify-changed.
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/browser-action/refresh"),
        &agent_token,
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/notify-changed",
        &agent_token,
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 3. Updating browserAction in place preserves requestId and exposes action only while Pending.
    let official_action = SecureInputBrowserAction {
        url: "https://claude.ai/oauth/authorize?state=late-arrived".into(),
        destination_host: "claude.ai".into(),
        account_label: Some("owner@example.test".into()),
        billing_mode: Some("subscription".into()),
        cli_auth_state: Some("signed_out".into()),
        sdk_auth_state: Some("missing".into()),
        entitlement_state: Some("blocked_unverified".into()),
        next_action: None,
        recovery_action: None,
        callback_supported: Some(true),
    };
    let (updated, changed) = state
        .svc
        .secure_input()
        .update_browser_action(&req_id, Some(official_action), secure_input::now_ms())
        .unwrap();
    assert!(changed);
    assert_eq!(updated.request_id, req_id);
    assert_eq!(
        updated
            .browser_action
            .as_ref()
            .map(|a| a.destination_host.as_str()),
        Some("claude.ai")
    );

    // 4. Downgrading the paired peer to ReadOnly immediately clears stale browserAction on owner list.
    state
        .mesh
        .lock()
        .paired_peers
        .get_mut("peer-full-late")
        .unwrap()
        .access_level = AccessLevel::ReadOnly;
    let (status, list_body) = json_request(
        &app,
        "GET",
        "/api/secure-input/requests",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let listed: serde_json::Value = serde_json::from_str(&list_body).unwrap();
    let card = listed["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["requestId"] == req_id)
        .unwrap();
    assert!(
        card.get("browserAction").is_none() || card["browserAction"].is_null(),
        "stale browserAction must clear when peer loses Full access: {card}"
    );
}

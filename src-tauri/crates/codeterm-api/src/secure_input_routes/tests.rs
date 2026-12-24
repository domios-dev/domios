use super::*;
use axum::{
    body::Body,
    http::Request,
    middleware,
    routing::{delete, post},
};
use codeterm_service_core::{
    mesh::{
        crown::generate_peer_keypair,
        types::{AccessLevel, PairedPeer, RelayCommand, RELAY_PROTOCOL_VERSION},
    },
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

fn provider_login_tab_fixture() -> (
    ServiceFixture,
    AppState,
    String,
    super::assisted_login::tests::NativeCliLoginFixture,
    String,
    Router,
) {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let native = super::assisted_login::tests::register_native_cli_login_provider(&fixture);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .agent_type = Some(native.provider_id.clone());
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());
    (fixture, state, tab, native, agent_token, app)
}

fn insert_live_full_peer(state: &AppState, id: &str, name: &str) {
    let (_, public_key) = generate_peer_keypair();
    let mut peer = paired_peer(id, name, AccessLevel::Full);
    peer.public_key = public_key;
    peer.relay_protocol_version = RELAY_PROTOCOL_VERSION;
    state.mesh.lock().insert_account_peer_for_test(peer);
}

fn sample_browser_action(
    url: &str,
    destination_host: &str,
    next_action: Option<&str>,
) -> SecureInputBrowserAction {
    SecureInputBrowserAction {
        url: url.into(),
        destination_host: destination_host.into(),
        account_label: Some("owner@example.test".into()),
        billing_mode: Some("subscription".into()),
        cli_auth_state: Some("signed_out".into()),
        sdk_auth_state: Some("missing".into()),
        entitlement_state: Some("blocked_unverified".into()),
        next_action: next_action.map(str::to_owned),
        recovery_action: None,
        callback_supported: Some(true),
    }
}

fn create_provider_login_request(
    state: &AppState,
    provider_id: &str,
    remote_peer: Option<(&str, &str)>,
    tab_and_account: (&str, &str),
    binding: (&str, &str, u64),
    requester_tab: &str,
    browser_action: Option<SecureInputBrowserAction>,
) -> SecureInputRequestView {
    let (target_installation_id, target_machine_name, is_remote) = match remote_peer {
        Some((peer_id, name)) => (peer_id.to_owned(), name.to_owned(), true),
        None => (
            state.mesh.lock().status().instance_id,
            "local".to_owned(),
            false,
        ),
    };
    state
        .svc
        .secure_input()
        .create(
            SecureInputCreateParams {
                target_installation_id,
                target_machine_name,
                is_remote,
                consumer: SecureInputConsumer::ProviderLogin {
                    tab_id: tab_and_account.0.into(),
                    provider_id: Some(provider_id.into()),
                    account: Some(tab_and_account.1.into()),
                    login_id: Some(binding.0.into()),
                    session_id: None,
                    nonce: Some(binding.1.into()),
                    epoch: Some(binding.2),
                    method_id: None,
                },
                kind: SecureInputKind::Code,
                reason: "Agent-triggered sign-in".into(),
                requester_tab_id: Some(requester_tab.into()),
                requester_peer_id: None,
                ttl_secs: Some(120),
                plugin_input: None,
                browser_action,
                target_profile: None,
                awaiting_owner_start: false,
                owner_start_methods: None,
                vault_destination: None,
                vault_access_managed_by_backend: false,
            },
            secure_input::now_ms(),
        )
        .unwrap()
}

#[tokio::test]
async fn provider_login_rejects_agent_or_spoofed_browser_url_and_hides_owner_action_from_agent_views(
) {
    let (_fixture, state, tab, native, agent_token, app) = provider_login_tab_fixture();

    // 1. Agent tab cannot inject any browserUrl redirect, and local owner cannot attach a spoofed URL.
    let base_payload = serde_json::json!({
        "target": format!("provider-login:{tab}"),
        "providerId": native.provider_id,
        "account": "default",
        "loginId": "login-1",
        "nonce": "nonce-1",
        "epoch": 1,
        "kind": "code",
        "reason": "Complete provider sign-in",
    });
    let mut agent_payload = base_payload.clone();
    agent_payload["browserUrl"] = native.url_with_state("agent-injected").into();
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(agent_payload),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "agent url should fail: {body}"
    );

    let mut spoofed_payload = base_payload;
    spoofed_payload["browserUrl"] =
        "https://evil.example/oauth/authorize?client_id=x&state=spoof".into();
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(spoofed_payload),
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
    let official_url = native.url_with_state("owner-only-secret-state");
    let (status, created_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        "owner-token",
        Some(serde_json::json!({
            "target": format!("provider-login:{tab}"),
            "providerId": native.provider_id,
            "account": "work",
            "loginId": "login-1",
            "nonce": "nonce-1",
            "epoch": 1,
            "kind": "code",
            "reason": "Complete provider sign-in",
            "browserUrl": official_url,
            "accountLabel": "owner@example.test",
            "billingMode": "subscription",
            "cliAuthState": "signed_out",
            "sdkAuthState": "missing",
            "entitlementState": "blocked_unverified",
            "nextAction": "Open official provider sign-in page",
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "owner official url failed: {created_body}"
    );
    let created: serde_json::Value = serde_json::from_str(&created_body).unwrap();
    assert_eq!(
        created["browserAction"]["destinationHost"],
        native.destination_host
    );
    assert_eq!(created["browserAction"]["url"], official_url);
    assert_eq!(
        created["browserAction"]["accountLabel"],
        "owner@example.test"
    );
    assert_eq!(created["browserAction"]["billingMode"], "subscription");
    assert_eq!(created["consumer"]["account"], "work");

    // 4. Live paired-peer request keeps host-owned browserAction for owner while agent GET stays redacted.
    insert_live_full_peer(&state, "peer-live-action", "remote-live");
    let live_view = create_provider_login_request(
        &state,
        &native.provider_id,
        Some(("peer-live-action", "remote-live")),
        ("remote-tab-live", "work"),
        ("login-live-2", "nonce-live-2", 2),
        &tab,
        Some(sample_browser_action(
            &official_url,
            &native.destination_host,
            Some("Open sign-in"),
        )),
    );

    let live_path = format!("/api/secure-input/requests/{}", live_view.request_id);
    let (status, owner_get) = json_request(&app, "GET", &live_path, "owner-token", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        owner_get.contains("owner-only-secret-state"),
        "live paired-peer link must stay visible to owner: {owner_get}"
    );

    let (status, agent_get) = json_request(&app, "GET", &live_path, &agent_token, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !agent_get.contains("owner-only-secret-state") && !agent_get.contains("browserAction"),
        "agent GET must hide present live browser link: {agent_get}"
    );

    let (status, owner_get_after) =
        json_request(&app, "GET", &live_path, "owner-token", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(owner_get_after.contains("owner-only-secret-state"));

    // 5. Stale local request with synthetic loginId and no pending CLI job is cleared on owner GET.
    let stale_local = create_provider_login_request(
        &state,
        &native.provider_id,
        None,
        (&tab, "work"),
        ("login-2", "nonce-2", 2),
        &tab,
        Some(sample_browser_action(
            &official_url,
            &native.destination_host,
            Some("Open sign-in"),
        )),
    );

    let stale_path = format!("/api/secure-input/requests/{}", stale_local.request_id);
    let (status, stale_agent) = json_request(&app, "GET", &stale_path, &agent_token, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !stale_agent.contains("owner-only-secret-state") && !stale_agent.contains("browserAction"),
        "agent GET must stay status-only: {stale_agent}"
    );

    let (status, stale_owner) = json_request(&app, "GET", &stale_path, "owner-token", None).await;
    assert_eq!(status, StatusCode::OK);
    let stale_card: serde_json::Value = serde_json::from_str(&stale_owner).unwrap();
    assert!(
        !stale_owner.contains("owner-only-secret-state")
            && (stale_card.get("browserAction").is_none() || stale_card["browserAction"].is_null()),
        "stale local browserAction without a live CLI job must clear on owner GET: {stale_owner}"
    );
}

#[tokio::test]
async fn remote_browser_action_endpoint_enforces_owner_authority_installation_id_and_exact_scope() {
    let (_fixture, state, tab, native, agent_token, app) = provider_login_tab_fixture();
    let own_id = state.mesh.lock().status().instance_id;

    let scope = serde_json::json!({
        "targetInstallationId": own_id,
        "tabId": tab,
        "providerId": native.provider_id,
        "account": "work",
        "loginId": "login-9",
        "nonce": "nonce-9",
        "epoch": 4,
    });

    let action_path = "/api/secure-input/provider-login/browser-action";
    // 1. Agent tab caller is forbidden from fetching owner browser actions.
    let (status, _) =
        json_request(&app, "POST", action_path, &agent_token, Some(scope.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Wrong installation id is rejected with 409 CONFLICT.
    let mut wrong_scope = scope.clone();
    wrong_scope["targetInstallationId"] = "inst-foreign-peer".into();
    let (status, _) =
        json_request(&app, "POST", action_path, "owner-token", Some(wrong_scope)).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 3. Exact installation id with no matching pending CLI login returns 404 NOT_FOUND.
    let (status, _) = json_request(&app, "POST", action_path, "owner-token", Some(scope)).await;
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
    let (_fixture, state, tab, native, agent_token, app) = provider_login_tab_fixture();
    insert_live_full_peer(&state, "peer-full-late", "remote-work");

    // 1. Remote request created before URL appears starts with browserAction=None.
    let pending = create_provider_login_request(
        &state,
        &native.provider_id,
        Some(("peer-full-late", "remote-work")),
        ("remote-tab-1", "default"),
        ("login-late-1", "nonce-late-1", 1),
        &tab,
        None,
    );
    let req_id = pending.request_id.clone();

    // 2. Agent tab is forbidden from invoking owner browser-action refresh or peer notify-changed.
    for path in [
        format!("/api/secure-input/requests/{req_id}/browser-action/refresh"),
        "/api/secure-input/provider-login/notify-changed".to_owned(),
    ] {
        let (status, _) = json_request(
            &app,
            "POST",
            &path,
            &agent_token,
            Some(serde_json::json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    // 3. Updating browserAction in place preserves requestId and exposes action only while Pending.
    let late_url = native.url_with_state("late-arrived");
    let official_action = sample_browser_action(&late_url, &native.destination_host, None);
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
        Some(native.destination_host.as_str())
    );

    // 4. Downgrading the paired peer to ReadOnly immediately clears stale browserAction on owner list.
    assert!(state
        .mesh
        .lock()
        .set_peer_access("peer-full-late", AccessLevel::ReadOnly));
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

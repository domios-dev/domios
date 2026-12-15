use super::*;
use axum::{
    body::Body,
    http::Request,
    middleware,
    routing::{delete, get, post},
};
use codeterm_service_core::{
    mesh::{
        crown::{generate_peer_keypair, sign_request_with_origin},
        types::{AccessLevel, PairedPeer, RELAY_PROTOCOL_VERSION},
    },
    multiplexer::state::MultiplexerState,
    secrets::{mock::MockStore, SecretStore, UnlockCredentials},
    service::test_fixture::ServiceFixture,
};
use std::sync::Arc;
use tower::ServiceExt;

fn test_app(state: AppState) -> Router {
    router()
        .route(
            "/api/secrets/items",
            get(crate::secrets_routes::list_items).post(crate::secrets_routes::save_item),
        )
        .route(
            "/api/secrets/items/{name}/value",
            post(crate::secrets_routes::reveal_value),
        )
        .route(
            "/api/secrets/items/{name}/agent-access",
            post(crate::secrets_routes::set_item_agent_access),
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

async fn setup_mock_store(state: &AppState) {
    let store = Arc::new(MockStore::new());
    store
        .unlock(UnlockCredentials::with_password(
            codeterm_service_core::secrets::SecretString::from("test-only"),
        ))
        .await
        .expect("unlock mock store");
    *state.svc.secrets.write().await = store;
}

#[tokio::test]
async fn vault_request_with_switch_on_allows_local_agent_read_and_applies_defaults() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    {
        let mut cfg = state.config.lock();
        cfg.integrations.secrets.default_organization = "org-team".into();
        cfg.integrations.secrets.default_collection = "coll-shared".into();
    }
    setup_mock_store(&state).await;
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    // 1. Agent asks for a vault key.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:synthetic-tts-key",
            "kind": "key",
            "reason": "Call TTS API from helper script",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create failed: {body}");
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(created["allowAgentAccessToggle"], true);
    let req_id = created["requestId"].as_str().unwrap().to_owned();

    // 2. Owner submits with switch ON (allowAgentAccess: true).
    let fake_key = "FAKE-TTS-KEY-8812";
    let (status, submit_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({
            "value": fake_key,
            "allowAgentAccess": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "submit failed: {submit_body}");
    assert!(!submit_body.contains(fake_key));
    let submitted: serde_json::Value = serde_json::from_str(&submit_body).unwrap();
    assert_eq!(submitted["status"], "delivered");
    assert_eq!(submitted["agentUsable"], true);

    // 3. Agent reads request status (never value) and sees agentUsable: true.
    let (status, status_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id}"),
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!status_body.contains(fake_key));
    let status_json: serde_json::Value = serde_json::from_str(&status_body).unwrap();
    assert_eq!(status_json["agentUsable"], true);

    // 4. Local agent can now read the secret by name.
    let (status, reveal_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/synthetic-tts-key/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "agent read failed: {reveal_body}");
    let revealed: serde_json::Value = serde_json::from_str(&reveal_body).unwrap();
    assert_eq!(revealed["value"], fake_key);

    // 5. Settings -> Secrets listing shows the new entry with default org/collection and agent_usable: true.
    let (status, list_body) = json_request(
        &app,
        "GET",
        "/api/secrets/items?sort=recent&limit=10",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let listed: serde_json::Value = serde_json::from_str(&list_body).unwrap();
    let first = &listed["items"][0];
    assert_eq!(first["name"], "synthetic-tts-key");
    assert_eq!(first["organization"], "org-team");
    assert_eq!(first["collection"], "coll-shared");
    assert_eq!(first["agent_usable"], true);
    assert_eq!(first["always_owner_only"], false);
}

#[tokio::test]
async fn switch_off_stays_refused_until_local_owner_enables_it_and_agents_or_peers_cannot_flip() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    setup_mock_store(&state).await;

    let (peer_priv, peer_pub) = generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: "peer-full-1".into(),
        instance_name: "remote-peer".into(),
        addresses: vec![],
        api_port: 7685,
        public_key: peer_pub,
        paired_at: "2026-01-01T00:00:00Z".into(),
        last_seen: None,
        online: true,
        is_primary: false,
        access_level: AccessLevel::Full,
        domios_version: None,
        domios_build: None,
        web_ui: None,
        relay_protocol_version: RELAY_PROTOCOL_VERSION,
        consecutive_misses: 0,
        last_active_ms: None,
    });
    let peer_token =
        sign_request_with_origin(&peer_priv, "peer-full-1", AuthenticatedOrigin::Owner).unwrap();

    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:protected-api-key",
            "kind": "key",
            "reason": "Need protected key",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let req_id = serde_json::from_str::<serde_json::Value>(&body).unwrap()["requestId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Owner submits with switch OFF.
    let fake_key = "FAKE-PROTECTED-KEY-3319";
    let (status, submit_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({
            "value": fake_key,
            "allowAgentAccess": false,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let submitted: serde_json::Value = serde_json::from_str(&submit_body).unwrap();
    assert_eq!(submitted["agentUsable"], false);

    // Agent read is refused with plain Settings > Secrets guidance and no "reference them by name".
    let (status, refuse_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/protected-api-key/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(!refuse_body.contains(fake_key));
    assert!(!refuse_body.to_ascii_lowercase().contains("reference them by name"));
    assert!(refuse_body.contains("Settings > Secrets"));
    assert!(refuse_body.contains("Agents on this computer can use this key"));

    // Neither agent nor mesh peer can flip the switch.
    for caller in [&agent_token, &peer_token] {
        let (status, _) = json_request(
            &app,
            "POST",
            "/api/secrets/items/protected-api-key/agent-access",
            caller,
            Some(serde_json::json!({ "agent_usable": true })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    // Local owner flips the switch ON in Settings > Secrets.
    let (status, toggle_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/protected-api-key/agent-access",
        "owner-token",
        Some(serde_json::json!({ "agent_usable": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "toggle failed: {toggle_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&toggle_body).unwrap()["agent_usable"],
        true
    );

    // Now the agent can read the key without the owner typing it again.
    let (status, reveal_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/protected-api-key/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&reveal_body).unwrap()["value"],
        fake_key
    );

    // Local owner can also turn it back OFF.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items/protected-api-key/agent-access",
        "owner-token",
        Some(serde_json::json!({ "agent_usable": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items/protected-api-key/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn reserved_slots_stay_protected_and_agents_cannot_preset_switch_on_request() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    setup_mock_store(&state).await;
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    // Agent cannot preset allowAgentAccess on request creation.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:preset-attempt",
            "kind": "key",
            "reason": "Attempt to preset switch",
            "allowAgentAccess": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Reserved telegram_bot_token never offers the switch and stays protected even if allowAgentAccess: true is sent.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:telegram_bot_token",
            "kind": "token",
            "reason": "Connect Telegram bot",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "telegram request failed: {body}");
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_ne!(created["allowAgentAccessToggle"], true);
    let req_id = created["requestId"].as_str().unwrap().to_owned();

    let (status, submit_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({
            "value": "555555555:fake-telegram-token",
            "allowAgentAccess": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "telegram submit failed: {submit_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&submit_body).unwrap()["agentUsable"],
        false
    );

    // Reserved slots cannot be opened via /agent-access even by the local owner.
    for reserved in [
        "telegram_bot_token",
        "domios:provider:anthropic:api_key",
        "domios:plugin:telegram-client:api_hash",
        "domios:custom-host-slot",
    ] {
        let encoded = reserved.replace(':', "%3A");
        let (status, _) = json_request(
            &app,
            "POST",
            &format!("/api/secrets/items/{encoded}/agent-access"),
            "owner-token",
            Some(serde_json::json!({ "agent_usable": true })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "reserved slot {reserved} must not open");
    }
}

#[tokio::test]
async fn remote_delivery_applies_agent_access_switch_and_older_peers_stay_protected() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    setup_mock_store(&state).await;
    let own_id = state.mesh.lock().status().instance_id;
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();

    let (peer_priv, peer_pub) = generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: "peer-owner-box".into(),
        instance_name: "owner-desktop".into(),
        addresses: vec![],
        api_port: 7685,
        public_key: peer_pub,
        paired_at: "2026-01-01T00:00:00Z".into(),
        last_seen: None,
        online: true,
        is_primary: true,
        access_level: AccessLevel::Full,
        domios_version: None,
        domios_build: None,
        web_ui: None,
        relay_protocol_version: RELAY_PROTOCOL_VERSION,
        consecutive_misses: 0,
        last_active_ms: None,
    });
    let peer_token =
        sign_request_with_origin(&peer_priv, "peer-owner-box", AuthenticatedOrigin::Owner).unwrap();
    let app = test_app(state.clone());

    // 1. Remote delivery with allowAgentAccess: true opens the slot for local agents on the target machine.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/deliver",
        &peer_token,
        Some(serde_json::json!({
            "requestId": "sir_remote_open",
            "targetInstallationId": own_id,
            "consumer": { "type": "vault_slot", "name": "remote-usable-key", "overwrite": true },
            "kind": "key",
            "expiresAtMs": secure_input::now_ms() + 60_000,
            "value": "FAKE-REMOTE-OPEN-77",
            "allowAgentAccess": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "remote open deliver failed: {body}");
    let res: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(res["status"], "delivered");
    assert_eq!(res["agentUsable"], true);
    let (status, reveal) = json_request(
        &app,
        "POST",
        "/api/secrets/items/remote-usable-key/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&reveal).unwrap()["value"],
        "FAKE-REMOTE-OPEN-77"
    );

    // 2. Remote delivery from an older peer omitting allowAgentAccess keeps the slot protected.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/deliver",
        &peer_token,
        Some(serde_json::json!({
            "requestId": "sir_remote_legacy",
            "targetInstallationId": own_id,
            "consumer": { "type": "vault_slot", "name": "remote-legacy-key", "overwrite": true },
            "kind": "key",
            "expiresAtMs": secure_input::now_ms() + 60_000,
            "value": "FAKE-REMOTE-LEGACY-88",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "remote legacy deliver failed: {body}");
    let res: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(res["status"], "delivered");
    assert_eq!(res["agentUsable"], false);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items/remote-legacy-key/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

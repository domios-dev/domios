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

struct SyncedBitwardenFixture;

impl codeterm_service_core::secrets::js_backend::PluginCalls for SyncedBitwardenFixture {
    fn has_method(&self, method: &str) -> bool {
        matches!(method, "secretList" | "secretGetItem")
    }

    fn call(
        &self,
        method: &str,
        args: &[serde_json::Value],
    ) -> Result<serde_json::Value, codeterm_service_core::plugin::js_runtime::VmError> {
        let item = serde_json::json!({"item_id": "fixture-item-id", "name": "synced-fixture-key"});
        match method {
            "secretList" => Ok(serde_json::json!({"ok": [item]})),
            "secretGetItem"
                if args.first().and_then(serde_json::Value::as_str) == Some("fixture-item-id") =>
            {
                let mut item = item;
                item["value"] = serde_json::json!("synthetic-fixture-value");
                Ok(serde_json::json!({"ok": item}))
            }
            "secretGetItem" => Ok(serde_json::json!({"error": {"kind": "not_found"}})),
            _ => Err(
                codeterm_service_core::plugin::js_runtime::VmError::MissingFunction(
                    method.to_owned(),
                ),
            ),
        }
    }
}

#[tokio::test]
async fn bitwarden_entries_ignore_local_name_protection_and_have_no_switch() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let secure_input = state.svc.secure_input();
    secure_input
        .try_mark_protected_vault_slot("synced-fixture-key")
        .unwrap();
    *state.svc.secrets.write().await = Arc::new(
        codeterm_service_core::secrets::js_backend::JsSecretBackend::new(
            Arc::new(SyncedBitwardenFixture),
            "bitwarden",
            false,
        ),
    );
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    let (status, body) = json_request(&app, "GET", "/api/secrets/items", &agent_token, None).await;
    assert_eq!(status, StatusCode::OK);
    let list: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(list["items"][0]["name"], "synced-fixture-key");
    assert!(list["items"][0].get("agent_usable").is_none());

    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/fixture-item-id/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entry: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(entry["name"], "synced-fixture-key");

    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items/synced-fixture-key/agent-access",
        "owner-token",
        Some(serde_json::json!({"agent_usable": true})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(secure_input.is_protected_vault_slot("synced-fixture-key"));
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
    assert!(!refuse_body
        .to_ascii_lowercase()
        .contains("reference them by name"));
    assert!(refuse_body.contains("Settings > Secrets"));
    assert!(refuse_body.contains("Agents on this computer can use this key"));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&refuse_body).unwrap()["error"]["reason"],
        "owner_protected"
    );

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

    // Agent cannot preset allowAgentAccess on request creation (Axum returns 422 on deny_unknown_fields).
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
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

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
    assert_eq!(
        status,
        StatusCode::OK,
        "telegram submit failed: {submit_body}"
    );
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
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "reserved slot {reserved} must not open"
        );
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
    assert_eq!(
        status,
        StatusCode::OK,
        "remote legacy deliver failed: {body}"
    );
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

#[tokio::test]
async fn toggle_fails_closed_on_missing_or_locked_vault_and_corrupt_slots_list() {
    let (mux, _tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    setup_mock_store(&state).await;
    let app = test_app(state.clone());

    // 1. Missing item returns 404 NOT_FOUND, never 200 OK.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items/does-not-exist/agent-access",
        "owner-token",
        Some(serde_json::json!({ "agent_usable": true })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 2. Save an entry, lock the vault, and verify toggle returns 423 LOCKED (never mutates raw name).
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items",
        "owner-token",
        Some(serde_json::json!({ "name": "locked-key", "value": "FAKE-LOCKED-1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    state.svc.secrets.read().await.lock().await.unwrap();
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secrets/items/locked-key/agent-access",
        "owner-token",
        Some(serde_json::json!({ "agent_usable": false })),
    )
    .await;
    assert_eq!(status, StatusCode::LOCKED);
    assert!(!state
        .svc
        .secure_input()
        .is_protected_vault_slot("locked-key"));

    // 3. Corrupt protected-vault-slots.json fails closed for agents and names the cause.
    let (mux2, tab2) = MultiplexerState::new();
    let fixture2 = ServiceFixture::new(mux2);
    let slots_path = fixture2
        .service
        .data_dir()
        .join("secrets")
        .join("protected-vault-slots.json");
    std::fs::create_dir_all(slots_path.parent().unwrap()).unwrap();
    std::fs::write(&slots_path, "not-json").unwrap();
    let state2 = crate::test_support::app_state(&fixture2);
    state2.config.lock().api.token = Some("owner-token".into());
    setup_mock_store(&state2).await;
    let agent_token2 = state2
        .svc
        .frontend_pty_env(Some(&tab2))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app2 = test_app(state2.clone());
    let (status, _) = json_request(
        &app2,
        "POST",
        "/api/secrets/items",
        "owner-token",
        Some(serde_json::json!({ "name": "ordinary-key", "value": "FAKE-CORRUPT-1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = json_request(
        &app2,
        "POST",
        "/api/secrets/items/ordinary-key/value",
        &agent_token2,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body.contains("protected-secrets list could not be loaded"));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["error"]["reason"],
        "protected_list_unreadable"
    );
}

#[tokio::test]
async fn system_prefixes_refused_on_card_and_toggle_but_unprotected_domios_entry_stays_readable() {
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

    // 1. Masked-card requests to any host/system prefix (case-insensitive) are refused.
    for target in [
        "vault:domios-qa-example",
        "vault:DOMIOS-QA-EXAMPLE",
        "vault:codeterm-ci-token",
        "vault:Blueprint-Webhook-1",
        "vault:domios.custom",
        "vault:codeterm:custom",
    ] {
        let (status, body) = json_request(
            &app,
            "POST",
            "/api/secure-input/requests",
            &agent_token,
            Some(serde_json::json!({
                "target": target,
                "kind": "key",
                "reason": "Must refuse system prefix",
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "system target {target} should be refused on card creation: {body}"
        );
    }

    // 2. Existing unprotected domios-qa-example stays readable for local agents (no read regression).
    let (status, save_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items",
        "owner-token",
        Some(serde_json::json!({
            "name": "domios-qa-example",
            "value": "FAKE-QA-READABLE-99",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "save failed: {save_body}");
    let item_id = serde_json::from_str::<serde_json::Value>(&save_body).unwrap()["item_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let (status, reveal_body) = json_request(
        &app,
        "POST",
        "/api/secrets/items/domios-qa-example/value",
        &agent_token,
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "unprotected domios-qa-example must stay readable: {reveal_body}"
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&reveal_body).unwrap()["value"],
        "FAKE-QA-READABLE-99"
    );

    // 3. The agent-access toggle refuses system prefixes by name (any case) and by item_id.
    for path_key in [
        "domios-qa-example",
        "DOMIOS-QA-EXAMPLE",
        "codeterm-ci-token",
        "Blueprint-Webhook-1",
        item_id.as_str(),
    ] {
        let (status, _) = json_request(
            &app,
            "POST",
            &format!("/api/secrets/items/{path_key}/agent-access"),
            "owner-token",
            Some(serde_json::json!({ "agent_usable": true })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "system slot {path_key} must refuse /agent-access"
        );
    }
}

#[tokio::test]
async fn overwrite_of_protected_slot_defaults_switch_off_and_reports_vault_destination() {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    {
        let mut cfg = state.config.lock();
        cfg.integrations.secrets.backend = "bitwarden".into();
        cfg.integrations.secrets.default_organization = "org-1".into();
        cfg.integrations.secrets.default_collection = "coll-1".into();
    }
    state.svc.secure_input().cache_vault_scope_names(
        Some(&[("org-1".into(), "Acme".into())]),
        Some(&[("coll-1".into(), "Shared".into())]),
    );
    setup_mock_store(&state).await;
    let agent_token = state
        .svc
        .frontend_pty_env(Some(&tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    // 1. New slot opens with switch ON and shows cached destination to owner (redacted from agent).
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:rotate-me",
            "kind": "key",
            "reason": "Initial save",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create 1 failed: {body}");
    let agent_view: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(agent_view["allowAgentAccessToggle"], true);
    assert_eq!(agent_view["defaultAgentAccess"], true);
    assert!(agent_view["vaultDestination"].is_null());
    let req_id1 = agent_view["requestId"].as_str().unwrap().to_owned();

    let (status, owner_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id1}"),
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let owner_view: serde_json::Value = serde_json::from_str(&owner_body).unwrap();
    assert_eq!(owner_view["defaultAgentAccess"], true);
    assert_eq!(owner_view["vaultDestination"], "Bitwarden: Acme / Shared");

    // 2. Owner saves protected (allowAgentAccess: false).
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id1}/submit"),
        "owner-token",
        Some(serde_json::json!({
            "value": "FAKE-PROTECTED-V1",
            "allowAgentAccess": false,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 3. Subsequent overwrite request for the protected slot opens with switch OFF (defaultAgentAccess: false).
    let (status, body2) = json_request(
        &app,
        "POST",
        "/api/secure-input/requests",
        &agent_token,
        Some(serde_json::json!({
            "target": "vault:rotate-me",
            "kind": "key",
            "reason": "Rotate existing key",
            "overwrite": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create 2 failed: {body2}");
    let req_id2 = serde_json::from_str::<serde_json::Value>(&body2).unwrap()["requestId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, owner_body2) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id2}"),
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let owner_view2: serde_json::Value = serde_json::from_str(&owner_body2).unwrap();
    assert_eq!(owner_view2["allowAgentAccessToggle"], true);
    assert_eq!(owner_view2["defaultAgentAccess"], false);
    assert_eq!(owner_view2["vaultDestination"], "Bitwarden: Acme / Shared");
}

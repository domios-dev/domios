use super::super::router;
use crate::routes::AppState;
use axum::{
    body::Body,
    http::{Request, StatusCode},
    middleware, Router,
};
use codeterm_service_core::{
    mesh::{
        crown::{
            generate_peer_keypair, sign_request, sign_request_with_agent, AuthenticatedAgent,
            AuthenticatedOrigin,
        },
        types::{AccessLevel, PairedPeer, RELAY_PROTOCOL_VERSION},
    },
    multiplexer::state::MultiplexerState,
    service::{
        secure_input::{self, SecureInputBrowserAction},
        test_fixture::ServiceFixture,
    },
};
use tower::ServiceExt;

fn test_app(state: AppState) -> Router {
    router()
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

fn register_signed_peer(
    state: &AppState,
    peer_id: &str,
    peer_name: &str,
    access_level: AccessLevel,
) -> String {
    let (private_key, public_key) = generate_peer_keypair();
    state.mesh.lock().insert_account_peer_for_test(PairedPeer {
        instance_id: peer_id.into(),
        instance_name: peer_name.into(),
        addresses: Vec::new(),
        api_port: 7685,
        public_key,
        paired_at: "2026-01-01T00:00:00Z".into(),
        last_seen: None,
        online: true,
        is_primary: false,
        access_level,
        domios_version: None,
        domios_build: None,
        web_ui: None,
        relay_protocol_version: RELAY_PROTOCOL_VERSION,
        consecutive_misses: 0,
        last_active_ms: None,
    });
    private_key
}

fn sign_peer_agent(private_key: &str, peer_id: &str, tab_id: &str) -> String {
    sign_request_with_agent(
        private_key,
        peer_id,
        AuthenticatedOrigin::Agent,
        Some(&AuthenticatedAgent {
            instance_id: peer_id.into(),
            tab_id: tab_id.into(),
            can_spawn: false,
        }),
    )
    .unwrap()
}

#[tokio::test]
async fn peer_assisted_login_pins_target_redacts_response_enforces_scope_and_fresh_retry() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());

    let peer_b_key = register_signed_peer(&state, "peer-b", "worker-b", AccessLevel::Full);
    let peer_c_key = register_signed_peer(&state, "peer-c", "worker-c", AccessLevel::Full);
    let peer_ro_key = register_signed_peer(&state, "peer-ro", "readonly-b", AccessLevel::ReadOnly);
    let peer_iso_key = register_signed_peer(
        &state,
        "peer-iso",
        "isolated-b",
        AccessLevel::AgentIsolated,
    );
    let app = test_app(state.clone());

    let valid_payload = serde_json::json!({
        "tabId": "tab-b-1",
        "providerId": "claude",
        "account": "work",
        "loginId": "login-o3a-1",
        "nonce": "nonce-o3a-1",
        "epoch": 1,
        "reason": "Complete Claude sign-in on target B",
        "ttlSecs": 180,
    });

    // 1. ReadOnly and AgentIsolated peers are denied.
    for (key, id) in [(&peer_ro_key, "peer-ro"), (&peer_iso_key, "peer-iso")] {
        let token = sign_request(key, id).unwrap();
        let (status, _) = json_request(
            &app,
            "POST",
            "/api/secure-input/provider-login/assist",
            &token,
            Some(valid_payload.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "non-full peer {id} must fail");
    }

    // 2. Caller-supplied browserUrl / unknown fields are rejected before touching state.
    let agent_b1_token = sign_peer_agent(&peer_b_key, "peer-b", "tab-b-1");
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &agent_b1_token,
        Some(serde_json::json!({
            "tabId": "tab-b-1",
            "providerId": "claude",
            "account": "work",
            "loginId": "login-o3a-1",
            "nonce": "nonce-o3a-1",
            "epoch": 1,
            "reason": "Injected URL attempt",
            "browserUrl": "https://claude.ai/oauth/authorize?state=injected",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 3. Full-access peer B agent creates already-pending request -> pinned strictly to peer-b, redacted.
    let (status, created_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &agent_b1_token,
        Some(valid_payload),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "peer B assist failed: {created_body}");
    let created: serde_json::Value = serde_json::from_str(&created_body).unwrap();
    let req_id = created["requestId"].as_str().unwrap().to_owned();
    assert_eq!(created["status"], "pending");
    assert_eq!(created["targetInstallationId"], "peer-b");
    assert_eq!(created["targetMachineName"], "worker-b");
    assert_eq!(created["isRemote"], true);
    assert_eq!(created["requesterPeerId"], "peer-b");
    assert_eq!(created["requesterTabId"], "tab-b-1");
    assert!(created.get("browserAction").is_none() || created["browserAction"].is_null());

    // 4. Owner A attaches verified official action; owner sees URL, peer B agent stays status-only.
    let official_url = "https://claude.ai/oauth/authorize?client_id=x&state=owner-secret-b";
    state
        .svc
        .secure_input()
        .update_browser_action(
            &req_id,
            Some(SecureInputBrowserAction {
                url: official_url.into(),
                destination_host: "claude.ai".into(),
                account_label: Some("owner@example.test".into()),
                billing_mode: Some("subscription".into()),
                cli_auth_state: Some("signed_out".into()),
                sdk_auth_state: Some("missing".into()),
                entitlement_state: Some("blocked_unverified".into()),
                next_action: Some("Approve sign-in for worker-b".into()),
                recovery_action: None,
                callback_supported: Some(true),
            }),
            secure_input::now_ms(),
        )
        .unwrap();

    let (status, owner_list) = json_request(
        &app,
        "GET",
        "/api/secure-input/requests",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(owner_list.contains(official_url));
    assert!(owner_list.contains("peer-b"));

    // 5. Foreign Full-access peer C and different agent tab on B cannot inspect or cancel B's request.
    let peer_c_token = sign_request(&peer_c_key, "peer-c").unwrap();
    let (status, _) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req_id}"),
        &peer_c_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/provider-login/assist/{req_id}/cancel"),
        &peer_c_token,
        Some(serde_json::json!({ "reason": "foreign cancel" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let agent_b2_token = sign_peer_agent(&peer_b_key, "peer-b", "tab-b-2");
    let (status, _) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req_id}"),
        &agent_b2_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/provider-login/assist/{req_id}/cancel"),
        &agent_b2_token,
        Some(serde_json::json!({ "reason": "wrong tab cancel" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 6. Creating agent tab on B sees status-only (no browserAction or URL).
    let (status, poll_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req_id}"),
        &agent_b1_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "peer B status poll failed: {poll_body}");
    assert!(!poll_body.contains("owner-secret-b") && !poll_body.contains("browserAction"));

    // 7. Disconnect (peer B offline) clears stale browserAction while preserving targetInstallationId=peer-b.
    state
        .mesh
        .lock()
        .paired_peers
        .get_mut("peer-b")
        .unwrap()
        .online = false;
    let (status, offline_list) = json_request(
        &app,
        "GET",
        "/api/secure-input/requests",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let offline_json: serde_json::Value = serde_json::from_str(&offline_list).unwrap();
    let card = offline_json["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["requestId"] == req_id)
        .unwrap();
    assert_eq!(card["targetInstallationId"], "peer-b");
    assert!(card.get("browserAction").is_none() || card["browserAction"].is_null());

    // 8. Reconnect -> creating agent tab cancels stale attempt and starts a fresh retry with fresh nonce/epoch.
    state
        .mesh
        .lock()
        .paired_peers
        .get_mut("peer-b")
        .unwrap()
        .online = true;
    let (status, cancel_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/provider-login/assist/{req_id}/cancel"),
        &agent_b1_token,
        Some(serde_json::json!({ "reason": "Starting fresh attempt" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "peer B cancel failed: {cancel_body}");
    let canceled: serde_json::Value = serde_json::from_str(&cancel_body).unwrap();
    assert_eq!(canceled["status"], "refused");

    let (status, retry_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &agent_b1_token,
        Some(serde_json::json!({
            "tabId": "tab-b-1",
            "providerId": "claude",
            "account": "work",
            "loginId": "login-o3a-2",
            "nonce": "nonce-o3a-2",
            "epoch": 2,
            "reason": "Fresh Claude sign-in retry",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "fresh retry failed: {retry_body}");
    let retried: serde_json::Value = serde_json::from_str(&retry_body).unwrap();
    assert_ne!(retried["requestId"], req_id);
    assert_eq!(retried["targetInstallationId"], "peer-b");
    assert_eq!(retried["consumer"]["loginId"], "login-o3a-2");
    assert_eq!(retried["consumer"]["epoch"], 2);
}

#[tokio::test]
async fn no_pending_helper_agent_flow_requires_owner_start_denies_agent_start_and_binds_fresh_credentials() {
    let (mut mux, local_tab) = MultiplexerState::new();
    let ws = mux.snapshot().workspaces[0].id.clone();
    let claude_tab = mux.create_tab(&ws).unwrap();
    mux.get_tab_mut(&claude_tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());

    let peer_b_key = register_signed_peer(&state, "peer-b", "worker-b", AccessLevel::Full);
    let local_helper_token = state
        .svc
        .frontend_pty_env(Some(&local_tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state.clone());

    // 1. Helper agent H on B (distinct from signed-out Claude tab T) submits an unstarted
    //    `awaitingOwnerStart: true` request to A without pre-existing pending login on B.
    let helper_b_token = sign_peer_agent(&peer_b_key, "peer-b", "helper-tab-b");
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &helper_b_token,
        Some(serde_json::json!({
            "tabId": "claude-tab-b",
            "providerId": "claude",
            "account": "default",
            "reason": "Signed-out Claude tab on B needs owner sign-in",
            "awaitingOwnerStart": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "no-pending assist create failed: {body}");
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let req_id = created["requestId"].as_str().unwrap().to_owned();
    assert_eq!(created["status"], "pending");
    assert_eq!(created["awaitingOwnerStart"], true);
    assert_eq!(created["requesterTabId"], "helper-tab-b");
    assert_eq!(created["consumer"]["tab_id"], "claude-tab-b");
    assert!(created.get("browserAction").is_none() || created["browserAction"].is_null());

    // 2. Submission before owner authorizes start is refused with 409 CONFLICT.
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/submit"),
        "owner-token",
        Some(serde_json::json!({
            "value": "code-too-early",
            "expectedInstallationId": "peer-b",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 3. Agents (local helper tab or remote peer agent) CANNOT call owner start endpoints.
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/provider-login/start"),
        &local_helper_token,
        Some(serde_json::json!({ "expectedInstallationId": "peer-b" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &helper_b_token,
        Some(serde_json::json!({
            "targetInstallationId": state.mesh.lock().status().instance_id,
            "tabId": claude_tab,
            "providerId": "claude",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Target-side peer start refuses wrong installation id with 409 CONFLICT even for Owner origin.
    let owner_peer_token = sign_request(&peer_b_key, "peer-b").unwrap();
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &owner_peer_token,
        Some(serde_json::json!({
            "targetInstallationId": "wrong-installation-id",
            "tabId": claude_tab,
            "providerId": "claude",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 5. Binding a freshly owner-started `(loginId, nonce, epoch)` transitions the request in place
    //    without exposing the verified official URL to the requesting helper agent.
    let bound = state
        .svc
        .secure_input()
        .bind_started_provider_login(
            &req_id,
            Some("peer-b"),
            Some("default".into()),
            "fresh-login-7".into(),
            "fresh-nonce-7".into(),
            7,
            None,
            Some(SecureInputBrowserAction {
                url: "https://claude.ai/oauth/authorize?state=fresh-secret".into(),
                destination_host: "claude.ai".into(),
                account_label: None,
                billing_mode: Some("subscription".into()),
                cli_auth_state: Some("signed_out".into()),
                sdk_auth_state: Some("missing".into()),
                entitlement_state: Some("blocked_unverified".into()),
                next_action: None,
                recovery_action: None,
                callback_supported: Some(true),
            }),
            secure_input::now_ms(),
        )
        .unwrap();
    assert!(!bound.awaiting_owner_start);
    assert_eq!(bound.request_id, req_id);
    let (status, poll_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req_id}"),
        &helper_b_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!poll_body.contains("fresh-secret") && !poll_body.contains("browserAction"));

    // 6. Owner denial on an unstarted request cancels cleanly without starting anything.
    let (status, body2) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &helper_b_token,
        Some(serde_json::json!({
            "tabId": "claude-tab-b",
            "providerId": "claude",
            "reason": "Second request to test owner denial",
            "awaitingOwnerStart": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let req2: serde_json::Value = serde_json::from_str(&body2).unwrap();
    let req2_id = req2["requestId"].as_str().unwrap();
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req2_id}/cancel"),
        "owner-token",
        Some(serde_json::json!({ "reason": "Denied by owner" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, denied_poll) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req2_id}"),
        &helper_b_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let denied_json: serde_json::Value = serde_json::from_str(&denied_poll).unwrap();
    assert_eq!(denied_json["status"], "refused");

    // 7. Already-authenticated skip marks unstarted request Delivered with status-only completion.
    let (status, body3) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &helper_b_token,
        Some(serde_json::json!({
            "tabId": "claude-tab-b",
            "providerId": "claude",
            "reason": "Already authenticated skip check",
            "awaitingOwnerStart": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let req3: serde_json::Value = serde_json::from_str(&body3).unwrap();
    let req3_id = req3["requestId"].as_str().unwrap();
    let skipped = state
        .svc
        .secure_input()
        .complete_already_authenticated(
            req3_id,
            Some("peer-b"),
            "Target machine is already signed in; sign-in skipped",
            secure_input::now_ms(),
        )
        .unwrap();
    assert_eq!(skipped.status, secure_input::SecureInputStatus::Delivered);
    assert!(!skipped.awaiting_owner_start);
}

#[tokio::test]
async fn local_assisted_login_initiate_allows_helper_tab_and_enforces_local_and_explicit_pending_checks() {
    let (mut mux, helper_tab) = MultiplexerState::new();
    let ws = mux.snapshot().workspaces[0].id.clone();
    let claude_tab = mux.create_tab(&ws).unwrap();
    mux.get_tab_mut(&claude_tab).unwrap().agent_type = Some("claude".into());
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());
    let peer_key = register_signed_peer(&state, "peer-a", "owner-a", AccessLevel::Full);
    let helper_token = state
        .svc
        .frontend_pty_env(Some(&helper_tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = test_app(state);

    // 1. Peer caller cannot invoke local-only assist/initiate.
    let peer_token = sign_request(&peer_key, "peer-a").unwrap();
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist/initiate",
        &peer_token,
        Some(serde_json::json!({
            "ownerPeer": "peer-a",
            "tabId": claude_tab,
            "providerId": "claude",
            "reason": "Peer caller must be blocked",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Helper tab passing explicit stale loginId/nonce/epoch when no pending login exists -> 404.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist/initiate",
        &helper_token,
        Some(serde_json::json!({
            "ownerPeer": "peer-a",
            "tabId": claude_tab,
            "providerId": "claude",
            "loginId": "stale-login-id",
            "nonce": "stale-nonce",
            "epoch": 9,
            "reason": "Attach stale pending login",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 3. Helper tab targeting nonexistent tab on B -> 404 (not forbidden for being a different tab).
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist/initiate",
        &helper_token,
        Some(serde_json::json!({
            "ownerPeer": "peer-a",
            "tabId": "nonexistent-tab",
            "providerId": "claude",
            "reason": "Missing target tab",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

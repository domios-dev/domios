use super::super::router;
use super::{build_owner_browser_start_login_request, verify_exact_owner_start_scope};
use crate::routes::AppState;
use axum::{
    body::Body,
    http::{Request, StatusCode},
    middleware, Router,
};
use codeterm_plugin::agent_runtime::RuntimeLoginMethod;
use codeterm_service_core::{
    mesh::{
        crown::{
            generate_peer_keypair, sign_request, sign_request_with_agent, sign_request_with_origin,
            AuthenticatedAgent, AuthenticatedOrigin,
        },
        types::{AccessLevel, PairedPeer, Permission, RELAY_PROTOCOL_VERSION},
    },
    multiplexer::state::MultiplexerState,
    service::{
        secure_input::{self, SecureInputBrowserAction, SecureInputError, SecureInputStatus},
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

pub(in super::super) struct NativeCliLoginFixture {
    pub(in super::super) provider_id: String,
    official_url: String,
    pub(in super::super) destination_host: String,
}

impl NativeCliLoginFixture {
    pub(in super::super) fn url_with_state(&self, state_value: &str) -> String {
        assert!(self.official_url.contains("state=opaque"));
        self.official_url
            .replacen("state=opaque", &format!("state={state_value}"), 1)
    }
}

pub(in super::super) fn register_native_cli_login_provider(
    fixture: &ServiceFixture,
) -> NativeCliLoginFixture {
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(fixture.service.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in native plugins");
    let provider = fixture
        .service
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|p| p.cli_login().is_some())
        .expect("registered native cli-login provider");
    let provider_id = provider.id().to_owned();
    let manifest_dir = codeterm_service_core::test_support::fixture_manifest_dir();
    let repo_root = manifest_dir
        .ancestors()
        .find(|root| root.join("plugins/channel.json").is_file())
        .expect("repository containing plugins/channel.json");
    let channel: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root.join("plugins/channel.json"))
            .expect("read plugins/channel.json"),
    )
    .expect("parse plugins/channel.json");
    let plugin_path = channel["plugins"]
        .as_array()
        .expect("channel plugins array")
        .iter()
        .find(|entry| entry["id"].as_str() == Some(provider_id.as_str()))
        .and_then(|entry| entry["path"].as_str())
        .expect("channel entry for registered native provider");
    let osc_fixture: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(
            repo_root
                .join("plugins")
                .join(plugin_path)
                .join("tests/fixtures/login-osc.json"),
        )
        .expect("read provider login-osc.json fixture"),
    )
    .expect("parse provider login-osc.json fixture");
    let official_url = osc_fixture["url"]
        .as_str()
        .expect("provider login-osc.json url")
        .to_owned();
    let destination_host = url::Url::parse(&official_url)
        .expect("parse official oauth url")
        .host_str()
        .expect("official oauth url host")
        .to_owned();
    NativeCliLoginFixture {
        provider_id,
        official_url,
        destination_host,
    }
}

#[test]
fn production_conversion_separates_account_from_method_for_default_and_named_accounts() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let native = register_native_cli_login_provider(&fixture);
    let provider = fixture
        .service
        .agent_registry
        .provider_arc(&native.provider_id)
        .expect("native provider registered");
    let methods = provider.cli_login().expect("native cli_login").methods;

    // 1. Default account + default profile (None) + owner selects "subscription" -> allowed.
    assert_eq!(
        verify_exact_owner_start_scope("default", None, Some("default"), None).unwrap(),
        ("default", None)
    );
    let req_default =
        build_owner_browser_start_login_request(&native.provider_id, "subscription", &methods)
            .expect("subscription must convert cleanly");
    assert_eq!(req_default.action.as_deref(), Some("start"));
    assert_eq!(
        req_default.provider_id.as_deref(),
        Some(native.provider_id.as_str())
    );
    assert_eq!(req_default.account, None);
    assert_eq!(req_default.method, Some(RuntimeLoginMethod::Browser));
    assert_eq!(req_default.method_id.as_deref(), Some("subscription"));
    assert!(req_default.owner_confirmed);

    // 2. Named account "work" + matching named profile "corp" + valid method "sso" -> allowed.
    assert_eq!(
        verify_exact_owner_start_scope("work", Some("corp"), Some("work"), Some("corp")).unwrap(),
        ("work", Some("corp"))
    );
    let req_named = build_owner_browser_start_login_request(&native.provider_id, "sso", &methods)
        .expect("sso must convert cleanly for named account");
    assert_eq!(req_named.account, None);
    assert_eq!(req_named.method, Some(RuntimeLoginMethod::Browser));
    assert_eq!(req_named.method_id.as_deref(), Some("sso"));

    // 3. Account names ("default", "work") and blank values are rejected as method IDs.
    for bad in ["", "default", "work", "unknown"] {
        let Err(err) = build_owner_browser_start_login_request(&native.provider_id, bad, &methods)
        else {
            panic!("Accepted invalid sign-in method '{bad}'");
        };
        assert_eq!(err.0, StatusCode::BAD_REQUEST, "bad method '{bad}'");
    }

    // 4. Exact owner scope rejects missing expectedAccount (400), default->named profile drift
    //    (None -> Some("corp")), named->default profile drift (Some("corp") -> None), and mismatched names.
    assert_eq!(
        verify_exact_owner_start_scope("default", None, None, None)
            .unwrap_err()
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        verify_exact_owner_start_scope("default", None, Some(""), None)
            .unwrap_err()
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        verify_exact_owner_start_scope("default", Some("corp"), Some("default"), None)
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        verify_exact_owner_start_scope("default", None, Some("default"), Some("corp"))
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        verify_exact_owner_start_scope("work", None, Some("default"), None)
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        verify_exact_owner_start_scope("default", Some("alt"), Some("default"), Some("corp"))
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn peer_assisted_login_pins_target_redacts_response_enforces_scope_and_fresh_retry() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let native = register_native_cli_login_provider(&fixture);
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());

    let peer_b_key = register_signed_peer(&state, "peer-b", "worker-b", AccessLevel::Full);
    let peer_c_key = register_signed_peer(&state, "peer-c", "worker-c", AccessLevel::Full);
    let peer_ro_key = register_signed_peer(&state, "peer-ro", "readonly-b", AccessLevel::ReadOnly);
    let peer_iso_key =
        register_signed_peer(&state, "peer-iso", "isolated-b", AccessLevel::AgentIsolated);
    let peer_admin_key = register_signed_peer(
        &state,
        "peer-admin",
        "custom-admin-b",
        AccessLevel::Custom(vec![Permission::Admin]),
    );
    let app = test_app(state.clone());

    let valid_payload = serde_json::json!({
        "tabId": "tab-b-1",
        "providerId": native.provider_id,
        "account": "work",
        "loginId": "login-o3a-1",
        "nonce": "nonce-o3a-1",
        "epoch": 1,
        "reason": "Complete provider sign-in on target B",
        "ttlSecs": 180,
    });

    // 1. ReadOnly, AgentIsolated, and Custom(Admin) peers are denied on Full-only routes.
    for (key, id) in [
        (&peer_ro_key, "peer-ro"),
        (&peer_iso_key, "peer-iso"),
        (&peer_admin_key, "peer-admin"),
    ] {
        let token = sign_request_with_origin(key, id, AuthenticatedOrigin::Owner).unwrap();
        let (status, _) = json_request(
            &app,
            "POST",
            "/api/secure-input/provider-login/assist",
            &token,
            Some(valid_payload.clone()),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "non-full peer {id} must fail"
        );
    }
    let own_id = state.mesh.lock().status().instance_id;
    let admin_owner_token =
        sign_request_with_origin(&peer_admin_key, "peer-admin", AuthenticatedOrigin::Owner)
            .unwrap();
    for (path, payload) in [
        (
            "/api/secure-input/deliver",
            Some(serde_json::json!({
                "requestId": "sir_admin_denied",
                "targetInstallationId": own_id,
                "consumer": {
                    "type": "provider_login",
                    "tab_id": "tab-b-1",
                    "provider_id": native.provider_id,
                    "account": "work",
                    "login_id": "login-o3a-1",
                    "nonce": "nonce-o3a-1",
                    "epoch": 1
                },
                "kind": "code",
                "expiresAtMs": secure_input::now_ms().saturating_add(60_000),
                "value": "opaque-code"
            })),
        ),
        (
            "/api/secure-input/provider-login/browser-action",
            Some(serde_json::json!({
                "targetInstallationId": own_id,
                "tabId": "tab-b-1",
                "providerId": native.provider_id,
                "account": "work",
                "loginId": "login-o3a-1",
                "nonce": "nonce-o3a-1",
                "epoch": 1
            })),
        ),
        ("/api/secure-input/provider-login/notify-changed", None),
        (
            "/api/secure-input/provider-login/start",
            Some(serde_json::json!({
                "targetInstallationId": own_id,
                "tabId": "tab-b-1",
                "providerId": native.provider_id,
                "expectedAccount": "work",
                "methodId": "subscription"
            })),
        ),
    ] {
        let (status, _) = json_request(&app, "POST", path, &admin_owner_token, payload).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "Custom(Admin) peer must be refused on {path}"
        );
    }

    // 2. Caller-supplied browserUrl / unknown fields are rejected before touching state.
    let agent_b1_token = sign_peer_agent(&peer_b_key, "peer-b", "tab-b-1");
    let injected_url = native.url_with_state("injected");
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &agent_b1_token,
        Some(serde_json::json!({
            "tabId": "tab-b-1",
            "providerId": native.provider_id,
            "account": "work",
            "loginId": "login-o3a-1",
            "nonce": "nonce-o3a-1",
            "epoch": 1,
            "reason": "Injected URL attempt",
            "browserUrl": injected_url,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 3. Preserved already-pending path creates request pinned to peer-b with redacted response.
    let (status, created_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &agent_b1_token,
        Some(valid_payload),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "peer B assist failed: {created_body}"
    );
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
    let official_url = native.url_with_state("owner-secret-b");
    state
        .svc
        .secure_input()
        .update_browser_action(
            &req_id,
            Some(SecureInputBrowserAction {
                url: official_url.clone(),
                destination_host: native.destination_host.clone(),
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
    assert!(owner_list.contains(&official_url));
    assert!(owner_list.contains("peer-b"));

    // 5. Foreign Full-access peer C and different agent tab on B cannot inspect or cancel.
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
    let agent_b2_token = sign_peer_agent(&peer_b_key, "peer-b", "tab-b-2");
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/provider-login/assist/{req_id}/cancel"),
        &agent_b2_token,
        Some(serde_json::json!({ "reason": "wrong tab cancel" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 6. Creating agent tab on B sees status-only, disconnect clears browserAction, cancel + fresh retry works.
    let (status, poll_body) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req_id}"),
        &agent_b1_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!poll_body.contains("owner-secret-b") && !poll_body.contains("browserAction"));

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

    state
        .mesh
        .lock()
        .paired_peers
        .get_mut("peer-b")
        .unwrap()
        .online = true;
    let (status, reconnected_get) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id}"),
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let reconnected_card: serde_json::Value = serde_json::from_str(&reconnected_get).unwrap();
    assert!(
        reconnected_card.get("browserAction").is_none()
            || reconnected_card["browserAction"].is_null()
    );

    // 7. Re-attaching a link then downgrading peer B to Custom(Admin) clears the stale link
    //    and revokes peer status/cancel access until Full access is restored.
    state
        .svc
        .secure_input()
        .update_browser_action(
            &req_id,
            Some(SecureInputBrowserAction {
                url: official_url,
                destination_host: native.destination_host,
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
    assert!(state
        .mesh
        .lock()
        .set_peer_access("peer-b", AccessLevel::Custom(vec![Permission::Admin])));
    let (status, downgraded_get) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/requests/{req_id}"),
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let downgraded_card: serde_json::Value = serde_json::from_str(&downgraded_get).unwrap();
    assert!(
        downgraded_card.get("browserAction").is_none()
            || downgraded_card["browserAction"].is_null()
    );
    let (status, _) = json_request(
        &app,
        "GET",
        &format!("/api/secure-input/provider-login/assist/{req_id}"),
        &agent_b1_token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/provider-login/assist/{req_id}/cancel"),
        &agent_b1_token,
        Some(serde_json::json!({ "reason": "downgraded peer cancel" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    assert!(state
        .mesh
        .lock()
        .set_peer_access("peer-b", AccessLevel::Full));
    let (status, cancel_body) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/provider-login/assist/{req_id}/cancel"),
        &agent_b1_token,
        Some(serde_json::json!({ "reason": "Starting fresh attempt" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&cancel_body).unwrap()["status"],
        "refused"
    );

    let (status, retry_body) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &agent_b1_token,
        Some(serde_json::json!({
            "tabId": "tab-b-1",
            "providerId": native.provider_id,
            "account": "work",
            "loginId": "login-o3a-2",
            "nonce": "nonce-o3a-2",
            "epoch": 2,
            "reason": "Fresh provider sign-in retry",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let retried: serde_json::Value = serde_json::from_str(&retry_body).unwrap();
    assert_ne!(retried["requestId"], req_id);
    assert_eq!(retried["consumer"]["epoch"], 2);
}

#[tokio::test]
async fn no_pending_helper_flow_denies_agent_paid_method_guards_concurrent_clicks_and_rejects_stale_scope(
) {
    let (mut mux, helper_tab) = MultiplexerState::new();
    let ws = mux.snapshot().workspaces[0].id.clone();
    let provider_tab = mux.create_tab(&ws).unwrap();
    let fixture = ServiceFixture::new(mux);
    let native = register_native_cli_login_provider(&fixture);
    {
        let mut mux_guard = fixture.service.mux.write();
        let target = mux_guard.get_tab_mut(&provider_tab).unwrap();
        target.agent_type = Some(native.provider_id.clone());
        target.restorable_launch.account_id = Some("work".into());
    }
    let state = crate::test_support::app_state(&fixture);
    state.config.lock().api.token = Some("owner-token".into());

    let peer_b_key = register_signed_peer(&state, "peer-b", "worker-b", AccessLevel::Full);
    let peer_admin_key = register_signed_peer(
        &state,
        "peer-admin",
        "custom-admin-b",
        AccessLevel::Custom(vec![Permission::Admin]),
    );
    let helper_token = state
        .svc
        .frontend_pty_env(Some(&helper_tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let helper_b_token = sign_peer_agent(&peer_b_key, "peer-b", "helper-tab-b");
    let mesh_peer_token = sign_request(&peer_b_key, "peer-b").unwrap();
    let admin_owner_token =
        sign_request_with_origin(&peer_admin_key, "peer-admin", AuthenticatedOrigin::Owner)
            .unwrap();
    let owner_peer_token =
        sign_request_with_origin(&peer_b_key, "peer-b", AuthenticatedOrigin::Owner).unwrap();
    let app = test_app(state.clone());

    // 1. Agent CANNOT pre-select paid billing ("console") on unstarted requests on A or B.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &helper_b_token,
        Some(serde_json::json!({
            "tabId": "provider-tab-b",
            "providerId": native.provider_id,
            "account": "default",
            "methodId": "console",
            "reason": "Agent attempting paid method pre-selection",
            "awaitingOwnerStart": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist/initiate",
        &helper_token,
        Some(serde_json::json!({
            "ownerPeer": "peer-b",
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "account": "work",
            "methodId": "console",
            "reason": "Local helper attempting paid method pre-selection",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 2. Helper agent creates unstarted request with account "default" and NO methodId:
    //    Owner A sees explicit ownerStartMethods (marking console paidBilling=true); agent sees neither.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist",
        &helper_b_token,
        Some(serde_json::json!({
            "tabId": "provider-tab-b",
            "providerId": native.provider_id,
            "account": "default",
            "reason": "Signed-out provider tab on B needs owner sign-in",
            "awaitingOwnerStart": true,
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "unstarted assist create failed: {body}"
    );
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let req_id = created["requestId"].as_str().unwrap().to_owned();
    assert_eq!(created["awaitingOwnerStart"], true);
    assert!(created.get("ownerStartMethods").is_none());

    let (status, owner_list) = json_request(
        &app,
        "GET",
        "/api/secure-input/requests",
        "owner-token",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let listed: serde_json::Value = serde_json::from_str(&owner_list).unwrap();
    let card = listed["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["requestId"] == req_id)
        .unwrap();
    let methods = card["ownerStartMethods"].as_array().unwrap();
    assert!(methods.iter().any(|m| m["id"] == "subscription"));
    assert!(methods
        .iter()
        .any(|m| m["id"] == "console" && m["paidBilling"] == true));

    // 3. Owner start route rejects unsupported method ("default") BEFORE claiming and rejects non-owner callers.
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/provider-login/start"),
        "owner-token",
        Some(serde_json::json!({
            "expectedInstallationId": "peer-b",
            "methodId": "default",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/secure-input/requests/{req_id}/provider-login/start"),
        &helper_token,
        Some(serde_json::json!({
            "expectedInstallationId": "peer-b",
            "methodId": "subscription",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Atomic claim guards concurrent owner clicks & cancellation races, and uncertain transport never replays.
    let now = secure_input::now_ms();
    let claimed = state
        .svc
        .secure_input()
        .claim_provider_login_start(&req_id, Some("peer-b"), now)
        .unwrap();
    assert_eq!(claimed.status, SecureInputStatus::Submitting);
    assert!(matches!(
        state
            .svc
            .secure_input()
            .claim_provider_login_start(&req_id, Some("peer-b"), now),
        Err(SecureInputError::Conflict(_))
    ));
    assert!(matches!(
        state
            .svc
            .secure_input()
            .cancel(&req_id, None, true, Some("race cancel"), now),
        Err(SecureInputError::Conflict(_))
    ));
    let uncertain = state
        .svc
        .secure_input()
        .mark_claimed_provider_login_start_uncertain(
            &req_id,
            Some("peer-b"),
            "Remote start transport timed out",
            now,
        )
        .unwrap();
    assert_eq!(uncertain.status, SecureInputStatus::Uncertain);
    assert!(matches!(
        state
            .svc
            .secure_input()
            .claim_provider_login_start(&req_id, Some("peer-b"), now),
        Err(SecureInputError::Conflict(_))
    ));

    // 5. Target-side peer start route enforces exact Full + Owner origin, installation id, bound account/profile, and supported method.
    let own_id = state.mesh.lock().status().instance_id;
    for (label, denied_token) in [
        ("full peer agent origin", &helper_b_token),
        ("full peer mesh origin", &mesh_peer_token),
        ("custom admin owner origin", &admin_owner_token),
    ] {
        let (status, _) = json_request(
            &app,
            "POST",
            "/api/secure-input/provider-login/start",
            denied_token,
            Some(serde_json::json!({
                "targetInstallationId": own_id,
                "tabId": provider_tab,
                "providerId": native.provider_id,
                "expectedAccount": "work",
                "methodId": "subscription",
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{label} must be refused on provider-login/start"
        );
    }

    // Mismatched expectedAccount ("default" vs bound "work") fails closed with 409 CONFLICT.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &owner_peer_token,
        Some(serde_json::json!({
            "targetInstallationId": own_id,
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "expectedAccount": "default",
            "methodId": "subscription",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Missing expectedAccount is rejected with 400 BAD_REQUEST before login.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &owner_peer_token,
        Some(serde_json::json!({
            "targetInstallationId": own_id,
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "methodId": "subscription",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Named-to-default profile mismatch (expectedProfile="corp" while tab has None) -> 409 CONFLICT.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &owner_peer_token,
        Some(serde_json::json!({
            "targetInstallationId": own_id,
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "expectedAccount": "work",
            "expectedProfile": "corp",
            "methodId": "subscription",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Default-to-named profile switch (tab switched to launchProfile="corp" while A sends expectedProfile=null) -> 409 CONFLICT.
    state
        .svc
        .mux
        .write()
        .get_tab_mut(&provider_tab)
        .unwrap()
        .agent_runtime_config = Some(serde_json::json!({ "launchProfile": "corp" }));
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &owner_peer_token,
        Some(serde_json::json!({
            "targetInstallationId": own_id,
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "expectedAccount": "work",
            "expectedProfile": null,
            "methodId": "subscription",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Unsupported method ("default") with matching exact scope fails closed with 400 BAD_REQUEST without starting any login.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/start",
        &owner_peer_token,
        Some(serde_json::json!({
            "targetInstallationId": own_id,
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "expectedAccount": "work",
            "expectedProfile": "corp",
            "methodId": "default",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn local_assisted_login_initiate_validates_bound_account_and_allows_helper_tab() {
    let (mut mux, helper_tab) = MultiplexerState::new();
    let ws = mux.snapshot().workspaces[0].id.clone();
    let provider_tab = mux.create_tab(&ws).unwrap();
    let fixture = ServiceFixture::new(mux);
    let native = register_native_cli_login_provider(&fixture);
    {
        let mut mux_guard = fixture.service.mux.write();
        let target = mux_guard.get_tab_mut(&provider_tab).unwrap();
        target.agent_type = Some(native.provider_id.clone());
        target.restorable_launch.account_id = Some("work".into());
    }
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
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "account": "work",
            "reason": "Peer caller must be blocked",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 2. Helper tab supplying wrong account ("default" when tab is bound to "work") -> 409 CONFLICT.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist/initiate",
        &helper_token,
        Some(serde_json::json!({
            "ownerPeer": "peer-a",
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "account": "default",
            "reason": "Mismatched account",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 3. Helper tab passing explicit stale loginId/nonce/epoch when no pending login exists -> 404.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/secure-input/provider-login/assist/initiate",
        &helper_token,
        Some(serde_json::json!({
            "ownerPeer": "peer-a",
            "tabId": provider_tab,
            "providerId": native.provider_id,
            "account": "work",
            "loginId": "stale-login-id",
            "nonce": "stale-nonce",
            "epoch": 9,
            "reason": "Attach stale pending login",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

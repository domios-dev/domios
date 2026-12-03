use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    middleware,
    routing::{get, post},
    Router,
};
use codeterm_service_core::{
    config::schema::AppConfig,
    multiplexer::state::MultiplexerState,
    secrets::{mock::MockStore, SecretError, SecretStore, SecretString, UnlockCredentials},
    service::test_fixture::ServiceFixture,
    startup::{
        read_telegram_host_token_at, save_telegram_host_token_at, TELEGRAM_MISSING_TOKEN_ERROR,
        TELEGRAM_SECRET_NAME,
    },
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tower::ServiceExt;

use super::{bridge_start, bridge_state, set_telegram_enabled};
use crate::routes::AppState;

fn config_with_allowlist() -> Mutex<AppConfig> {
    let mut cfg = AppConfig::default();
    cfg.integrations.telegram_enabled = true;
    cfg.integrations.telegram_allowed_users = vec!["42".to_string()];
    Mutex::new(cfg)
}

fn bridge_router(state: AppState) -> Router {
    Router::new()
        .route("/api/bridge/state", get(bridge_state))
        .route("/api/bridge/start", post(bridge_start))
        .with_state(state)
}

fn secrets_and_bridge_router(state: AppState) -> Router {
    Router::new()
        .route("/api/bridge/state", get(bridge_state))
        .route("/api/secrets/items", post(crate::secrets_routes::save_item))
        .route(
            "/api/secrets/items/{name}",
            get(crate::secrets_routes::get_item_metadata)
                .delete(crate::secrets_routes::delete_item),
        )
        .route(
            "/api/secrets/items/{name}/value",
            post(crate::secrets_routes::reveal_value),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::auth_middleware,
        ))
        .with_state(state)
}

#[tokio::test]
async fn bridge_start_always_uses_host_slot_and_returns_clear_missing_token_error() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    *state.svc.secrets.write().await = Arc::new(MockStore::new());

    let app = bridge_router(state.clone());
    for payload in [
        json!({"service": "telegram"}),
        json!({"service": "telegram", "ensure_token": false}),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/bridge/start")
                    .header("content-type", "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PRECONDITION_FAILED);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert_eq!(text, TELEGRAM_MISSING_TOKEN_ERROR);
        assert!(!text.contains("telegram.token"));
        assert!(!state.config.lock().integrations.telegram_enabled);
    }
}

#[tokio::test]
async fn bridge_start_returns_service_unavailable_when_host_secret_file_is_corrupt() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    *state.svc.secrets.write().await = Arc::new(MockStore::new());
    std::fs::write(state.svc.data_dir().join(".secrets"), "{corrupt").unwrap();

    let response = bridge_router(state)
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/bridge/start")
                .header("content-type", "application/json")
                .body(Body::from(json!({"service": "telegram"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(text.contains("Cannot read Telegram bot token"));
    assert!(!text.contains("telegram.token"));
}

#[tokio::test]
async fn bridge_state_reports_host_slot_presence_offline_with_locked_backend() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let locked_backend = Arc::new(MockStore::new());
    locked_backend.lock().await.unwrap();
    *state.svc.secrets.write().await = locked_backend;

    let app = bridge_router(state.clone());
    let before = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/bridge/state?service=telegram")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(before.status(), StatusCode::OK);
    let before_body: Value =
        serde_json::from_slice(&to_bytes(before.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(before_body["token_present"], false);
    assert_eq!(before_body["has_secret_in_vault"], false);
    assert_eq!(before_body["bot_id"], Value::Null);
    assert_eq!(before_body["secret_name"], TELEGRAM_SECRET_NAME);

    save_telegram_host_token_at(state.svc.data_dir(), "123456789:fixture-secret", true).unwrap();

    let after = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/bridge/state?service=telegram")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(after.status(), StatusCode::OK);
    let after_body: Value =
        serde_json::from_slice(&to_bytes(after.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(after_body["token_present"], true);
    assert_eq!(after_body["has_secret_in_vault"], true);
    assert_eq!(after_body["bot_id"], 123_456_789);

    // When a running bridge attaches a different bot id on ThreadService, attached_bot_id takes precedence.
    state
        .svc
        .ext::<Arc<codeterm_bridge::bridge::threads::ThreadService>>()
        .attach(
            Arc::new(
                codeterm_bridge::bridge::threads::TelegramTopicTransport::new(
                    "987654321:attached-secret".into(),
                ),
            ),
            987_654_321,
        );
    let attached = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/bridge/state?service=telegram")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(attached.status(), StatusCode::OK);
    let attached_body: Value =
        serde_json::from_slice(&to_bytes(attached.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(attached_body["token_present"], true);
    assert_eq!(attached_body["bot_id"], 987_654_321);
}

#[tokio::test]
async fn secrets_api_routes_telegram_bot_token_to_host_slot_only_and_enforces_owner_authority() {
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

    let backend = Arc::new(MockStore::new());
    backend.lock().await.unwrap();
    *state.svc.secrets.write().await = backend.clone();

    let app = secrets_and_bridge_router(state.clone());

    // Agent cannot write telegram_bot_token directly through /api/secrets/items.
    let agent_save = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/secrets/items")
                .header("authorization", format!("Bearer {agent_token}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "name": TELEGRAM_SECRET_NAME,
                        "value": "777:agent-attempt",
                        "overwrite": true,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(agent_save.status(), StatusCode::FORBIDDEN);

    // Owner (Settings / <ds-connect id="telegram" />) saves straight to host slot
    // even while the configured backend is locked.
    let owner_save = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/secrets/items")
                .header("authorization", "Bearer owner-token")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "name": TELEGRAM_SECRET_NAME,
                        "value": "777777777:settings-host-token",
                        "overwrite": true,
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(owner_save.status(), StatusCode::OK);
    assert_eq!(
        read_telegram_host_token_at(state.svc.data_dir()).unwrap(),
        Some("777777777:settings-host-token".to_string())
    );

    // Backend never received telegram_bot_token.
    backend
        .unlock(UnlockCredentials::with_password(SecretString::from("ok")))
        .await
        .unwrap();
    assert!(matches!(
        backend.get(TELEGRAM_SECRET_NAME).await,
        Err(SecretError::NotFound)
    ));

    // Agent cannot reveal or delete the reserved host slot.
    let agent_reveal = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/secrets/items/{TELEGRAM_SECRET_NAME}/value"))
                .header("authorization", format!("Bearer {agent_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(agent_reveal.status(), StatusCode::FORBIDDEN);

    // Owner delete removes it from the host slot.
    let owner_delete = app
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/secrets/items/{TELEGRAM_SECRET_NAME}"))
                .header("authorization", "Bearer owner-token")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(owner_delete.status(), StatusCode::OK);
    assert_eq!(
        read_telegram_host_token_at(state.svc.data_dir()).unwrap(),
        None
    );
}

#[test]
fn set_telegram_enabled_returns_the_config_it_persisted() {
    let state = config_with_allowlist();
    let mut saved = None;

    let snapshot = set_telegram_enabled(&state, false, |state, next| {
        codeterm_service_core::config::save_config_and_apply_with(state, next, |cfg| {
            saved = Some(serde_json::to_value(cfg).unwrap());
            Ok(())
        })
    });

    let snapshot = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(Some(&snapshot), saved.as_ref());
    assert_eq!(snapshot, serde_json::to_value(&*state.lock()).unwrap());
    assert_eq!(snapshot["integrations"]["telegram_enabled"], false);
    assert_eq!(
        snapshot["integrations"]["telegram_allowed_users"],
        json!(["42"])
    );
}

#[test]
fn set_telegram_enabled_returns_memory_state_when_save_fails() {
    let state = config_with_allowlist();

    let snapshot = set_telegram_enabled(&state, false, |_, _| Err("disk full".to_string()));

    assert!(!snapshot.integrations.telegram_enabled);
    assert!(!state.lock().integrations.telegram_enabled);
    assert_eq!(
        snapshot.integrations.telegram_allowed_users,
        vec!["42".to_string()]
    );
}

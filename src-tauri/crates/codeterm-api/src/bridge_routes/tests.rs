use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    routing::{get, post},
    Router,
};
use codeterm_service_core::{
    config::schema::AppConfig,
    multiplexer::state::MultiplexerState,
    secrets::{mock::MockStore, SaveRequest, SecretStore, SecretString},
    service::test_fixture::ServiceFixture,
    startup::{TELEGRAM_MISSING_TOKEN_ERROR, TELEGRAM_SECRET_NAME},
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

#[tokio::test]
async fn bridge_start_always_uses_secret_store_and_returns_clear_missing_token_error() {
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
async fn bridge_start_returns_service_unavailable_when_secret_store_is_locked() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let store = Arc::new(MockStore::new());
    store.lock().await.unwrap();
    *state.svc.secrets.write().await = store;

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
async fn bridge_state_reports_secret_store_presence_without_token_file() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let state = crate::test_support::app_state(&fixture);
    let store = Arc::new(MockStore::new());
    *state.svc.secrets.write().await = store.clone();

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
    assert_eq!(before_body["secret_name"], TELEGRAM_SECRET_NAME);

    store
        .save(SaveRequest {
            name: TELEGRAM_SECRET_NAME.to_string(),
            value: SecretString::from("123456789:fixture-secret"),
            notes: None,
            folder: None,
            organization: None,
            collection: None,
            overwrite: true,
        })
        .await
        .unwrap();

    let after = app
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

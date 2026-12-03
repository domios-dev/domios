use std::sync::Arc;

use codeterm_service_core::{
    multiplexer::state::MultiplexerState, secrets::mock::MockStore,
    service::test_fixture::ServiceFixture, startup::TELEGRAM_MISSING_TOKEN_ERROR,
};
use serde_json::json;

#[test]
fn bridge_restart_uses_secret_store_resolver_and_reports_clear_missing_token_error() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    codeterm_service_core::async_runtime::block_on(async {
        *svc.secrets.write().await = Arc::new(MockStore::new());
    });

    let err = super::dispatch("bridge.restart", &None, &svc)
        .expect_err("bridge.restart must fail when secret store has no telegram_bot_token");
    assert_eq!(err.code, -32603);
    assert_eq!(err.message, TELEGRAM_MISSING_TOKEN_ERROR);
    assert!(!err.message.contains("telegram.token"));
    assert!(!err.message.contains("secrets_dir"));
}

#[test]
fn bridge_react_uses_secret_store_resolver_and_reports_clear_missing_token_error() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    codeterm_service_core::async_runtime::block_on(async {
        *svc.secrets.write().await = Arc::new(MockStore::new());
    });

    let err = super::dispatch(
        "bridge.react",
        &Some(json!({"chat_id": 42, "message_id": 7, "emoji": "👍"})),
        &svc,
    )
    .expect_err("bridge.react must fail when secret store has no telegram_bot_token");
    assert_eq!(err.code, -32603);
    assert_eq!(err.message, TELEGRAM_MISSING_TOKEN_ERROR);
}

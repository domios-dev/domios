use std::sync::Arc;
use std::time::Duration;

use super::{
    resolve_telegram_token_from_store, restart_telegram_bridge, start_telegram_bridge_with_base,
    stop_telegram_bridge, BridgeStartError, TelegramTokenError, TELEGRAM_MISSING_TOKEN_ERROR,
    TELEGRAM_SECRET_NAME,
};
use crate::multiplexer::state::MultiplexerState;
use crate::secrets::{mock::MockStore, SaveRequest, SecretStore, SecretString};
use crate::service::test_fixture::ServiceFixture;

async fn save_token(store: &dyn SecretStore, value: &str) {
    store
        .save(SaveRequest {
            name: TELEGRAM_SECRET_NAME.to_string(),
            value: SecretString::from(value),
            notes: None,
            folder: None,
            organization: None,
            collection: None,
            overwrite: true,
        })
        .await
        .expect("save fixture token");
}

#[tokio::test]
async fn resolver_reads_trimmed_token_from_secret_store() {
    let store = MockStore::new();
    save_token(&store, "  123456789:fixture-token-value  \n").await;

    let token = resolve_telegram_token_from_store(&store)
        .await
        .expect("token should resolve from secret store");
    assert_eq!(token, "123456789:fixture-token-value");
}

#[tokio::test]
async fn resolver_missing_or_blank_token_returns_clear_request_error_without_file_path() {
    let empty = MockStore::new();
    let err = resolve_telegram_token_from_store(&empty)
        .await
        .expect_err("empty store must fail");
    assert_eq!(err, TelegramTokenError::Missing);
    assert_eq!(err.to_string(), TELEGRAM_MISSING_TOKEN_ERROR);
    assert!(!err.to_string().contains("telegram.token"));
    assert!(!err.to_string().contains("secrets_dir"));

    let blank = MockStore::new();
    save_token(&blank, "   \n\t  ").await;
    let err = resolve_telegram_token_from_store(&blank)
        .await
        .expect_err("blank token must be treated as missing");
    assert_eq!(err, TelegramTokenError::Missing);
    assert_eq!(err.to_string(), TELEGRAM_MISSING_TOKEN_ERROR);
}

#[tokio::test]
async fn resolver_surfaces_locked_and_unavailable_store_errors() {
    let locked = MockStore::new();
    save_token(&locked, "123456789:fixture-token-value").await;
    locked.lock().await.expect("lock mock store");

    let err = resolve_telegram_token_from_store(&locked)
        .await
        .expect_err("locked store must fail");
    assert!(matches!(err, TelegramTokenError::Store(_)));
    assert!(err.to_string().contains("Cannot read Telegram bot token"));
    assert!(!err.to_string().contains("telegram.token"));

    let unavailable = MockStore::new_unavailable("backend offline");
    let err = resolve_telegram_token_from_store(&unavailable)
        .await
        .expect_err("unavailable store must fail");
    assert!(matches!(err, TelegramTokenError::Store(_)));
    assert!(err.to_string().contains("backend offline"));
}

#[tokio::test]
async fn restart_fails_with_clear_error_when_secret_store_is_empty() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    *svc.secrets.write().await = Arc::new(MockStore::new());

    let err = restart_telegram_bridge(&svc)
        .await
        .expect_err("restart without stored token must fail");
    assert_eq!(err, BridgeStartError::Token(TelegramTokenError::Missing));
    assert_eq!(err.to_string(), TELEGRAM_MISSING_TOKEN_ERROR);
    assert!(!svc
        .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
        .is_active());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn start_reads_secret_store_and_polls_updates_without_token_file() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    let store = Arc::new(MockStore::new());
    save_token(store.as_ref(), "987654321:fixture-bot-token").await;
    *svc.secrets.write().await = store;

    let mut server = mockito::Server::new_async().await;
    let poll = server
        .mock("POST", "/bot987654321:fixture-bot-token/getUpdates")
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":[]}"#)
        .expect_at_least(1)
        .create_async()
        .await;

    {
        let _op = svc
            .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
            .op_guard()
            .await;
        start_telegram_bridge_with_base(&svc, Some(server.url()))
            .await
            .expect("bridge start must succeed using secret store token alone");
    }

    let supervisor = svc.ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>();
    assert!(supervisor.is_active());
    assert_eq!(
        svc.ext::<Arc<codeterm_bridge::bridge::threads::ThreadService>>()
            .attached_bot_id(),
        Some(987_654_321)
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while supervisor.snapshot().last_poll_ok.is_none() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "poller did not complete a getUpdates call using the secret-store token"
        );
        tokio::task::yield_now().await;
    }

    stop_telegram_bridge(&svc)
        .await
        .expect("bridge stop should succeed");
    assert!(!supervisor.is_active());
    poll.assert_async().await;
}

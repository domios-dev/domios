use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::{
    delete_telegram_host_token_at, legacy_telegram_token_path, read_telegram_host_token_at,
    resolve_or_migrate_telegram_token_at, restart_telegram_bridge, save_telegram_host_token_at,
    start_telegram_bridge_with_base, stop_telegram_bridge, token, BridgeStartError,
    TelegramTokenError, TelegramTokenSource, TELEGRAM_MISSING_TOKEN_ERROR, TELEGRAM_SECRET_NAME,
};
use crate::multiplexer::state::MultiplexerState;
use crate::secrets::{
    mock::MockStore, ListFilter, SaveRequest, SecretError, SecretRef, SecretStore, SecretString,
    SecretValue, StoreStatus, UnlockCredentials,
};
use crate::service::test_fixture::ServiceFixture;

struct CountingStore {
    inner: MockStore,
    get_calls: AtomicUsize,
}

impl CountingStore {
    fn new() -> Self {
        Self {
            inner: MockStore::new(),
            get_calls: AtomicUsize::new(0),
        }
    }

    fn unavailable(reason: &str) -> Self {
        Self {
            inner: MockStore::new_unavailable(reason),
            get_calls: AtomicUsize::new(0),
        }
    }

    fn get_calls(&self) -> usize {
        self.get_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl SecretStore for CountingStore {
    fn id(&self) -> &'static str {
        "counting-mock"
    }

    async fn status(&self) -> StoreStatus {
        self.inner.status().await
    }

    async fn unlock(&self, creds: UnlockCredentials) -> Result<(), SecretError> {
        self.inner.unlock(creds).await
    }

    async fn lock(&self) -> Result<(), SecretError> {
        self.inner.lock().await
    }

    async fn logout(&self) -> Result<(), SecretError> {
        self.inner.logout().await
    }

    async fn save(&self, req: SaveRequest) -> Result<SecretRef, SecretError> {
        self.inner.save(req).await
    }

    async fn get(&self, name_or_id: &str) -> Result<SecretValue, SecretError> {
        self.get_calls.fetch_add(1, Ordering::SeqCst);
        self.inner.get(name_or_id).await
    }

    async fn list(&self, filter: ListFilter) -> Result<Vec<SecretRef>, SecretError> {
        self.inner.list(filter).await
    }

    async fn search(&self, query: &str) -> Result<Vec<SecretRef>, SecretError> {
        self.inner.search(query).await
    }

    async fn delete(&self, name_or_id: &str) -> Result<(), SecretError> {
        self.inner.delete(name_or_id).await
    }
}

async fn save_backend_token(store: &dyn SecretStore, value: &str) {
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
        .expect("save fixture backend token");
}

fn write_legacy_file(data_root: &std::path::Path, contents: &str) {
    let path = legacy_telegram_token_path(data_root);
    std::fs::create_dir_all(path.parent().expect("legacy parent")).expect("create secrets dir");
    std::fs::write(path, contents).expect("write legacy telegram.token");
}

#[tokio::test]
async fn resolver_reads_host_slot_without_touching_backend_or_legacy_file() {
    let tmp = tempfile::tempdir().expect("tempdir");
    save_telegram_host_token_at(tmp.path(), "  111111111:host-slot-token  \n", true)
        .expect("save host token");
    write_legacy_file(tmp.path(), "222222222:legacy-file-token");

    let backend = CountingStore::new();
    save_backend_token(&backend, "333333333:backend-token").await;

    let resolved = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect("host slot must resolve");
    assert_eq!(resolved.token, "111111111:host-slot-token");
    assert_eq!(resolved.source, TelegramTokenSource::HostSlot);
    assert_eq!(backend.get_calls(), 0, "host slot must never touch backend");

    // Also works offline when the configured backend is locked or unavailable.
    backend.lock().await.expect("lock backend");
    let resolved_locked = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect("host slot must resolve with locked backend");
    assert_eq!(resolved_locked.token, "111111111:host-slot-token");
    assert_eq!(backend.get_calls(), 0);

    let offline = CountingStore::unavailable("bitwarden offline");
    let resolved_offline = resolve_or_migrate_telegram_token_at(tmp.path(), &offline)
        .await
        .expect("host slot must resolve with unavailable backend");
    assert_eq!(resolved_offline.token, "111111111:host-slot-token");
    assert_eq!(offline.get_calls(), 0);
}

#[tokio::test]
async fn migration_imports_legacy_file_verifies_readback_and_deletes_it() {
    let tmp = tempfile::tempdir().expect("tempdir");
    write_legacy_file(tmp.path(), "  222222222:legacy-file-token \n");
    let legacy_path = legacy_telegram_token_path(tmp.path());
    assert!(legacy_path.exists());

    let backend = CountingStore::new();
    save_backend_token(&backend, "333333333:backend-token").await;

    let migrated = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect("legacy file should migrate into host slot");
    assert_eq!(migrated.token, "222222222:legacy-file-token");
    assert_eq!(migrated.source, TelegramTokenSource::MigratedLegacyFile);
    assert_eq!(
        backend.get_calls(),
        0,
        "legacy file migration takes precedence over backend"
    );
    assert!(
        !legacy_path.exists(),
        "legacy telegram.token must be deleted after verified readback"
    );
    assert_eq!(
        read_telegram_host_token_at(tmp.path()).expect("read host slot"),
        Some("222222222:legacy-file-token".to_string())
    );

    // Subsequent resolution reads the host slot directly.
    let second = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect("second resolve uses host slot");
    assert_eq!(second.token, "222222222:legacy-file-token");
    assert_eq!(second.source, TelegramTokenSource::HostSlot);
    assert_eq!(backend.get_calls(), 0);
}

#[tokio::test]
async fn migration_keeps_legacy_file_and_uses_token_when_host_slot_write_fails() {
    // Case A: real filesystem failure (.secrets is a directory, cross-platform).
    let dir_failure = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir(dir_failure.path().join(".secrets")).expect("block .secrets path");
    write_legacy_file(dir_failure.path(), "333333333:keep-legacy-safe\n");
    let legacy_path = legacy_telegram_token_path(dir_failure.path());
    let backend = CountingStore::new();

    let resolved = resolve_or_migrate_telegram_token_at(dir_failure.path(), &backend)
        .await
        .expect("failed slot write must still start with legacy token");
    assert_eq!(resolved.token, "333333333:keep-legacy-safe");
    assert_eq!(resolved.source, TelegramTokenSource::LegacyFileFallback);
    assert!(
        legacy_path.exists(),
        "legacy file must be preserved when host slot write fails"
    );
    assert_eq!(
        std::fs::read_to_string(&legacy_path).expect("read preserved legacy file"),
        "333333333:keep-legacy-safe\n"
    );
    assert_eq!(backend.get_calls(), 0);

    // Case B: injected write/readback failure with an otherwise healthy data_root.
    let write_failure = tempfile::tempdir().expect("tempdir");
    write_legacy_file(write_failure.path(), "333333333:keep-on-injected-fail");
    let legacy_path_b = legacy_telegram_token_path(write_failure.path());

    let resolved_b =
        token::resolve_or_migrate_telegram_token_with(write_failure.path(), &backend, |_, _| {
            Err(TelegramTokenError::Store("simulated disk full".into()))
        })
        .await
        .expect("injected slot write failure must fall back to legacy file");
    assert_eq!(resolved_b.token, "333333333:keep-on-injected-fail");
    assert_eq!(resolved_b.source, TelegramTokenSource::LegacyFileFallback);
    assert!(
        legacy_path_b.exists(),
        "legacy file must remain on disk after write/readback error"
    );
    assert_eq!(backend.get_calls(), 0);
}

#[tokio::test]
async fn migration_copies_from_backend_once_then_reads_host_slot_only() {
    let tmp = tempfile::tempdir().expect("tempdir");
    // Blank legacy file should be ignored and fall through to backend migration.
    write_legacy_file(tmp.path(), "   \n\t  ");

    let backend = CountingStore::new();
    save_backend_token(&backend, "  444444444:backend-token  ").await;

    let first = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect("backend token should migrate into host slot");
    assert_eq!(first.token, "444444444:backend-token");
    assert_eq!(first.source, TelegramTokenSource::MigratedBackend);
    assert_eq!(backend.get_calls(), 1);
    assert_eq!(
        read_telegram_host_token_at(tmp.path()).expect("read migrated host slot"),
        Some("444444444:backend-token".to_string())
    );

    // Second call uses host slot only, even if the backend is now locked.
    backend.lock().await.expect("lock backend");
    let second = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect("second resolve must use host slot without backend");
    assert_eq!(second.token, "444444444:backend-token");
    assert_eq!(second.source, TelegramTokenSource::HostSlot);
    assert_eq!(
        backend.get_calls(),
        1,
        "migration must copy from backend only once"
    );

    // Explicit host deletion does not resurrect the old backend copy.
    delete_telegram_host_token_at(tmp.path()).expect("delete host token");
    let err = resolve_or_migrate_telegram_token_at(tmp.path(), &backend)
        .await
        .expect_err("deleted host token must stay missing");
    assert_eq!(err, TelegramTokenError::Missing);
    assert_eq!(backend.get_calls(), 1);
}

#[tokio::test]
async fn resolver_missing_everywhere_returns_clear_request_error_without_file_path() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let empty = CountingStore::new();
    let err = resolve_or_migrate_telegram_token_at(tmp.path(), &empty)
        .await
        .expect_err("missing everywhere must fail");
    assert_eq!(err, TelegramTokenError::Missing);
    assert_eq!(err.to_string(), TELEGRAM_MISSING_TOKEN_ERROR);
    assert!(!err.to_string().contains("telegram.token"));
    assert!(!err.to_string().contains("secrets_dir"));

    // Locked or unavailable backend with no host token still reports clear Missing error,
    // because Telegram does not depend on unlocking Bitwarden.
    let locked = CountingStore::new();
    locked.lock().await.expect("lock backend");
    let err = resolve_or_migrate_telegram_token_at(tmp.path(), &locked)
        .await
        .expect_err("empty host slot + locked backend must report Missing");
    assert_eq!(err, TelegramTokenError::Missing);
    assert_eq!(err.to_string(), TELEGRAM_MISSING_TOKEN_ERROR);

    let offline = CountingStore::unavailable("backend offline");
    let err = resolve_or_migrate_telegram_token_at(tmp.path(), &offline)
        .await
        .expect_err("empty host slot + offline backend must report Missing");
    assert_eq!(err, TelegramTokenError::Missing);
    assert_eq!(err.to_string(), TELEGRAM_MISSING_TOKEN_ERROR);

    // Corrupt host .secrets with no legacy/backend token surfaces a Store error.
    let corrupt = tempfile::tempdir().expect("tempdir");
    std::fs::write(corrupt.path().join(".secrets"), "{not-json").expect("write corrupt .secrets");
    let err = resolve_or_migrate_telegram_token_at(corrupt.path(), &empty)
        .await
        .expect_err("corrupt host .secrets must fail");
    assert!(matches!(err, TelegramTokenError::Store(_)));
    assert!(err.to_string().contains("Cannot read Telegram bot token"));
    assert!(!err.to_string().contains("telegram.token"));
}

#[tokio::test]
async fn restart_fails_with_clear_error_when_no_token_exists() {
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
async fn start_reads_host_slot_offline_with_locked_backend_and_polls_updates() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    save_telegram_host_token_at(svc.data_dir(), "987654321:fixture-bot-token", true)
        .expect("save host token");
    let locked_backend = Arc::new(MockStore::new());
    locked_backend.lock().await.expect("lock backend");
    *svc.secrets.write().await = locked_backend;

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
            .expect("bridge start must succeed using host-local slot with locked backend");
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
            "poller did not complete a getUpdates call using the host-local token"
        );
        tokio::task::yield_now().await;
    }

    stop_telegram_bridge(&svc)
        .await
        .expect("bridge stop should succeed");
    assert!(!supervisor.is_active());
    poll.assert_async().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_owner_migrates_then_sends_and_receives() {
    let mut mux = MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let general_id = mux
        .resolve_tab_id(crate::service::general_agent::GENERAL_ALIAS)
        .expect("general tab");
    let fixture = ServiceFixture::new(mux);
    let recorded = fixture.bind_recorded_agent_recipient(&general_id, "sess-ga", "nonce-ga");
    let svc = Arc::new(fixture.service.clone());
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .integrations
        .telegram_allowed_users = vec!["4242".to_string()];

    // Existing owner setup: token ONLY in legacy <secrets_dir>/telegram.token, backend locked.
    let token = "987654321:legacy-owner-token";
    write_legacy_file(svc.data_dir(), token);
    let locked_backend = Arc::new(MockStore::new());
    locked_backend.lock().await.expect("lock backend");
    *svc.secrets.write().await = locked_backend;

    let mut server = mockito::Server::new_async().await;
    let first_poll = server
        .mock("POST", format!("/bot{token}/getUpdates").as_str())
        .match_body(mockito::Matcher::PartialJson(
            serde_json::json!({ "offset": 0 }),
        ))
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "ok": true,
                "result": [{
                    "update_id": 1,
                    "message": {
                        "message_id": 10,
                        "from": { "id": 4242, "first_name": "Owner" },
                        "chat": { "id": 4242 },
                        "text": "ping from legacy owner"
                    }
                }]
            })
            .to_string(),
        )
        .expect(1)
        .create_async()
        .await;
    let _subsequent_polls = server
        .mock("POST", format!("/bot{token}/getUpdates").as_str())
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":[]}"#)
        .expect_at_least(0)
        .create_async()
        .await;
    let _typing = server
        .mock("POST", format!("/bot{token}/sendChatAction").as_str())
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":true}"#)
        .expect_at_least(0)
        .create_async()
        .await;
    let outbound = server
        .mock("POST", format!("/bot{token}/sendMessage").as_str())
        .match_body(mockito::Matcher::PartialJson(serde_json::json!({
            "chat_id": 4242,
            "text": "pong to owner"
        })))
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":{"message_id":101}}"#)
        .expect(1)
        .create_async()
        .await;

    {
        let _op = svc
            .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
            .op_guard()
            .await;
        start_telegram_bridge_with_base(&svc, Some(server.url()))
            .await
            .expect("legacy token must migrate and start bridge");
    }

    assert!(
        !legacy_telegram_token_path(svc.data_dir()).exists(),
        "legacy telegram.token must be removed after verified migration"
    );
    assert_eq!(
        read_telegram_host_token_at(svc.data_dir()).expect("read migrated host slot"),
        Some(token.to_string())
    );

    // Inbound message from Telegram reaches the General Agent tab.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !recorded
        .texts
        .lock()
        .iter()
        .any(|text| text.contains("ping from legacy owner"))
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "migrated bridge did not deliver inbound message to General Agent"
        );
        tokio::task::yield_now().await;
    }

    // Outbound reply sends through the same migrated host-slot token.
    let tx = svc
        .bridge_outbound
        .lock()
        .clone()
        .expect("bridge outbound sender");
    tx.send(crate::bridge::manager::OutboundMessage {
        user_id: Some(4242),
        content: crate::bridge::traits::OutboundContent::Text {
            text: "pong to owner".to_string(),
        },
        append: false,
        buttons: None,
        edit: None,
        receipt: None,
        completion: None,
        route: crate::bridge::manager::OutboundRoute::Chat,
    })
    .expect("queue outbound reply");

    let send_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !outbound.matched_async().await {
        assert!(
            tokio::time::Instant::now() < send_deadline,
            "migrated bridge did not send outbound message"
        );
        tokio::task::yield_now().await;
    }

    stop_telegram_bridge(&svc)
        .await
        .expect("bridge stop should succeed");
    first_poll.assert_async().await;
    outbound.assert_async().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bound_team_thread_routes_inbound_and_outbound_after_restart_with_host_slot_only() {
    let (mut mux, team_tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&team_tab_id).expect("team tab");
        tab.title = "Elgar".to_string();
        tab.role_profile = Some("orchestrator".to_string());
    }
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let fixture = ServiceFixture::new(mux);
    let recorded_team =
        fixture.bind_recorded_agent_recipient(&team_tab_id, "sess-team", "nonce-team");
    let svc = Arc::new(fixture.service.clone());
    svc.ext::<crate::config::ConfigState>()
        .lock()
        .integrations
        .telegram_allowed_users = vec!["4242".to_string()];

    // Host-local slot only, configured backend locked.
    let token = "987654321:host-team-token";
    save_telegram_host_token_at(svc.data_dir(), token, true).expect("save host token");
    let locked_backend = Arc::new(MockStore::new());
    locked_backend.lock().await.expect("lock backend");
    *svc.secrets.write().await = locked_backend;

    // Start 1: bind the Team orchestrator tab to Telegram topic thread 777.
    let mut server_one = mockito::Server::new_async().await;
    let _polls_one = server_one
        .mock("POST", format!("/bot{token}/getUpdates").as_str())
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":[]}"#)
        .expect_at_least(0)
        .create_async()
        .await;
    let create_topic = server_one
        .mock("POST", format!("/bot{token}/createForumTopic").as_str())
        .match_body(mockito::Matcher::PartialJson(serde_json::json!({
            "chat_id": 4242,
            "name": "Elgar"
        })))
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":{"message_thread_id":777}}"#)
        .expect(1)
        .create_async()
        .await;
    let intro_msg = server_one
        .mock("POST", format!("/bot{token}/sendMessage").as_str())
        .match_body(mockito::Matcher::PartialJson(serde_json::json!({
            "chat_id": 4242,
            "message_thread_id": 777
        })))
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":{"message_id":201}}"#)
        .expect(1)
        .create_async()
        .await;

    {
        let _op = svc
            .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
            .op_guard()
            .await;
        start_telegram_bridge_with_base(&svc, Some(server_one.url()))
            .await
            .expect("initial bridge start with host slot");
    }

    let opened = svc
        .open_bridge_thread(None, &team_tab_id, Some(4242))
        .await
        .expect("bind team tab to Telegram topic");
    assert_eq!(opened.thread_id, 777);
    create_topic.assert_async().await;
    intro_msg.assert_async().await;

    // Restart the bridge (hot-restart) with ONLY the host-local slot and locked backend.
    let mut server_two = mockito::Server::new_async().await;
    let inbound_topic_poll = server_two
        .mock("POST", format!("/bot{token}/getUpdates").as_str())
        .match_body(mockito::Matcher::PartialJson(
            serde_json::json!({ "offset": 0 }),
        ))
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "ok": true,
                "result": [{
                    "update_id": 5,
                    "message": {
                        "message_id": 55,
                        "from": { "id": 4242, "first_name": "Owner" },
                        "chat": { "id": 4242 },
                        "is_topic_message": true,
                        "message_thread_id": 777,
                        "text": "hello team after restart"
                    }
                }]
            })
            .to_string(),
        )
        .expect(1)
        .create_async()
        .await;
    let _polls_two = server_two
        .mock("POST", format!("/bot{token}/getUpdates").as_str())
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":[]}"#)
        .expect_at_least(0)
        .create_async()
        .await;
    let _typing_two = server_two
        .mock("POST", format!("/bot{token}/sendChatAction").as_str())
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":true}"#)
        .expect_at_least(0)
        .create_async()
        .await;
    let outbound_team = server_two
        .mock("POST", format!("/bot{token}/sendMessage").as_str())
        .match_body(mockito::Matcher::PartialJson(serde_json::json!({
            "chat_id": 4242,
            "message_thread_id": 777
        })))
        .with_header("content-type", "application/json")
        .with_body(r#"{"ok":true,"result":{"message_id":202}}"#)
        .expect(1)
        .create_async()
        .await;

    {
        let _op = svc
            .ext::<Arc<crate::bridge::supervisor::BridgeSupervisor>>()
            .op_guard()
            .await;
        start_telegram_bridge_with_base(&svc, Some(server_two.url()))
            .await
            .expect("bridge restart with host slot only must succeed");
    }

    // Inbound message in topic 777 routes to the bound Team tab after restart.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !recorded_team
        .texts
        .lock()
        .iter()
        .any(|text| text.contains("hello team after restart"))
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "bound Team tab did not receive inbound topic message after restart"
        );
        tokio::task::yield_now().await;
    }

    // Outbound message from the Team tab routes into topic 777 after restart.
    let tx = svc
        .bridge_outbound
        .lock()
        .clone()
        .expect("restarted bridge outbound sender");
    tx.send(crate::bridge::manager::OutboundMessage {
        user_id: Some(4242),
        content: crate::bridge::traits::OutboundContent::Text {
            text: "team update after restart".to_string(),
        },
        append: false,
        buttons: None,
        edit: None,
        receipt: None,
        completion: None,
        route: crate::bridge::manager::OutboundRoute::Tab {
            tab_id: team_tab_id,
        },
    })
    .expect("queue team outbound message");

    let send_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !outbound_team.matched_async().await {
        assert!(
            tokio::time::Instant::now() < send_deadline,
            "bound Team tab outbound message did not land in topic 777 after restart"
        );
        tokio::task::yield_now().await;
    }

    stop_telegram_bridge(&svc)
        .await
        .expect("bridge stop should succeed");
    inbound_topic_poll.assert_async().await;
    outbound_team.assert_async().await;
}

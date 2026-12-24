use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use codeterm_plugin::js_runtime::VmError;

use crate::multiplexer::state::MultiplexerState;
use crate::secrets::js_backend::{JsSecretBackend, PluginCalls};
use crate::secrets::SecretStore;
use crate::service::agent_runtime::login::SecretString;
use crate::service::test_fixture::ServiceFixture;

use super::{
    deliver_to_consumer, save_vault_secret, SecureInputConsumer, SecureInputDeliveryPayload,
    SecureInputError, SecureInputKind, SecureInputRegistry, SecureInputStatus, VaultSaveInput,
    MAX_PROTECTED_SLOTS,
};

#[derive(Default)]
struct FakeBitwardenState {
    items: HashMap<String, FakeBwItem>,
    saved_requests: Vec<serde_json::Value>,
    synced_count: usize,
    require_sync_before_read: bool,
    force_empty_readback: bool,
    force_missing_readback: bool,
}

#[derive(Clone)]
struct FakeBwItem {
    item_id: String,
    name: String,
    value: String,
    folder: Option<String>,
    organization: Option<String>,
    collection: Option<String>,
}

struct FakeBitwardenPlugin {
    state: Arc<Mutex<FakeBitwardenState>>,
}

impl FakeBitwardenPlugin {
    fn new(state: Arc<Mutex<FakeBitwardenState>>) -> Self {
        Self { state }
    }
}

impl PluginCalls for FakeBitwardenPlugin {
    fn has_method(&self, method: &str) -> bool {
        matches!(
            method,
            "secretSave" | "secretGetItem" | "secretList" | "secretSync" | "secretStatus"
        )
    }

    fn call(&self, method: &str, args: &[serde_json::Value]) -> Result<serde_json::Value, VmError> {
        let mut g = self.state.lock().unwrap();
        match method {
            "secretSave" => {
                let req = args.first().cloned().unwrap_or(serde_json::Value::Null);
                g.saved_requests.push(req.clone());
                let name = req["name"].as_str().unwrap_or_default().to_owned();
                let value = req["value"].as_str().unwrap_or_default().to_owned();
                let overwrite = req["overwrite"].as_bool().unwrap_or(false);
                let key = name.to_ascii_lowercase();
                if g.items.contains_key(&key) && !overwrite {
                    return Ok(serde_json::json!({ "error": { "kind": "already_exists" } }));
                }
                let item_id = format!("bw-item-{}", g.items.len() + 1);
                let item = FakeBwItem {
                    item_id: item_id.clone(),
                    name: name.clone(),
                    value,
                    folder: req["folder"].as_str().map(str::to_owned),
                    organization: req["organization"].as_str().map(str::to_owned),
                    collection: req["collection"].as_str().map(str::to_owned),
                };
                g.items.insert(key, item.clone());
                Ok(serde_json::json!({
                    "ok": {
                        "item_id": item.item_id,
                        "name": item.name,
                        "folder": item.folder,
                        "organization": item.organization,
                        "collection": item.collection,
                        "last_modified": 1_700_000_000_000i64,
                    }
                }))
            }
            "secretSync" => {
                g.synced_count += 1;
                g.require_sync_before_read = false;
                Ok(serde_json::json!({ "ok": true }))
            }
            "secretGetItem" => {
                if g.force_missing_readback || g.require_sync_before_read {
                    return Ok(serde_json::json!({ "error": { "kind": "not_found" } }));
                }
                let query = args.first().and_then(|v| v.as_str()).unwrap_or_default();
                let found = g
                    .items
                    .values()
                    .find(|it| it.item_id == query || it.name.eq_ignore_ascii_case(query))
                    .cloned();
                let Some(item) = found else {
                    return Ok(serde_json::json!({ "error": { "kind": "not_found" } }));
                };
                let value = if g.force_empty_readback {
                    String::new()
                } else {
                    item.value
                };
                Ok(serde_json::json!({
                    "ok": {
                        "item_id": item.item_id,
                        "name": item.name,
                        "value": value,
                        "notes": null,
                    }
                }))
            }
            "secretList" => {
                let list: Vec<serde_json::Value> = g
                    .items
                    .values()
                    .map(|it| {
                        serde_json::json!({
                            "item_id": it.item_id,
                            "name": it.name,
                            "folder": it.folder,
                            "organization": it.organization,
                            "collection": it.collection,
                            "last_modified": 1_700_000_000_000i64,
                        })
                    })
                    .collect();
                Ok(serde_json::json!({ "ok": list }))
            }
            "secretStatus" => Ok(serde_json::json!({
                "status": "unlocked",
                "user": "qa@example.test",
                "transient": false,
                "endpoint": "https://vault.example.test",
            })),
            other => Err(VmError::MissingFunction(other.to_owned())),
        }
    }
}

#[tokio::test]
async fn bitwarden_fake_bw_delivery_uses_configured_defaults_and_verifies_readback() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    {
        let mut cfg = fixture.service.ext::<crate::config::ConfigState>().lock();
        cfg.integrations.secrets.default_organization = "org-bw-1".into();
        cfg.integrations.secrets.default_collection = "coll-bw-1".into();
    }
    let bw_state = Arc::new(Mutex::new(FakeBitwardenState {
        require_sync_before_read: true,
        ..Default::default()
    }));
    let backend: Arc<dyn SecretStore> = Arc::new(JsSecretBackend::new(
        Arc::new(FakeBitwardenPlugin::new(bw_state.clone())),
        "bitwarden",
        true,
    ));
    *fixture.service.secrets.write().await = backend;
    let secure_input = fixture.service.secure_input();
    secure_input
        .try_mark_protected_vault_slot("synthetic-api-key")
        .unwrap();

    let delivered = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_bw_defaults".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: "synthetic-api-key".into(),
                overwrite: false,
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from("FAKE-BW-VALUE-42"),
            allow_agent_access: true,
        },
        1_000,
    )
    .await;
    assert_eq!(delivered.status, SecureInputStatus::Delivered);
    assert_eq!(delivered.agent_usable, Some(true));
    assert!(secure_input.is_protected_vault_slot("synthetic-api-key"));
    assert!(!secure_input.is_protected_vault_slot_in("bitwarden", "synthetic-api-key"));

    // Verify configured default organization + collection reached Bitwarden and sync+readback ran.
    let g = bw_state.lock().unwrap();
    assert_eq!(g.synced_count, 1);
    assert_eq!(g.saved_requests.len(), 1);
    assert_eq!(g.saved_requests[0]["organization"], "org-bw-1");
    assert_eq!(g.saved_requests[0]["collection"], "coll-bw-1");
    drop(g);

    // The shared save path used by `mem secret save` applies the exact same defaults.
    let saved = save_vault_secret(
        &fixture.service,
        &*crate::secrets::snapshot_store(&fixture.service.secrets).await,
        VaultSaveInput {
            name: "cli-saved-key".into(),
            value: crate::secrets::SecretString::from("FAKE-CLI-VALUE-99"),
            notes: None,
            folder: None,
            organization: None,
            collection: None,
            overwrite: false,
        },
    )
    .await
    .expect("shared save should succeed");
    assert_eq!(saved.organization.as_deref(), Some("org-bw-1"));
    assert_eq!(saved.collection.as_deref(), Some("coll-bw-1"));
}

#[tokio::test]
async fn bitwarden_fake_bw_never_reports_delivered_when_readback_is_empty_or_missing() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);

    // Case 1: Backend reports Ok on save, but readback returns an empty value => Refused.
    let empty_state = Arc::new(Mutex::new(FakeBitwardenState {
        force_empty_readback: true,
        ..Default::default()
    }));
    *fixture.service.secrets.write().await = Arc::new(JsSecretBackend::new(
        Arc::new(FakeBitwardenPlugin::new(empty_state)),
        "bitwarden",
        true,
    ));
    let empty = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_bw_empty_readback".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: "empty-readback-key".into(),
                overwrite: false,
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from("FAKE-BW-NONEMPTY-1"),
            allow_agent_access: true,
        },
        1_000,
    )
    .await;
    assert_eq!(empty.status, SecureInputStatus::Refused);
    assert!(empty
        .reason
        .as_deref()
        .unwrap_or_default()
        .contains("empty value"));

    // Case 2: Backend reports Ok on save, but readback cannot find the item even after sync => Uncertain.
    let missing_state = Arc::new(Mutex::new(FakeBitwardenState {
        force_missing_readback: true,
        ..Default::default()
    }));
    *fixture.service.secrets.write().await = Arc::new(JsSecretBackend::new(
        Arc::new(FakeBitwardenPlugin::new(missing_state)),
        "bitwarden",
        true,
    ));
    let missing = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_bw_missing_readback".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: "missing-readback-key".into(),
                overwrite: false,
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from("FAKE-BW-NONEMPTY-2"),
            allow_agent_access: true,
        },
        1_000,
    )
    .await;
    assert_eq!(missing.status, SecureInputStatus::Uncertain);
    assert!(missing
        .reason
        .as_deref()
        .unwrap_or_default()
        .contains("readback"));
}

#[tokio::test]
async fn corrupt_protected_slots_file_fails_closed_and_refuses_saves_and_unlocks() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let slots_path = fixture
        .service
        .agent_pad_data_dir
        .join("secrets")
        .join("protected-vault-slots.json");
    std::fs::create_dir_all(slots_path.parent().unwrap()).unwrap();
    std::fs::write(&slots_path, "{corrupt json").unwrap();

    let bw_state = Arc::new(Mutex::new(FakeBitwardenState::default()));
    *fixture.service.secrets.write().await = Arc::new(JsSecretBackend::new(
        Arc::new(FakeBitwardenPlugin::new(bw_state.clone())),
        "bitwarden",
        true,
    ));

    let registry = fixture.service.secure_input();
    assert!(registry.protected_slots_load_error().is_some());
    assert!(registry.is_protected_vault_slot("ordinary-key"));
    assert!(matches!(
        registry.set_vault_slot_agent_access("ordinary-key", true),
        Err(SecureInputError::Internal(_))
    ));

    let refused = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_corrupt_slots".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: "ordinary-key".into(),
                overwrite: false,
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from("FAKE-NEVER-SAVED-1"),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(refused.status, SecureInputStatus::Refused);
    assert!(
        bw_state.lock().unwrap().saved_requests.is_empty(),
        "vault must not be written when protection persistence fails"
    );
}

#[tokio::test]
async fn unwritable_protected_slots_and_capacity_limit_fail_closed_before_vault_write() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let slots_path = fixture
        .service
        .agent_pad_data_dir
        .join("secrets")
        .join("protected-vault-slots.json");

    // Load cleanly while missing (NotFound => empty).
    let registry = fixture.service.secure_input();
    assert!(registry.protected_slots_load_error().is_none());

    // Turn the target file path into a directory so atomic rename fails deterministically on every OS.
    std::fs::create_dir_all(&slots_path).unwrap();

    let bw_state = Arc::new(Mutex::new(FakeBitwardenState::default()));
    *fixture.service.secrets.write().await = Arc::new(JsSecretBackend::new(
        Arc::new(FakeBitwardenPlugin::new(bw_state.clone())),
        "bitwarden",
        true,
    ));

    let refused = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_unwritable_slots".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: "unwritable-slot".into(),
                overwrite: false,
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from("FAKE-NEVER-SAVED-2"),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(refused.status, SecureInputStatus::Refused);
    assert!(
        bw_state.lock().unwrap().saved_requests.is_empty(),
        "vault must not be written when atomic persist fails"
    );
    assert!(!registry.is_protected_vault_slot("unwritable-slot"));
    assert!(matches!(
        registry.set_vault_slot_agent_access("unwritable-slot", false),
        Err(SecureInputError::Internal(_))
    ));

    // Capacity limit fails closed instead of silently reporting protected.
    let mem_registry = SecureInputRegistry::new_at(None);
    for i in 0..MAX_PROTECTED_SLOTS {
        mem_registry
            .try_mark_protected_vault_slot(&format!("slot-{i}"))
            .expect("within limit");
    }
    assert!(matches!(
        mem_registry.set_vault_slot_agent_access("slot-overflow", false),
        Err(SecureInputError::Internal(_))
    ));
    assert!(!mem_registry.is_protected_vault_slot("slot-overflow"));
}

#[test]
fn describe_vault_destination_uses_cached_names_or_plain_default_or_none() {
    let registry = SecureInputRegistry::new_at(None);
    let mut cfg = crate::config::schema::SecretsConfig::default();
    cfg.backend = "bitwarden".into();
    assert_eq!(registry.describe_vault_destination(&cfg), None);

    cfg.default_organization = "org-1".into();
    cfg.default_collection = "coll-1".into();
    assert_eq!(
        registry.describe_vault_destination(&cfg).as_deref(),
        Some("your default Bitwarden collection")
    );

    registry.cache_vault_scope_names(
        Some(&[("org-1".into(), "Acme".into())]),
        Some(&[("coll-1".into(), "Shared".into())]),
    );
    assert_eq!(
        registry.describe_vault_destination(&cfg).as_deref(),
        Some("Bitwarden: Acme / Shared")
    );
}

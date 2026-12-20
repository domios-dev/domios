use super::*;

fn create_params(
    target_installation_id: &str,
    consumer: SecureInputConsumer,
    requester_tab_id: Option<&str>,
) -> SecureInputCreateParams {
    SecureInputCreateParams {
        target_installation_id: target_installation_id.to_owned(),
        target_machine_name: "rollacodebot".to_owned(),
        is_remote: true,
        consumer,
        kind: SecureInputKind::Token,
        reason: "Store repository token on cloud worker".to_owned(),
        requester_tab_id: requester_tab_id.map(str::to_owned),
        requester_peer_id: None,
        ttl_secs: Some(120),
        plugin_input: None,
        browser_action: None,
        target_profile: None,
        awaiting_owner_start: false,
        owner_start_methods: None,
        vault_destination: None,
        vault_access_managed_by_backend: false,
    }
}

#[test]
fn parses_closed_consumers_and_refuses_unknown_reserved_or_malformed_ids() {
    assert!(matches!(
        SecureInputConsumer::parse_target("vault:github-deploy", ConsumerParseOptions::default()),
        Ok(SecureInputConsumer::VaultSlot { name, overwrite: false }) if name == "github-deploy"
    ));
    assert!(matches!(
        SecureInputConsumer::parse_target("provider-login:tab-42", ConsumerParseOptions::default()),
        Ok(SecureInputConsumer::ProviderLogin { tab_id, .. }) if tab_id == "tab-42"
    ));
    assert!(matches!(
        SecureInputConsumer::parse_target("provider-key:anthropic", ConsumerParseOptions::default()),
        Ok(SecureInputConsumer::ProviderKey { provider_id, .. }) if provider_id == "anthropic"
    ));
    assert!(matches!(
        SecureInputConsumer::parse_target(
            "plugin-input:telegram-client:login_password",
            ConsumerParseOptions::default()
        ),
        Ok(SecureInputConsumer::PluginInput { plugin_id, slot })
            if plugin_id == "telegram-client" && slot == "login_password"
    ));

    for bad in [
        "",
        "shell:tab-1",
        "file:/etc/passwd",
        "vault:",
        "vault:.",
        "vault:..",
        "vault:domios.instance:api_token",
        "vault:domios:instance:key",
        "vault:domios.bridge:telegram_bot_token",
        "vault:domios:bridge:telegram_bot_token",
        "vault:codeterm.plugin.bitwarden",
        "vault:domios:plugin:telegram-client:api_hash",
        "provider-login:../other",
        "provider-login:..",
        "provider-key:.",
        "provider-key:..",
        "provider-key:bad/provider",
        "plugin-input:",
        "plugin-input:telegram-client",
        "plugin-input:telegram-client:",
        "plugin-input::login_password",
        "plugin-input:../evil:login_password",
        "plugin-input:telegram-client:..",
        "plugin-input:telegram-client:extra:colon",
    ] {
        assert!(
            SecureInputConsumer::parse_target(bad, ConsumerParseOptions::default()).is_err(),
            "expected invalid consumer '{bad}' to be refused"
        );
    }

    // Optional ids with control characters or oversized values must be refused (P2-8).
    assert!(SecureInputConsumer::parse_target(
        "provider-login:tab-1",
        ConsumerParseOptions {
            method_id: Some("bad\nmethod".into()),
            ..ConsumerParseOptions::default()
        }
    )
    .is_err());
    assert!(SecureInputConsumer::parse_target(
        "provider-login:tab-1",
        ConsumerParseOptions {
            provider_id: Some("..".into()),
            ..ConsumerParseOptions::default()
        }
    )
    .is_err());

    // Remote provider-login requires provider_id, login_id, nonce, and epoch (P2-8).
    let incomplete_remote = SecureInputConsumer::ProviderLogin {
        tab_id: "tab-1".into(),
        provider_id: None,
        account: None,
        login_id: Some("login-1".into()),
        session_id: None,
        nonce: Some("nonce-1".into()),
        epoch: Some(1),
        method_id: None,
    };
    assert!(incomplete_remote.validate_remote_requirements().is_err());
}

#[test]
fn single_use_claim_exposes_submitting_and_blocks_replay() {
    let registry = SecureInputRegistry::new();
    let req = registry
        .create(
            create_params(
                "inst-cloud-1",
                SecureInputConsumer::VaultSlot {
                    name: "ci-token".into(),
                    overwrite: false,
                },
                Some("tab-agent"),
            ),
            1_000,
        )
        .expect("request created");

    // Wrong installation is refused without consuming the request.
    assert!(matches!(
        registry.claim_submission(&req.request_id, Some("inst-other"), 1_500),
        Err(SecureInputError::Conflict(_))
    ));

    // First valid claim succeeds and transitions status to Submitting (P1-5).
    let claimed = registry
        .claim_submission(&req.request_id, Some("inst-cloud-1"), 1_500)
        .expect("first claim succeeds");
    assert_eq!(claimed.request_id, req.request_id);
    assert_eq!(claimed.status, SecureInputStatus::Submitting);
    assert_eq!(
        registry.get(&req.request_id, 1_500).unwrap().status,
        SecureInputStatus::Submitting
    );
    assert!(matches!(
        registry.claim_submission(&req.request_id, Some("inst-cloud-1"), 1_501),
        Err(SecureInputError::Conflict(_))
    ));

    // Settling to Uncertain permanently prevents replay.
    let settled = registry
        .settle_submission(
            &req.request_id,
            SecureInputStatus::Uncertain,
            Some("transport closed after write".into()),
        )
        .expect("settled");
    assert_eq!(settled.status, SecureInputStatus::Uncertain);
    assert!(matches!(
        registry.claim_submission(&req.request_id, Some("inst-cloud-1"), 1_600),
        Err(SecureInputError::Conflict(_))
    ));

    // Expired request transitions to Expired and refuses claim.
    let expiring = registry
        .create(
            create_params(
                "inst-cloud-1",
                SecureInputConsumer::VaultSlot {
                    name: "short-lived".into(),
                    overwrite: false,
                },
                Some("tab-agent"),
            ),
            1_000,
        )
        .expect("expiring request");
    assert!(matches!(
        registry.claim_submission(&expiring.request_id, Some("inst-cloud-1"), 200_000),
        Err(SecureInputError::Conflict(_))
    ));
    assert_eq!(
        registry.get(&expiring.request_id, 200_000).unwrap().status,
        SecureInputStatus::Expired
    );
}

#[test]
fn settled_churn_never_evicts_pending_or_in_flight_and_per_tab_quota_holds() {
    let registry = SecureInputRegistry::new();
    let owner_pending = registry
        .create(
            create_params(
                "inst-local",
                SecureInputConsumer::VaultSlot {
                    name: "owner-pending".into(),
                    overwrite: false,
                },
                None,
            ),
            1_000,
        )
        .expect("owner pending created");
    let owner_inflight = registry
        .create(
            create_params(
                "inst-local",
                SecureInputConsumer::VaultSlot {
                    name: "owner-inflight".into(),
                    overwrite: false,
                },
                None,
            ),
            1_000,
        )
        .expect("owner inflight created");
    registry
        .claim_submission(&owner_inflight.request_id, Some("inst-local"), 1_100)
        .expect("claimed");

    // Spam create+cancel beyond MAX_RETAINED_REQUESTS from an agent tab (P1-4).
    for i in 0..(MAX_RETAINED_REQUESTS + 20) {
        let req = registry
            .create(
                create_params(
                    "inst-local",
                    SecureInputConsumer::VaultSlot {
                        name: format!("spam-{i}"),
                        overwrite: false,
                    },
                    Some("tab-spammer"),
                ),
                1_200,
            )
            .expect("spam create");
        registry
            .cancel(&req.request_id, Some("tab-spammer"), false, None, 1_200)
            .expect("spam cancel");
    }

    // Both the owner's Pending and in-flight Submitting cards must survive intact!
    assert_eq!(
        registry
            .get(&owner_pending.request_id, 1_300)
            .unwrap()
            .status,
        SecureInputStatus::Pending
    );
    assert_eq!(
        registry
            .get(&owner_inflight.request_id, 1_300)
            .unwrap()
            .status,
        SecureInputStatus::Submitting
    );

    // Per-tab quota bounds active requests per tab while other tabs can still create.
    for i in 0..MAX_PENDING_PER_TAB {
        registry
            .create(
                create_params(
                    "inst-local",
                    SecureInputConsumer::VaultSlot {
                        name: format!("quota-{i}"),
                        overwrite: false,
                    },
                    Some("tab-quota"),
                ),
                1_400,
            )
            .expect("within per-tab quota");
    }
    assert!(matches!(
        registry.create(
            create_params(
                "inst-local",
                SecureInputConsumer::VaultSlot {
                    name: "quota-overflow".into(),
                    overwrite: false,
                },
                Some("tab-quota"),
            ),
            1_400,
        ),
        Err(SecureInputError::Conflict(_))
    ));
    assert!(registry
        .create(
            create_params(
                "inst-local",
                SecureInputConsumer::VaultSlot {
                    name: "other-tab-ok".into(),
                    overwrite: false,
                },
                Some("tab-other"),
            ),
            1_400,
        )
        .is_ok());
}

#[test]
fn cancel_is_restricted_to_owner_or_requesting_tab() {
    let registry = SecureInputRegistry::new();
    let req = registry
        .create(
            create_params(
                "inst-local",
                SecureInputConsumer::VaultSlot {
                    name: "deploy-key".into(),
                    overwrite: false,
                },
                Some("tab-owner-agent"),
            ),
            1_000,
        )
        .expect("created");

    assert!(matches!(
        registry.cancel(&req.request_id, Some("tab-foreign"), false, None, 1_100),
        Err(SecureInputError::Forbidden(_))
    ));
    let cancelled = registry
        .cancel(&req.request_id, Some("tab-owner-agent"), false, None, 1_100)
        .expect("requester can cancel");
    assert_eq!(cancelled.status, SecureInputStatus::Refused);
    assert_eq!(
        cancelled.refusal_code.as_deref(),
        Some("requester_cancelled")
    );
}

#[test]
fn only_a_failed_delivery_can_be_tried_again_and_only_once_in_a_new_request() {
    let registry = SecureInputRegistry::new();
    let request = || {
        registry
            .create(
                create_params(
                    "inst-local",
                    SecureInputConsumer::VaultSlot {
                        name: "deploy-key".into(),
                        overwrite: false,
                    },
                    Some("tab-agent"),
                ),
                1_000,
            )
            .expect("created")
            .request_id
    };
    let settle = |id: &str, status: SecureInputStatus, code: Option<&str>| {
        registry.settle_submission_with_code(
            id,
            status,
            Some("The vault needs a folder".into()),
            code.map(str::to_owned),
        );
    };

    let failed = request();
    assert!(registry.retry(&failed, 1_100).is_err(), "still pending");
    settle(&failed, SecureInputStatus::Refused, None);
    let next = registry
        .retry(&failed, 2_000)
        .expect("failed delivery retries");
    assert_ne!(next.request_id, failed);
    assert_eq!(next.status, SecureInputStatus::Pending);
    assert_eq!(next.requester_tab_id.as_deref(), Some("tab-agent"));
    assert_eq!(next.expires_at_ms, 122_000);
    assert!(next.reason_detail.is_none());
    assert_eq!(
        registry.get(&failed, 2_000).unwrap().retried_as.as_deref(),
        Some(next.request_id.as_str())
    );
    assert!(matches!(
        registry.retry(&failed, 2_100),
        Err(SecureInputError::Conflict(_))
    ));

    let refused = request();
    let view = registry
        .cancel(&refused, None, true, None, 1_100)
        .expect("owner refuses");
    assert_eq!(view.refusal_code.as_deref(), Some("owner_refused"));
    assert!(registry.retry(&refused, 1_200).is_err());

    let uncertain = request();
    settle(&uncertain, SecureInputStatus::Uncertain, None);
    assert!(registry.retry(&uncertain, 1_200).is_err());

    let existing = request();
    settle(
        &existing,
        SecureInputStatus::Refused,
        Some("already_exists"),
    );
    assert!(registry.retry(&existing, 1_200).is_err());
}

#[test]
fn failed_vault_save_passes_the_store_reason_on_without_the_value() {
    use crate::secrets::SecretError;

    let failed = |error| vault_delivery::save_failed("deploy-key", error, "s3cret-value");

    let named = failed(SecretError::BadRequest {
        message: "The vault needs a folder, got s3cret-value".into(),
    });
    assert_eq!(named.status, SecureInputStatus::Refused);
    let reason = named.reason.unwrap();
    assert!(reason.contains("The vault needs a folder"));
    assert!(!reason.contains("s3cret-value"));

    let existing = failed(SecretError::AlreadyExists);
    assert_eq!(existing.refusal_code.as_deref(), Some("already_exists"));

    let uncertain = failed(SecretError::WriteUncertain {
        message: "no readback".into(),
    });
    assert_eq!(uncertain.status, SecureInputStatus::Uncertain);
}

#[test]
fn protected_vault_slots_persist_in_host_owned_state_across_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir
        .path()
        .join("secrets")
        .join("protected-vault-slots.json");
    {
        let registry = SecureInputRegistry::new_at(Some(path.clone()));
        assert!(registry.claim_target_delivery("sir_once"));
        assert!(!registry.claim_target_delivery("sir_once"));
        assert!(registry.is_protected_vault_slot("domios:provider:anthropic:api_key"));
        assert!(registry.is_protected_vault_slot("domios:git:github"));
        assert!(!registry.is_protected_vault_slot("ordinary-slot"));
        registry.mark_protected_vault_slot("Ordinary-Slot");
        assert!(registry.is_protected_vault_slot("ordinary-slot"));
    }
    // Reload from disk into a fresh registry instance (P0-2).
    let reloaded = SecureInputRegistry::new_at(Some(path));
    assert!(reloaded.is_protected_vault_slot("ordinary-slot"));
    assert!(reloaded.is_protected_vault_slot("ORDINARY-SLOT"));
}

#[test]
fn debug_formatting_scrubbing_and_json_zeroize_never_expose_secret_bytes() {
    let raw_secret = "  SIR-TOP-SECRET-VALUE-99182  ";
    let trimmed = raw_secret.trim();
    let payload = SecureInputDeliveryPayload {
        request_id: "sir_debug_1".into(),
        target_installation_id: "inst-1".into(),
        consumer: SecureInputConsumer::VaultSlot {
            name: "api-token".into(),
            overwrite: true,
        },
        kind: SecureInputKind::Token,
        expires_at_ms: 9_999_999,
        value: SecretString::from(raw_secret),
        allow_agent_access: false,
    };
    let debug = format!("{payload:?}");
    assert!(!debug.contains(trimmed));
    assert!(debug.contains("<redacted>"));

    // Scrubbing removes both raw and trimmed variants (P2-10).
    let scrubbed_raw = scrub_secret(&format!("failed for [{raw_secret}]"), raw_secret);
    assert!(!scrubbed_raw.contains(trimmed));
    let scrubbed_trimmed = scrub_secret(&format!("failed for {trimmed}"), raw_secret);
    assert!(!scrubbed_trimmed.contains(trimmed));

    let mut json = serde_json::json!({
        "requestId": "sir_debug_1",
        "value": trimmed,
        "nested": { "token": trimmed },
    });
    zeroize_secure_input_json_value(&mut json);
    assert!(!json.to_string().contains(trimmed));
}

#[tokio::test]
async fn plugin_input_one_shot_delivers_once_blocks_replay_and_never_leaks_opaque_value() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;
    use codeterm_plugin::js_runtime::{call_json, spawn_blocking, JsPluginInputHandler, PluginVm};
    use codeterm_plugin::plugin_input::{
        PluginInputKind, PluginInputMode, PluginInputRegistryHandle, PluginInputSlotDecl,
        PluginInputTrust,
    };

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let vm = Arc::new(
        PluginVm::from_source(
            "telegram-client",
            r#"
            let calls = 0;
            let lastLen = 0;
            module.exports.default = {
                onPluginInput(ctx) {
                    calls += 1;
                    lastLen = ctx.value.length;
                    return { ok: true };
                },
                stats() {
                    return { calls, lastLen, argsType: typeof globalThis.__ct_args__ };
                }
            };
            "#
            .to_string(),
        )
        .expect("vm"),
    );
    let registry = fixture.service.ext::<PluginInputRegistryHandle>();
    registry.register(
        "telegram-client".into(),
        Arc::new(JsPluginInputHandler::new(
            vm.clone(),
            "telegram-client",
            "Telegram Client",
            PluginInputTrust::Official,
            false,
            vec![PluginInputSlotDecl {
                id: "login_password".into(),
                kind: PluginInputKind::Password,
                mode: PluginInputMode::OneShot,
                reason: "Telegram 2FA cloud password".into(),
                vault_name: None,
            }],
        )),
    );

    let opaque = "OPAQUE-TG-2FA-88412";
    let payload = SecureInputDeliveryPayload {
        request_id: "sir_plugin_once_1".into(),
        target_installation_id: "inst-local".into(),
        consumer: SecureInputConsumer::PluginInput {
            plugin_id: "telegram-client".into(),
            slot: "login_password".into(),
        },
        kind: SecureInputKind::Password,
        expires_at_ms: 9_999_999,
        value: SecretString::from(opaque),
        allow_agent_access: false,
    };
    assert!(!format!("{payload:?}").contains(opaque));

    let first = deliver_to_consumer(&fixture.service, "inst-local", false, payload, 1_000).await;
    assert_eq!(first.status, SecureInputStatus::Delivered);
    assert!(!serde_json::to_string(&first).unwrap().contains(opaque));

    let vm_stats = vm.clone();
    let stats: serde_json::Value = spawn_blocking(move || call_json(&vm_stats, "stats", &[]))
        .await
        .expect("join")
        .expect("stats");
    assert_eq!(stats["calls"], 1);
    assert_eq!(stats["lastLen"], opaque.len());
    assert_eq!(stats["argsType"], "undefined");

    // Target-level replay via deliver_to_consumer is refused without re-invoking the handler.
    let replay_payload = SecureInputDeliveryPayload {
        request_id: "sir_plugin_once_1".into(),
        target_installation_id: "inst-local".into(),
        consumer: SecureInputConsumer::PluginInput {
            plugin_id: "telegram-client".into(),
            slot: "login_password".into(),
        },
        kind: SecureInputKind::Password,
        expires_at_ms: 9_999_999,
        value: SecretString::from(opaque),
        allow_agent_access: false,
    };
    let replay =
        deliver_to_consumer(&fixture.service, "inst-local", false, replay_payload, 1_001).await;
    assert_eq!(replay.status, SecureInputStatus::Refused);

    // Direct one-shot handler replay gate also refuses with typed code.
    let direct_replay = plugin_input::deliver_plugin_input(
        &fixture.service,
        "sir_plugin_once_1",
        "telegram-client",
        "login_password",
        SecureInputKind::Password,
        SecretString::from(opaque),
    )
    .await;
    assert_eq!(direct_replay.status, SecureInputStatus::Refused);
    assert_eq!(
        direct_replay.refusal_code.as_deref(),
        Some("plugin_input_replay_refused")
    );
    let vm_stats_after = vm.clone();
    let stats_after: serde_json::Value =
        spawn_blocking(move || call_json(&vm_stats_after, "stats", &[]))
            .await
            .expect("join")
            .expect("stats");
    assert_eq!(stats_after["calls"], 1);
}

#[tokio::test]
async fn plugin_input_persistent_stores_protected_vault_slot_and_enforces_secrets_grant() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;
    use codeterm_plugin::js_runtime::{JsPluginInputHandler, PluginVm};
    use codeterm_plugin::plugin_input::{
        PluginInputKind, PluginInputMode, PluginInputRegistryHandle, PluginInputSlotDecl,
        PluginInputTrust,
    };
    use codeterm_plugin::PluginHostCtx;

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let vault_name = "domios:plugin:telegram-client:api_hash";
    assert!(is_reserved_vault_slot(vault_name));
    assert!(is_always_owner_only_vault_slot(vault_name));

    let vm = Arc::new(
        PluginVm::from_source("telegram-client", "module.exports.default = {};".into())
            .expect("vm"),
    );
    let registry = fixture.service.ext::<PluginInputRegistryHandle>();
    registry.register(
        "telegram-client".into(),
        Arc::new(JsPluginInputHandler::new(
            vm.clone(),
            "telegram-client",
            "Telegram Client",
            PluginInputTrust::Official,
            false,
            vec![PluginInputSlotDecl {
                id: "api_hash".into(),
                kind: PluginInputKind::Key,
                mode: PluginInputMode::Persistent,
                reason: "Telegram API hash".into(),
                vault_name: Some(vault_name.into()),
            }],
        )),
    );

    // Without secrets grant, persistent delivery is refused.
    let no_grant = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_persist_nogrant".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::PluginInput {
                plugin_id: "telegram-client".into(),
                slot: "api_hash".into(),
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from("OPAQUE-NO-GRANT-11"),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(no_grant.status, SecureInputStatus::Refused);
    assert_eq!(
        no_grant.refusal_code.as_deref(),
        Some("plugin_secrets_grant_missing")
    );

    // With secrets grant, persistent delivery saves into the plugin-owned vault slot.
    registry.register(
        "telegram-client".into(),
        Arc::new(JsPluginInputHandler::new(
            vm,
            "telegram-client",
            "Telegram Client",
            PluginInputTrust::Official,
            true,
            vec![PluginInputSlotDecl {
                id: "api_hash".into(),
                kind: PluginInputKind::Key,
                mode: PluginInputMode::Persistent,
                reason: "Telegram API hash".into(),
                vault_name: Some(vault_name.into()),
            }],
        )),
    );
    let opaque = "OPAQUE-API-HASH-5519";
    let saved = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_persist_ok".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::PluginInput {
                plugin_id: "telegram-client".into(),
                slot: "api_hash".into(),
            },
            kind: SecureInputKind::Key,
            expires_at_ms: 9_999_999,
            value: SecretString::from(opaque),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(saved.status, SecureInputStatus::Delivered);
    assert!(fixture
        .service
        .secure_input()
        .is_protected_vault_slot(vault_name));

    // Owning plugin reads by reference; foreign plugin cannot read; plugin cannot overwrite via secret_set.
    assert_eq!(
        fixture
            .service
            .secret_get("telegram-client", vault_name)
            .as_deref(),
        Some(opaque)
    );
    assert_eq!(fixture.service.secret_get("other-plugin", vault_name), None);
    assert!(!fixture
        .service
        .secret_set("telegram-client", vault_name, "tampered"));

    // Disabling plugin in config revokes read-by-reference.
    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .plugins
        .insert(
            "telegram-client".into(),
            serde_json::json!({ "enabled": false }),
        );
    assert_eq!(
        fixture.service.secret_get("telegram-client", vault_name),
        None
    );
}

#[tokio::test]
async fn vault_telegram_bot_token_delivers_to_host_slot_without_touching_backend() {
    use crate::secrets::{SecretError, SecretStore};

    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);

    // Agents must be able to request vault:telegram_bot_token via masked card.
    assert!(matches!(
        SecureInputConsumer::parse_target(
            "vault:telegram_bot_token",
            ConsumerParseOptions::default()
        ),
        Ok(SecureInputConsumer::VaultSlot { name, overwrite: false })
            if name == crate::startup::TELEGRAM_SECRET_NAME
    ));

    // Lock the configured secret backend to prove delivery writes the host-local
    // .secrets slot offline and never touches or writes into the backend (e.g. Bitwarden).
    let backend = Arc::new(crate::secrets::mock::MockStore::new());
    backend.lock().await.expect("lock backend");
    *fixture.service.secrets.write().await = backend.clone();

    let delivered = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_tg_first".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: crate::startup::TELEGRAM_SECRET_NAME.into(),
                overwrite: false,
            },
            kind: SecureInputKind::Token,
            expires_at_ms: 9_999_999,
            value: SecretString::from("  555555555:secure-card-token  "),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(delivered.status, SecureInputStatus::Delivered);
    assert_eq!(
        crate::startup::read_telegram_host_token_at(fixture.service.data_dir())
            .expect("read host slot"),
        Some("555555555:secure-card-token".to_string())
    );
    assert!(fixture
        .service
        .secure_input()
        .is_protected_vault_slot(crate::startup::TELEGRAM_SECRET_NAME));

    // Unlock the backend and verify the token never landed there.
    backend
        .unlock(crate::secrets::UnlockCredentials::with_password(
            crate::secrets::SecretString::from("ignored"),
        ))
        .await
        .expect("unlock mock backend");
    assert!(matches!(
        backend.get(crate::startup::TELEGRAM_SECRET_NAME).await,
        Err(SecretError::NotFound)
    ));

    // Duplicate delivery without --overwrite is refused; with --overwrite replaces the host slot.
    let duplicate = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_tg_dup".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: crate::startup::TELEGRAM_SECRET_NAME.into(),
                overwrite: false,
            },
            kind: SecureInputKind::Token,
            expires_at_ms: 9_999_999,
            value: SecretString::from("555555555:second-token"),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(duplicate.status, SecureInputStatus::Refused);

    let rotated = deliver_to_consumer(
        &fixture.service,
        "inst-local",
        false,
        SecureInputDeliveryPayload {
            request_id: "sir_tg_rotate".into(),
            target_installation_id: "inst-local".into(),
            consumer: SecureInputConsumer::VaultSlot {
                name: crate::startup::TELEGRAM_SECRET_NAME.into(),
                overwrite: true,
            },
            kind: SecureInputKind::Token,
            expires_at_ms: 9_999_999,
            value: SecretString::from("555555555:rotated-token"),
            allow_agent_access: false,
        },
        1_000,
    )
    .await;
    assert_eq!(rotated.status, SecureInputStatus::Delivered);
    assert_eq!(
        crate::startup::read_telegram_host_token_at(fixture.service.data_dir())
            .expect("read rotated host slot"),
        Some("555555555:rotated-token".to_string())
    );
}

fn native_cli_login_oauth_fixture() -> (String, String, String, String) {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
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
    let url_pattern = provider.cli_login().expect("native cli_login").url_pattern;
    let manifest_dir = crate::test_support::fixture_manifest_dir();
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
    let host = url::Url::parse(&official_url)
        .expect("parse official oauth url")
        .host_str()
        .expect("official oauth url host")
        .to_owned();
    (provider_id, url_pattern, official_url, host)
}

#[test]
fn official_provider_login_url_validation_rejects_spoofed_http_userinfo_and_smuggling() {
    let (_provider_id, pattern, official_url, expected_host) = native_cli_login_oauth_fixture();
    let (url, host) = validate_official_provider_login_url(&official_url, &pattern)
        .expect("official provider oauth url");
    assert_eq!(host, expected_host);
    assert_eq!(url, official_url);

    let bad_urls = [
        official_url.replacen("https://", "http://", 1),
        format!("https://evil.example/oauth/authorize?next={official_url}"),
        official_url.replacen(
            &format!("https://{expected_host}"),
            &format!("https://{expected_host}.evil.example"),
            1,
        ),
        official_url.replacen("https://", "https://user:pass@", 1),
        format!("{official_url} extra"),
        "javascript:alert(1)".to_owned(),
        String::new(),
    ];
    for bad in &bad_urls {
        assert!(
            validate_official_provider_login_url(bad, &pattern).is_err(),
            "expected spoofed/invalid URL '{bad}' to be rejected"
        );
    }
}

#[test]
fn requester_redaction_strips_owner_browser_action_and_scrubs_urls_and_settle_clears_link() {
    let (provider_id, _pattern, base_url, expected_host) = native_cli_login_oauth_fixture();
    assert!(base_url.contains("state=opaque"));
    let secret_url = base_url.replacen("state=opaque", "state=secret-state", 1);
    let registry = SecureInputRegistry::new();
    let mut params = create_params(
        "inst-local",
        SecureInputConsumer::ProviderLogin {
            tab_id: "tab-1".into(),
            provider_id: Some(provider_id),
            account: Some("work".into()),
            login_id: Some("login-1".into()),
            session_id: Some("sess-1".into()),
            nonce: Some("nonce-1".into()),
            epoch: Some(7),
            method_id: None,
        },
        Some("tab-agent"),
    );
    params.is_remote = false;
    params.kind = SecureInputKind::Code;
    params.browser_action = Some(SecureInputBrowserAction {
        url: secret_url,
        destination_host: expected_host.clone(),
        account_label: Some("owner@example.test".into()),
        billing_mode: Some("subscription".into()),
        cli_auth_state: Some("signed_out".into()),
        sdk_auth_state: Some("missing".into()),
        entitlement_state: Some("blocked_unverified".into()),
        next_action: Some("Open official sign-in page".into()),
        recovery_action: None,
        callback_supported: Some(true),
    });

    let created = registry.create(params, 1_000).expect("created");
    assert!(created.browser_action.is_some());
    let agent_view = created.redacted_for_requester();
    assert!(agent_view.browser_action.is_none());
    assert!(!serde_json::to_string(&agent_view)
        .unwrap()
        .contains("secret-state"));

    let settled = registry
        .settle_submission_with_code(
            &created.request_id,
            SecureInputStatus::Delivered,
            Some(format!(
                "Callback https://{expected_host}/oauth/callback?code=leak-me finished"
            )),
            None,
        )
        .expect("settled");
    assert!(settled.browser_action.is_none());
    let settled_agent = settled.redacted_for_requester();
    assert!(!settled_agent
        .reason_detail
        .as_deref()
        .unwrap_or("")
        .contains("leak-me"));
}

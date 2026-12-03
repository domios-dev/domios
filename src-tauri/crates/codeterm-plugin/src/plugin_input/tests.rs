use super::*;

fn one_shot_slot(id: &str, kind: PluginInputKind) -> PluginInputSlotDecl {
    PluginInputSlotDecl {
        id: id.into(),
        kind,
        mode: PluginInputMode::OneShot,
        reason: "2FA password for login".into(),
        vault_name: None,
    }
}

fn persistent_slot(id: &str, kind: PluginInputKind, vault_name: &str) -> PluginInputSlotDecl {
    PluginInputSlotDecl {
        id: id.into(),
        kind,
        mode: PluginInputMode::Persistent,
        reason: "API hash for integration".into(),
        vault_name: Some(vault_name.into()),
    }
}

struct FakeConsumer {
    id: String,
    display_name: String,
    trust: PluginInputTrust,
    enabled: bool,
    secrets_granted: bool,
    has_handler: bool,
    slots: Vec<PluginInputSlotDecl>,
}

#[async_trait]
impl PluginInputConsumer for FakeConsumer {
    fn id(&self) -> &str {
        &self.id
    }
    fn display_name(&self) -> &str {
        &self.display_name
    }
    fn trust(&self) -> PluginInputTrust {
        self.trust
    }
    fn enabled(&self) -> bool {
        self.enabled
    }
    fn secrets_granted(&self) -> bool {
        self.secrets_granted
    }
    fn has_one_shot_handler(&self) -> bool {
        self.has_handler
    }
    fn slots(&self) -> &[PluginInputSlotDecl] {
        &self.slots
    }
    async fn deliver_one_shot(
        &self,
        _request_id: &str,
        _slot: &str,
        _kind: PluginInputKind,
        _value: SensitiveString,
    ) -> PluginInputDeliveryOutcome {
        PluginInputDeliveryOutcome::Delivered
    }
}

#[test]
fn validates_slot_ids_reasons_and_plugin_owned_vault_names() {
    assert!(validate_slot_id("login_password").is_ok());
    assert!(validate_slot_id("api-hash.v2").is_ok());
    for bad in ["", ".", "..", "Login", "bad:slot", "bad/slot", "-leading"] {
        assert!(validate_slot_id(bad).is_err(), "expected {bad:?} rejected");
    }

    assert!(validate_plugin_vault_name(
        "telegram-client",
        "domios:plugin:telegram-client:api_hash"
    )
    .is_ok());
    for bad in [
        "api_hash",
        "domios:plugin:other-plugin:api_hash",
        "domios:provider:anthropic:api_key",
        "domios:plugin:telegram-client:",
        "domios:plugin:telegram-client:extra:colon",
        "domios:plugin:telegram-client:..",
        "domios:plugin:telegram-client:api\nhash",
    ] {
        assert!(
            validate_plugin_vault_name("telegram-client", bad).is_err(),
            "expected vault name {bad:?} rejected"
        );
    }

    let mut slots = vec![
        one_shot_slot("login_password", PluginInputKind::Password),
        persistent_slot(
            "api_hash",
            PluginInputKind::Key,
            "domios:plugin:telegram-client:api_hash",
        ),
    ];
    assert!(validate_manifest_slots("telegram-client", &mut slots).is_ok());

    let mut one_shot_with_vault = vec![PluginInputSlotDecl {
        vault_name: Some("domios:plugin:telegram-client:pw".into()),
        ..one_shot_slot("login_password", PluginInputKind::Password)
    }];
    assert!(validate_manifest_slots("telegram-client", &mut one_shot_with_vault).is_err());

    let mut persistent_without_vault = vec![PluginInputSlotDecl {
        vault_name: None,
        ..persistent_slot("api_hash", PluginInputKind::Key, "")
    }];
    assert!(validate_manifest_slots("telegram-client", &mut persistent_without_vault).is_err());
}

#[test]
fn eligibility_enforces_trust_enabled_slot_kind_handler_and_secrets_grant() {
    let slots = vec![
        one_shot_slot("login_password", PluginInputKind::Password),
        persistent_slot(
            "api_hash",
            PluginInputKind::Key,
            "domios:plugin:telegram-client:api_hash",
        ),
    ];

    assert!(check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Official,
        true,
        false,
        true,
        true,
        &slots,
        "login_password",
        PluginInputKind::Password,
    )
    .is_ok());

    let disabled = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Official,
        false,
        false,
        true,
        true,
        &slots,
        "login_password",
        PluginInputKind::Password,
    )
    .unwrap_err();
    assert_eq!(disabled.code, PluginInputRefusalCode::PluginDisabled);

    let config_disabled = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Core,
        true,
        true,
        true,
        true,
        &slots,
        "login_password",
        PluginInputKind::Password,
    )
    .unwrap_err();
    assert_eq!(config_disabled.code, PluginInputRefusalCode::PluginDisabled);

    let untrusted = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Untrusted,
        true,
        false,
        true,
        true,
        &slots,
        "login_password",
        PluginInputKind::Password,
    )
    .unwrap_err();
    assert_eq!(untrusted.code, PluginInputRefusalCode::PluginUntrusted);

    let undeclared = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Official,
        true,
        false,
        true,
        true,
        &slots,
        "unknown_slot",
        PluginInputKind::Password,
    )
    .unwrap_err();
    assert_eq!(
        undeclared.code,
        PluginInputRefusalCode::PluginSlotNotDeclared
    );

    let kind_mismatch = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Official,
        true,
        false,
        true,
        true,
        &slots,
        "login_password",
        PluginInputKind::Token,
    )
    .unwrap_err();
    assert_eq!(
        kind_mismatch.code,
        PluginInputRefusalCode::PluginSlotKindMismatch
    );

    let missing_handler = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Official,
        true,
        false,
        true,
        false,
        &slots,
        "login_password",
        PluginInputKind::Password,
    )
    .unwrap_err();
    assert_eq!(
        missing_handler.code,
        PluginInputRefusalCode::PluginInputHandlerMissing
    );

    let missing_grant = check_slot_eligibility(
        "telegram-client",
        "Telegram Client",
        PluginInputTrust::Official,
        true,
        false,
        false,
        true,
        &slots,
        "api_hash",
        PluginInputKind::Key,
    )
    .unwrap_err();
    assert_eq!(
        missing_grant.code,
        PluginInputRefusalCode::PluginSecretsGrantMissing
    );
}

#[test]
fn one_shot_gate_allows_exactly_once_and_persistent_ownership_enforces_grant_and_namespace() {
    let registry = PluginInputRegistry::new();
    assert!(registry.claim_one_shot("sir_once_1"));
    assert!(!registry.claim_one_shot("sir_once_1"));
    assert!(!registry.claim_one_shot("   "));

    registry.register(
        "telegram-client".into(),
        Arc::new(FakeConsumer {
            id: "telegram-client".into(),
            display_name: "Telegram Client".into(),
            trust: PluginInputTrust::Official,
            enabled: true,
            secrets_granted: true,
            has_handler: true,
            slots: vec![
                one_shot_slot("login_password", PluginInputKind::Password),
                persistent_slot(
                    "api_hash",
                    PluginInputKind::Key,
                    "domios:plugin:telegram-client:api_hash",
                ),
            ],
        }),
    );

    assert!(registry.owns_persistent_vault_slot(
        "telegram-client",
        "domios:plugin:telegram-client:api_hash",
        false,
    ));
    assert!(!registry.owns_persistent_vault_slot(
        "telegram-client",
        "domios:plugin:telegram-client:api_hash",
        true,
    ));
    assert!(!registry.owns_persistent_vault_slot(
        "telegram-client",
        "domios:plugin:telegram-client:undeclared",
        false,
    ));
    assert!(!registry.owns_persistent_vault_slot(
        "other-plugin",
        "domios:plugin:telegram-client:api_hash",
        false,
    ));
}

#[test]
fn sensitive_string_redacts_debug_and_scrub_removes_opaque_fragments() {
    let opaque = "  OPAQUE-PLUGIN-SECRET-7f9a2c  ";
    let secret = SensitiveString::from(opaque);
    let debug = format!("{secret:?}");
    assert!(!debug.contains(opaque.trim()));
    assert!(debug.contains("<redacted>"));

    let scrubbed = scrub_sensitive(&format!("callback threw for {}", opaque.trim()), opaque);
    assert!(!scrubbed.contains(opaque.trim()));
    assert!(scrubbed.contains("<redacted>"));
}

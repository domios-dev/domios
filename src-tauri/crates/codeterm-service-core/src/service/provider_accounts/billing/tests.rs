use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

fn register_native_cli_login_provider(
    svc: &ServiceContext,
) -> (
    std::sync::Arc<dyn codeterm_plugin::provider::AgentProvider>,
    String,
    Vec<String>,
) {
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(svc.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in native plugins");
    let provider = svc
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|p| p.cli_login().is_some())
        .expect("registered native cli-login provider");
    let provider_id = provider.id().to_owned();
    let subscription_aliases = provider
        .cli_login()
        .expect("native cli_login capability")
        .methods
        .into_iter()
        .find(|m| m.id == "subscription")
        .expect("native subscription login method")
        .aliases;
    assert!(
        subscription_aliases.len() >= 2,
        "native provider must declare its subscription aliases"
    );
    (provider, provider_id, subscription_aliases)
}

fn setup_service() -> (
    ServiceFixture,
    String,
    std::sync::Arc<dyn codeterm_plugin::provider::AgentProvider>,
    String,
    Vec<String>,
) {
    let (mux, tab_id) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    super::super::test_support::configure(&fixture.service, root, config_path).expect("configure");
    let (provider, provider_id, aliases) = register_native_cli_login_provider(&fixture.service);
    (fixture, tab_id, provider, provider_id, aliases)
}

#[test]
fn guarded_confirmation_isolates_accounts_profiles_and_denies_missing_or_mismatched_observations() {
    let (fixture, tab_id, provider, provider_id, aliases) = setup_service();
    let svc = &fixture.service;

    for alias in &aliases {
        assert_eq!(
            normalize_provider_billing_method(Some(provider.as_ref()), alias),
            Some("subscription"),
            "registered provider alias '{alias}' must map to subscription"
        );
        assert_eq!(
            normalize_provider_billing_method(None, alias),
            None,
            "unregistered provider must not accept provider-specific alias '{alias}'"
        );
    }

    // Missing or mismatched observed billing mode is denied with zero write.
    let gen_a0 = current_scope_generation(svc, Some("inst-1"), &provider_id, "account-a", None);
    assert!(confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: Some("inst-1"),
            provider: &provider_id,
            account: "account-a",
            profile: None,
            selected_method: "api",
            observed_mode: "unknown",
            expected_generation: gen_a0,
        },
    )
    .is_err());
    assert!(confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: Some("inst-1"),
            provider: &provider_id,
            account: "account-a",
            profile: None,
            selected_method: "api",
            observed_mode: "subscription",
            expected_generation: gen_a0,
        },
    )
    .is_err());
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), &provider_id, "account-a", None),
        None
    );

    // Matching authenticated-owner confirmation succeeds without reauth and is reused on relaunch.
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id,
                account: "account-a",
                profile: None,
                selected_method: &aliases[0],
                observed_mode: &aliases[1],
                expected_generation: gen_a0,
            },
        )
        .unwrap(),
        "subscription"
    );
    // Conflicting launch profile and foreign installation remain unconfirmed.
    assert_eq!(
        confirmed_billing_method(
            svc,
            Some("inst-1"),
            &provider_id,
            "account-a",
            Some("enterprise")
        ),
        None
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-2"), &provider_id, "account-a", None),
        None
    );

    // Provisional/observed tab state never masks confirmed Subscription or fills missing profile.
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_runtime_state = Some(serde_json::json!({
            "login": { "status": "failed", "choice": "console" },
            "authAuthority": { "billingMode": "api" }
        }));
    }
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), &provider_id, "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(
            svc,
            Some("inst-1"),
            &provider_id,
            "account-a",
            Some("enterprise")
        ),
        None
    );

    // Confirming a distinct profile updates only that profile.
    let gen_ent = current_scope_generation(
        svc,
        Some("inst-1"),
        &provider_id,
        "account-a",
        Some("enterprise"),
    );
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id,
                account: "account-a",
                profile: Some("enterprise"),
                selected_method: "console",
                observed_mode: "api",
                expected_generation: gen_ent,
            },
        )
        .unwrap(),
        "api"
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), &provider_id, "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(
            svc,
            Some("inst-1"),
            &provider_id,
            "account-a",
            Some("enterprise")
        )
        .as_deref(),
        Some("api")
    );

    // Explicit SSO confirmation stays isolated to its own profile.
    let gen_sso = current_scope_generation(
        svc,
        Some("inst-1"),
        &provider_id,
        "account-a",
        Some("sso-org"),
    );
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id,
                account: "account-a",
                profile: Some("sso-org"),
                selected_method: "sso",
                observed_mode: "enterprise_sso",
                expected_generation: gen_sso,
            },
        )
        .unwrap(),
        "sso"
    );
}

#[test]
fn overlapping_completion_and_late_cancellation_preserve_newer_confirmed_value() {
    let (fixture, _, _, provider_id, aliases) = setup_service();
    let svc = &fixture.service;

    // Older attempt #1 starts on account B (generation 1).
    let older_gen = advance_scope_generation(svc, Some("inst-1"), &provider_id, "account-b", None);
    // Newer attempt #2 supersedes #1 (generation 2) and commits confirmed API billing.
    let newer_gen = advance_scope_generation(svc, Some("inst-1"), &provider_id, "account-b", None);
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id,
                account: "account-b",
                profile: None,
                selected_method: "console",
                observed_mode: "api",
                expected_generation: newer_gen,
            },
        )
        .unwrap(),
        "api"
    );

    // Late completion of older attempt #1 is refused and cannot overwrite newer confirmed API.
    assert!(confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: Some("inst-1"),
            provider: &provider_id,
            account: "account-b",
            profile: None,
            selected_method: &aliases[0],
            observed_mode: "subscription",
            expected_generation: older_gen,
        },
    )
    .is_err());
    // Late cancellation advances generation without rolling back newer confirmed API.
    let _ = advance_scope_generation(svc, Some("inst-1"), &provider_id, "account-b", None);
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), &provider_id, "account-b", None).as_deref(),
        Some("api")
    );

    // Logout clears ONLY account B and invalidates older generations.
    clear_confirmed_billing_method(svc, Some("inst-1"), &provider_id, "account-b", None).unwrap();
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), &provider_id, "account-b", None),
        None
    );
}

#[test]
fn confirm_propagates_write_failure_without_advancing_generation() {
    struct HoldGuard(std::path::PathBuf);
    impl Drop for HoldGuard {
        fn drop(&mut self) {
            crate::persisted_state::release_hold(&self.0);
        }
    }

    // 1. Filesystem write failure (regular file blocking config parent directory) propagates,
    //    leaves in-memory state empty, writes nothing to disk, and keeps generation intact.
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    let parent_blocker = fixture.temp.path().join("config-parent-file");
    std::fs::write(&parent_blocker, "not-a-directory").unwrap();
    let unwritable_config = parent_blocker.join("config.toml");
    super::super::test_support::configure(&fixture.service, root, unwritable_config.clone())
        .expect("configure");
    let (_, provider_id, _) = register_native_cli_login_provider(&fixture.service);
    let gen0 = current_scope_generation(
        &fixture.service,
        Some("inst-1"),
        &provider_id,
        "default",
        None,
    );
    assert!(confirm_billing_selection(
        &fixture.service,
        BillingConfirmationRequest {
            installation_id: Some("inst-1"),
            provider: &provider_id,
            account: "default",
            profile: None,
            selected_method: "console",
            observed_mode: "api",
            expected_generation: gen0,
        },
    )
    .is_err());
    assert_eq!(
        current_scope_generation(
            &fixture.service,
            Some("inst-1"),
            &provider_id,
            "default",
            None
        ),
        gen0
    );
    assert_eq!(
        confirmed_billing_method(
            &fixture.service,
            Some("inst-1"),
            &provider_id,
            "default",
            None
        ),
        None
    );
    assert!(!unwritable_config.exists());
    assert_eq!(
        std::fs::read_to_string(&parent_blocker).unwrap(),
        "not-a-directory"
    );

    // 2. Genuine write refusal after a prior confirmation preserves prior confirmed state in both
    //    memory and disk and never advances generation for confirm or clear.
    let (mux2, _) = MultiplexerState::new();
    let fixture2 = ServiceFixture::new(mux2);
    let svc2 = &fixture2.service;
    let root2 = fixture2.temp.path().join("accounts");
    let config_path = fixture2.temp.path().join("config.toml");
    super::super::test_support::configure(svc2, root2, config_path.clone()).expect("configure");
    let (_, provider_id2, aliases2) = register_native_cli_login_provider(svc2);
    let prior_gen0 = current_scope_generation(svc2, Some("inst-1"), &provider_id2, "default", None);
    assert_eq!(
        confirm_billing_selection(
            svc2,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id2,
                account: "default",
                profile: None,
                selected_method: &aliases2[0],
                observed_mode: "subscription",
                expected_generation: prior_gen0,
            },
        )
        .unwrap(),
        "subscription"
    );
    let gen1 = current_scope_generation(svc2, Some("inst-1"), &provider_id2, "default", None);
    assert_eq!(gen1, prior_gen0 + 1);
    let disk_before = std::fs::read_to_string(&config_path).unwrap();
    assert!(disk_before.contains("subscription"));

    {
        crate::persisted_state::StateFile::new(config_path.clone()).hold_for_repair();
        let _release_hold = HoldGuard(config_path.clone());

        assert!(confirm_billing_selection(
            svc2,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id2,
                account: "default",
                profile: None,
                selected_method: "console",
                observed_mode: "api",
                expected_generation: gen1,
            },
        )
        .is_err());
        assert_eq!(
            current_scope_generation(svc2, Some("inst-1"), &provider_id2, "default", None),
            gen1
        );
        assert_eq!(
            confirmed_billing_method(svc2, Some("inst-1"), &provider_id2, "default", None)
                .as_deref(),
            Some("subscription")
        );
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), disk_before);

        assert!(clear_confirmed_billing_method(
            svc2,
            Some("inst-1"),
            &provider_id2,
            "default",
            None
        )
        .is_err());
        assert_eq!(
            current_scope_generation(svc2, Some("inst-1"), &provider_id2, "default", None),
            gen1
        );
        assert_eq!(
            confirmed_billing_method(svc2, Some("inst-1"), &provider_id2, "default", None)
                .as_deref(),
            Some("subscription")
        );
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), disk_before);
    }

    // Once persistence recovers, the unconsumed generation still succeeds cleanly.
    assert_eq!(
        confirm_billing_selection(
            svc2,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: &provider_id2,
                account: "default",
                profile: None,
                selected_method: "console",
                observed_mode: "api",
                expected_generation: gen1,
            },
        )
        .unwrap(),
        "api"
    );
    assert_eq!(
        current_scope_generation(svc2, Some("inst-1"), &provider_id2, "default", None),
        gen1 + 1
    );
    assert_eq!(
        confirmed_billing_method(svc2, Some("inst-1"), &provider_id2, "default", None).as_deref(),
        Some("api")
    );
}

#[test]
fn provider_alias_normalization_refuses_canonical_override_paid_aliases_and_conflicts() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id": "alias-policy-fixture",
            "version": "1.0.0",
            "displayName": "Alias Policy Fixture",
            "capabilities": { "agentProvider": true },
            "cliLogin": {
                "methods": [
                    {
                        "id": "subscription",
                        "label": "Subscription",
                        "args": ["auth", "login"],
                        "aliases": ["member-portal", "console", "ambiguous-alias"]
                    },
                    {
                        "id": "console",
                        "label": "Console",
                        "args": ["auth", "login", "--console"],
                        "aliases": ["sneaky-paid-alias"]
                    },
                    {
                        "id": "sso",
                        "label": "SSO",
                        "args": ["auth", "login", "--sso"],
                        "aliases": ["ambiguous-alias", "subscription", "corp-idp"]
                    }
                ],
                "urlPattern": "(https://example\\.test/[^ ]+)",
                "timeoutMs": 1000,
                "codeInput": false
            }
        })
        .to_string(),
    )
    .unwrap();
    let vm = std::sync::Arc::new(
        PluginVm::from_source("alias-policy-fixture", "module.exports={};".into()).unwrap(),
    );
    let provider = JsProvider::new(manifest, vm);

    // Unique non-paid aliases resolve cleanly.
    assert_eq!(
        normalize_provider_billing_method(Some(&provider), "member-portal"),
        Some("subscription")
    );
    assert_eq!(
        normalize_provider_billing_method(Some(&provider), "corp-idp"),
        Some("sso")
    );

    // Aliases can never override canonical billing methods.
    assert_eq!(
        normalize_provider_billing_method(Some(&provider), "console"),
        Some("api")
    );
    assert_eq!(
        normalize_provider_billing_method(Some(&provider), "subscription"),
        Some("subscription")
    );

    // Aliases can never authorize paid API billing.
    assert_eq!(
        normalize_provider_billing_method(Some(&provider), "sneaky-paid-alias"),
        None
    );

    // Conflicting aliases across distinct methods fail closed.
    assert_eq!(
        normalize_provider_billing_method(Some(&provider), "ambiguous-alias"),
        None
    );
}

#[test]
fn an_answer_saved_for_one_key_is_not_an_answer_about_another() {
    let (fixture, _, _, provider_id, _) = setup_service();
    let svc = &fixture.service;
    let reported = |subject: Option<&str>, key: Option<&str>| serde_json::json!({"billingSubject": subject, "declinableKey": key});
    let first = reported(Some("person+one"), Some("one"));
    let request = |generation| BillingConfirmationRequest {
        installation_id: None,
        provider: &provider_id,
        account: "default",
        profile: None,
        selected_method: "api",
        observed_mode: "api",
        expected_generation: generation,
    };
    let generation = current_scope_generation(svc, None, &provider_id, "default", None);
    confirm_bound_billing_selection(svc, request(generation), binding_for(&first, false)).unwrap();
    let answer = || billing_answer(svc, None, &provider_id, "default", None).unwrap();
    assert!(answer().applies_to(&first));
    assert!(!answer().applies_to(&reported(Some("person+two"), Some("two"))));

    // An answer given by signing in is named once, and never over a newer answer.
    let stale = answer();
    let generation = current_scope_generation(svc, None, &provider_id, "default", None);
    confirm_billing_selection(svc, request(generation)).unwrap();
    let given = answer();
    assert!(given.unnamed());
    let bind = |given: &BillingAnswer, binding: &str| {
        bind_billing_answer(
            svc,
            None,
            &provider_id,
            "default",
            None,
            given,
            binding.into(),
        )
        .unwrap()
    };
    bind(&stale, "other");
    assert!(answer().unnamed());
    bind(&given, "person+two");
    assert_eq!(answer().binding, "person+two");
}

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;

fn setup_service() -> (ServiceFixture, String) {
    let (mux, tab_id) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    super::super::test_support::configure(&fixture.service, root, config_path).expect("configure");
    (fixture, tab_id)
}

#[test]
fn guarded_confirmation_isolates_accounts_profiles_and_denies_missing_or_mismatched_observations() {
    let (fixture, tab_id) = setup_service();
    let svc = &fixture.service;

    // Missing or mismatched observed billing mode is denied with zero write.
    let gen_a0 = current_scope_generation(svc, Some("inst-1"), "claude", "account-a", None);
    assert!(confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: Some("inst-1"),
            provider: "claude",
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
            provider: "claude",
            account: "account-a",
            profile: None,
            selected_method: "api",
            observed_mode: "subscription",
            expected_generation: gen_a0,
        },
    )
    .is_err());
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None),
        None
    );

    // Matching authenticated-owner confirmation succeeds without reauth and is reused on relaunch.
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: "claude",
                account: "account-a",
                profile: None,
                selected_method: "claudeai",
                observed_mode: "subscription",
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
            "claude",
            "account-a",
            Some("enterprise")
        ),
        None
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-2"), "claude", "account-a", None),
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
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(
            svc,
            Some("inst-1"),
            "claude",
            "account-a",
            Some("enterprise")
        ),
        None
    );

    // Confirming a distinct profile updates only that profile.
    let gen_ent = current_scope_generation(
        svc,
        Some("inst-1"),
        "claude",
        "account-a",
        Some("enterprise"),
    );
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: "claude",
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
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(
            svc,
            Some("inst-1"),
            "claude",
            "account-a",
            Some("enterprise")
        )
        .as_deref(),
        Some("api")
    );
}

#[test]
fn overlapping_completion_and_late_cancellation_preserve_newer_confirmed_value() {
    let (fixture, _) = setup_service();
    let svc = &fixture.service;

    // Older attempt #1 starts on account B (generation 1).
    let older_gen = advance_scope_generation(svc, Some("inst-1"), "claude", "account-b", None);
    // Newer attempt #2 supersedes #1 (generation 2) and commits confirmed API billing.
    let newer_gen = advance_scope_generation(svc, Some("inst-1"), "claude", "account-b", None);
    assert_eq!(
        confirm_billing_selection(
            svc,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: "claude",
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
            provider: "claude",
            account: "account-b",
            profile: None,
            selected_method: "claudeai",
            observed_mode: "subscription",
            expected_generation: older_gen,
        },
    )
    .is_err());
    // Late cancellation advances generation without rolling back newer confirmed API.
    let _ = advance_scope_generation(svc, Some("inst-1"), "claude", "account-b", None);
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None).as_deref(),
        Some("api")
    );

    // Logout clears ONLY account B and invalidates older generations.
    clear_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None).unwrap();
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None),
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
    let gen0 =
        current_scope_generation(&fixture.service, Some("inst-1"), "claude", "default", None);
    assert!(confirm_billing_selection(
        &fixture.service,
        BillingConfirmationRequest {
            installation_id: Some("inst-1"),
            provider: "claude",
            account: "default",
            profile: None,
            selected_method: "console",
            observed_mode: "api",
            expected_generation: gen0,
        },
    )
    .is_err());
    assert_eq!(
        current_scope_generation(&fixture.service, Some("inst-1"), "claude", "default", None),
        gen0
    );
    assert_eq!(
        confirmed_billing_method(&fixture.service, Some("inst-1"), "claude", "default", None),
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
    let prior_gen0 = current_scope_generation(svc2, Some("inst-1"), "claude", "default", None);
    assert_eq!(
        confirm_billing_selection(
            svc2,
            BillingConfirmationRequest {
                installation_id: Some("inst-1"),
                provider: "claude",
                account: "default",
                profile: None,
                selected_method: "claudeai",
                observed_mode: "subscription",
                expected_generation: prior_gen0,
            },
        )
        .unwrap(),
        "subscription"
    );
    let gen1 = current_scope_generation(svc2, Some("inst-1"), "claude", "default", None);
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
                provider: "claude",
                account: "default",
                profile: None,
                selected_method: "console",
                observed_mode: "api",
                expected_generation: gen1,
            },
        )
        .is_err());
        assert_eq!(
            current_scope_generation(svc2, Some("inst-1"), "claude", "default", None),
            gen1
        );
        assert_eq!(
            confirmed_billing_method(svc2, Some("inst-1"), "claude", "default", None).as_deref(),
            Some("subscription")
        );
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), disk_before);

        assert!(
            clear_confirmed_billing_method(svc2, Some("inst-1"), "claude", "default", None)
                .is_err()
        );
        assert_eq!(
            current_scope_generation(svc2, Some("inst-1"), "claude", "default", None),
            gen1
        );
        assert_eq!(
            confirmed_billing_method(svc2, Some("inst-1"), "claude", "default", None).as_deref(),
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
                provider: "claude",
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
        current_scope_generation(svc2, Some("inst-1"), "claude", "default", None),
        gen1 + 1
    );
    assert_eq!(
        confirmed_billing_method(svc2, Some("inst-1"), "claude", "default", None).as_deref(),
        Some("api")
    );
}

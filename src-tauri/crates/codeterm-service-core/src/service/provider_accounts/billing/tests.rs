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
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    let dir_path = fixture.temp.path().join("unwritable-dir");
    std::fs::create_dir_all(&dir_path).unwrap();
    super::super::test_support::configure(&fixture.service, root, dir_path).expect("configure");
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
}

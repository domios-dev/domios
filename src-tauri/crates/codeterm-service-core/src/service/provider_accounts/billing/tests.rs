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
fn accounts_profiles_and_installations_isolate_confirmed_billing_and_ignore_provisional_or_observed_state() {
    let (fixture, tab_id) = setup_service();
    let svc = &fixture.service;

    // Account A (default profile) and Account B (default profile) on inst-1 both confirm Subscription.
    assert_eq!(
        commit_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None, "claudeai")
            .unwrap(),
        "subscription"
    );
    assert_eq!(
        commit_confirmed_billing_method(
            svc,
            Some("inst-1"),
            "claude",
            "account-b",
            None,
            "subscription"
        )
        .unwrap(),
        "subscription"
    );
    // Conflicting launch profiles on the SAME (inst-1, claude, account-a) stay strictly isolated.
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", Some("enterprise")),
        None
    );
    assert_eq!(
        commit_confirmed_billing_method(
            svc,
            Some("inst-1"),
            "claude",
            "account-a",
            Some("enterprise"),
            "console"
        )
        .unwrap(),
        "api"
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", Some("enterprise"))
            .as_deref(),
        Some("api")
    );
    // Same account and profile on a different installation is completely isolated.
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-2"), "claude", "account-b", None),
        None
    );

    // Tab carrying provisional/failed login choice and observed API billing mode MUST NOT
    // override or mask the confirmed Subscription selection or fill a missing profile confirmation.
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
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None).as_deref(),
        Some("subscription")
    );
    // Authenticated reopen for an unconfirmed profile returns None (no global/observed/pending fallback).
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", Some("work-profile")),
        None
    );

    // Successful API confirmation for account B updates ONLY account B's default profile.
    assert_eq!(
        commit_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None, "console")
            .unwrap(),
        "api"
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None).as_deref(),
        Some("api")
    );

    // Rollback restores prior confirmed method when a concurrent cancel races persistence.
    restore_confirmed_billing_method(
        svc,
        Some("inst-1"),
        "claude",
        "account-b",
        None,
        Some("subscription"),
    )
    .unwrap();
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None).as_deref(),
        Some("subscription")
    );

    // Logout on account B default profile clears ONLY that exact scope; account A and other profiles remain intact.
    clear_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None).unwrap();
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", None),
        None
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", None).as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", Some("enterprise"))
            .as_deref(),
        Some("api")
    );
}

#[test]
fn commit_propagates_write_failure_and_rejects_unknown_method() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    // Point config_path at an existing directory so persisting the config file fails deterministically.
    let dir_path = fixture.temp.path().join("unwritable-dir");
    std::fs::create_dir_all(&dir_path).unwrap();
    super::super::test_support::configure(&fixture.service, root, dir_path).expect("configure");
    assert!(commit_confirmed_billing_method(
        &fixture.service,
        Some("inst-1"),
        "claude",
        "default",
        None,
        "console"
    )
    .is_err());
    assert_eq!(
        confirmed_billing_method(&fixture.service, Some("inst-1"), "claude", "default", None),
        None
    );
    assert!(commit_confirmed_billing_method(
        &fixture.service,
        Some("inst-1"),
        "claude",
        "default",
        None,
        "bogus"
    )
    .is_err());
}

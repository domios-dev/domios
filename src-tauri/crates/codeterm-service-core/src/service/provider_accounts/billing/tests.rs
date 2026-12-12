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
fn accounts_and_installations_isolate_confirmed_billing_and_ignore_provisional_or_observed_state() {
    let (fixture, tab_id) = setup_service();
    let svc = &fixture.service;

    // Account A and Account B on installation 1 both confirm Subscription.
    assert_eq!(
        commit_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a", "claudeai")
            .unwrap(),
        "subscription"
    );
    assert_eq!(
        commit_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", "subscription")
            .unwrap(),
        "subscription"
    );
    // Same account name on a different installation is completely isolated.
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-2"), "claude", "account-b"),
        None
    );

    // Tab carrying provisional/failed login choice and observed API billing mode MUST NOT
    // override or mask the confirmed Subscription selection for either account.
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_runtime_state = Some(serde_json::json!({
            "login": { "status": "failed", "choice": "console" },
            "authAuthority": { "billingMode": "api" }
        }));
    }
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a").as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b").as_deref(),
        Some("subscription")
    );

    // Successful API confirmation for account B updates ONLY account B; account A stays Subscription.
    assert_eq!(
        commit_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", "console")
            .unwrap(),
        "api"
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a").as_deref(),
        Some("subscription")
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b").as_deref(),
        Some("api")
    );

    // Rollback restores prior confirmed method when a concurrent cancel races persistence.
    restore_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b", Some("subscription"))
        .unwrap();
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b").as_deref(),
        Some("subscription")
    );

    // Logout on account B clears ONLY account B; account A remains Subscription.
    clear_confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b").unwrap();
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-b"),
        None
    );
    assert_eq!(
        confirmed_billing_method(svc, Some("inst-1"), "claude", "account-a").as_deref(),
        Some("subscription")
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
    assert!(
        commit_confirmed_billing_method(&fixture.service, Some("inst-1"), "claude", "default", "console")
            .is_err()
    );
    assert_eq!(
        confirmed_billing_method(&fixture.service, Some("inst-1"), "claude", "default"),
        None
    );
    assert!(
        commit_confirmed_billing_method(&fixture.service, Some("inst-1"), "claude", "default", "bogus")
            .is_err()
    );
}

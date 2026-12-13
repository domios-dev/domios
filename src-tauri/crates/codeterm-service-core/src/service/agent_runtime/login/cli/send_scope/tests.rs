use super::super::authority::{classify_auth_authority_for_scope, CliAuthObservation};
use super::*;
use crate::{
    multiplexer::state::MultiplexerState,
    service::{
        agent_runtime::{capacity_retry::AUTH_AUTHORITY_BLOCKED_STOP_REASON, transport},
        delivery_error::DeliveryError,
        provider_accounts::{confirm_billing_selection, BillingConfirmationRequest},
        test_fixture::ServiceFixture,
    },
};
use codeterm_types::pty::RemoteOwnership;

fn setup_local_general_fixture() -> (ServiceFixture, String, String) {
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    crate::service::provider_accounts::test_support::configure(&fixture.service, root, config_path)
        .expect("configure provider accounts");
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(fixture.service.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate native plugins");
    let provider_id = fixture
        .service
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|p| {
            p.agent_runtime()
                .and_then(|c| c.sdk_runtime)
                .is_some_and(|sdk| sdk.native_local_owner_subscription)
        })
        .expect("native sdk provider with local-owner subscription capability")
        .id()
        .to_owned();
    {
        let mut guard = fixture.service.mux.write();
        let target = guard.get_tab_mut(&tab).unwrap();
        target.agent_type = Some(provider_id.clone());
        crate::service::general_agent::identity::apply_general_agent_kind(target);
    }
    (fixture, tab, provider_id)
}

#[test]
fn local_owner_general_subscription_classification_is_capability_and_confirmation_bound() {
    let sub_obs = CliAuthObservation {
        logged_in: true,
        account_label: Some("owner@example.test".into()),
        auth_method: Some("oauth".into()),
        subscription_type: Some("max".into()),
        config_directory: None,
    };

    // Unambiguous signed-in personal subscription on eligible local General with null persisted
    // confirmation is seamlessly ready without synthesizing consent or mutating config.
    let seamless = classify_auth_authority_for_scope(
        &sub_obs,
        Some("inst-local"),
        "default",
        None,
        true,
        false,
        true,
    );
    assert_eq!(seamless["billingMode"], "subscription");
    assert_eq!(seamless["confirmedBillingMethod"], Value::Null);
    assert_eq!(seamless["billingConfirmationRequired"], false);
    assert_eq!(seamless["entitlement"], "not_required");
    assert_eq!(seamless["allowedForInference"], true);
    assert_eq!(seamless["skipLogin"], true);
    assert!(!auth_authority_blocks_inference(Some(&seamless)));

    // Missing SDK readiness on the same local General subscription stays blocked without asking for billing confirmation.
    let missing_sdk = classify_auth_authority_for_scope(
        &sub_obs,
        Some("inst-local"),
        "default",
        None,
        false,
        false,
        true,
    );
    assert_eq!(missing_sdk["confirmedBillingMethod"], Value::Null);
    assert_eq!(missing_sdk["billingConfirmationRequired"], false);
    assert_eq!(missing_sdk["entitlement"], "unknown");
    assert_eq!(missing_sdk["allowedForInference"], false);
    assert!(auth_authority_blocks_inference(Some(&missing_sdk)));

    // Conflicting persisted billing mode (e.g. api) always blocks even on local General.
    let conflicting = classify_auth_authority_for_scope(
        &sub_obs,
        Some("inst-local"),
        "default",
        Some("api"),
        true,
        false,
        true,
    );
    assert_eq!(conflicting["entitlement"], "blocked_unverified");
    assert_eq!(conflicting["allowedForInference"], false);
    assert!(auth_authority_blocks_inference(Some(&conflicting)));

    // Confirmed subscription + live SDK readiness on eligible local General yields honest not_required.
    let ready = classify_auth_authority_for_scope(
        &sub_obs,
        Some("inst-local"),
        "default",
        Some("subscription"),
        true,
        false,
        true,
    );
    assert_eq!(ready["billingMode"], "subscription");
    assert_eq!(ready["confirmedBillingMethod"], "subscription");
    assert_eq!(ready["entitlement"], "not_required");
    assert_eq!(ready["allowedForInference"], true);
    assert!(!auth_authority_blocks_inference(Some(&ready)));

    // Same subscription on a non-General scope stays blocked_unverified whether confirmed or null.
    for confirmed in [None, Some("subscription")] {
        let non_general = classify_auth_authority_for_scope(
            &sub_obs,
            Some("inst-local"),
            "default",
            confirmed,
            true,
            false,
            false,
        );
        assert_eq!(non_general["entitlement"], "blocked_unverified");
        assert_eq!(non_general["allowedForInference"], false);
        assert!(auth_authority_blocks_inference(Some(&non_general)));
    }
}

#[test]
fn preflight_allows_direct_local_owner_general_and_blocks_non_owner_stale_and_remote_scopes() {
    let (fixture, tab, provider_id) = setup_local_general_fixture();
    let svc = &fixture.service;
    let inst = local_installation_id(svc);
    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: &provider_id,
            account: "default",
            profile: None,
            selected_method: "subscription",
            observed_mode: "subscription",
            expected_generation: 0,
        },
    )
    .expect("confirm subscription billing");

    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_runtime_state = Some(json!({
            "state": "loaded",
            "authAuthority": {
                "targetInstallationId": inst,
                "targetAccount": "default",
                "billingMode": "subscription",
                "confirmedBillingMethod": "subscription",
                "billingConfirmationRequired": false,
                "cliAuth": "authenticated",
                "sdkAuth": "authorized",
                "entitlement": "not_required",
                "skipLogin": true,
                "allowedForInference": true
            }
        }));
    }

    // Direct local owner in General passes preflight.
    assert!(preflight_chat_send_auth_authority(svc, &tab, true).is_ok());

    // Non-owner / remote / automated caller reusing the exact same General tab is refused before write.
    let non_owner_err = preflight_chat_send_auth_authority(svc, &tab, false).unwrap_err();
    assert!(
        non_owner_err.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{non_owner_err}"
    );

    // Remote ownership on the tab revokes local-owner General eligibility even if direct_local_owner is true.
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.ownership = Some(RemoteOwnership {
            controller_title: "RemoteController".into(),
            controller_tab_id: Some("remote-ctrl".into()),
            peer_id: "peer-1".into(),
            peer_name: "Peer One".into(),
            team: None,
        });
    }
    let remote_owned_err = preflight_chat_send_auth_authority(svc, &tab, true).unwrap_err();
    assert!(
        remote_owned_err.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{remote_owned_err}"
    );

    // Restoring local ownership and clearing confirmed billing triggers stale-billing refusal.
    {
        let mut mux = svc.mux.write();
        mux.get_tab_mut(&tab).unwrap().ownership = None;
    }
    crate::service::provider_accounts::clear_confirmed_billing_method(
        svc,
        inst.as_deref(),
        &provider_id,
        "default",
        None,
    )
    .expect("clear billing");
    let stale_billing_err = preflight_chat_send_auth_authority(svc, &tab, true).unwrap_err();
    assert!(
        stale_billing_err.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{stale_billing_err}"
    );
}

#[test]
fn preflight_allows_seamless_null_confirmed_local_general_without_mutating_config_and_rejects_conflicts(
) {
    let (fixture, tab, provider_id) = setup_local_general_fixture();
    let svc = &fixture.service;
    let inst = local_installation_id(svc);
    assert_eq!(
        confirmed_billing_method(svc, inst.as_deref(), &provider_id, "default", None),
        None
    );

    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_runtime_state = Some(json!({
            "state": "loaded",
            "authAuthority": {
                "targetInstallationId": inst,
                "targetAccount": "default",
                "billingMode": "subscription",
                "confirmedBillingMethod": null,
                "billingConfirmationRequired": false,
                "cliAuth": "authenticated",
                "sdkAuth": "authorized",
                "entitlement": "not_required",
                "skipLogin": true,
                "allowedForInference": true
            }
        }));
    }

    // Direct local owner in General passes seamlessly with null persisted confirmation preserved.
    assert!(preflight_chat_send_auth_authority(svc, &tab, true).is_ok());
    assert_eq!(
        confirmed_billing_method(svc, inst.as_deref(), &provider_id, "default", None),
        None
    );

    // Non-owner / remote / automated caller reusing the seamless General tab is still refused.
    let non_owner = preflight_chat_send_auth_authority(svc, &tab, false).unwrap_err();
    assert!(
        non_owner.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{non_owner}"
    );

    // Persisting a conflicting billing mode ("api") immediately blocks subscription preflight.
    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: &provider_id,
            account: "default",
            profile: None,
            selected_method: "api",
            observed_mode: "api",
            expected_generation: 0,
        },
    )
    .expect("confirm api billing");
    let conflict_err = preflight_chat_send_auth_authority(svc, &tab, true).unwrap_err();
    assert!(
        conflict_err.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{conflict_err}"
    );
}

#[test]
fn rejected_before_write_recognizes_auth_refusals_so_queued_sends_never_replay() {
    let auth_refused = DeliveryError::TabBusyRefused {
        tab: "tab-1".into(),
        detail: format!("{AUTH_REFUSED_BEFORE_WRITE}scope mismatch"),
    };
    assert!(transport::rejected_before_write(&auth_refused));

    let auth_blocked = DeliveryError::TabBusyRefused {
        tab: "tab-1".into(),
        detail: AUTH_AUTHORITY_BLOCKED_STOP_REASON.into(),
    };
    assert!(transport::rejected_before_write(&auth_blocked));
}

#[test]
fn direct_local_owner_flag_is_never_persisted_or_deserialized_from_user_send_storage() {
    use crate::service::pending_delivery_payloads::user_sends::{UserSendAuthority, UserSendStore};

    let dir = tempfile::tempdir().unwrap();
    let store = UserSendStore::open(dir.path()).unwrap();
    let authority = UserSendAuthority {
        tab_id: "tab-1".into(),
        pty_id: None,
        binding_nonce: "nonce-1".into(),
        pty_session_generation: None,
        provider_id: "fixture".into(),
        session_id: Some("thread-1".into()),
        observed_session_id: Some("thread-1".into()),
        prelaunch: false,
    };
    let reservation = store
        .reserve_with_replay_only(authority, Some("tok-1".into()), false, || {
            (uuid::Uuid::new_v4().to_string(), 1)
        })
        .unwrap();
    let record = store
        .admit_with_follow_up_deferred_with_origin(
            &reservation,
            "opaque",
            "opaque",
            None,
            None,
            true,
            false,
            true,
        )
        .unwrap();
    assert!(record.direct_local_owner);

    let mut serialized = serde_json::to_value(&record).unwrap();
    assert!(serialized.get("direct_local_owner").is_none());
    serialized["direct_local_owner"] = json!(true);
    let restored: crate::service::pending_delivery_payloads::user_sends::UserSendRecord =
        serde_json::from_value(serialized).unwrap();
    assert!(!restored.direct_local_owner);
}

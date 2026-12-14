use super::super::authority::{classify_auth_authority_for_scope, CliAuthObservation};
use super::*;
use crate::{
    multiplexer::state::MultiplexerState,
    service::{
        agent_runtime::{capacity_retry::AUTH_AUTHORITY_BLOCKED_STOP_REASON, transport},
        delivery_error::DeliveryError,
        provider_accounts::{
            confirm_billing_selection, confirmed_billing_method, BillingConfirmationRequest,
        },
        test_fixture::ServiceFixture,
    },
};

fn neighbor() -> crate::multiplexer::types::NeighborAuthority {
    crate::multiplexer::types::NeighborAuthority {
        uid: "friend".into(),
        friendship_id: "friendship".into(),
        root_tab_id: None,
    }
}

#[test]
fn owner_work_runs_in_every_owner_tab_and_neighbor_work_is_refused() {
    use crate::service::messenger::{
        AgentInput, InputProvenance, MessageEnvelope, Messenger, WorkOrigin,
    };

    let (fixture, tab, _peer, _cleanup) = engine::sync_fixture::sdk_subscription_general_fixture(
        engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
    );
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.team_id = Some("team".into());
        target.parent_tab_id = Some("parent".into());
        target.worker_id = Some("worker".into());
        target.hidden = true;
    }
    let frame = || {
        Messenger::restore_framed_delivery("<domios from=\"tab\" tab=\"peer\">opaque</domios>")
            .unwrap()
    };
    let owner = AgentInput::Framed(frame()).work_origin();
    let foreign =
        AgentInput::Framed(frame().with_provenance(InputProvenance::Neighbor)).work_origin();
    let limited_peer = Messenger::from(MessageEnvelope {
        from_limited_peer: true,
        ..MessageEnvelope::tab("opaque", "peer")
    })
    .framed_delivery("opaque");
    assert_eq!(owner, WorkOrigin::Owner);
    assert_eq!(foreign, WorkOrigin::Foreign);
    let limited_peer = AgentInput::Framed(limited_peer).work_origin();
    assert_eq!(limited_peer, WorkOrigin::LimitedPeer);
    assert!(!limited_peer.is_owner() && !limited_peer.is_direct_owner());

    for origin in [owner, limited_peer] {
        let scope = verify_send_auth_authority_sync(svc, &session, origin)
            .unwrap()
            .unwrap();
        assert_eq!(scope["subscriptionScope"], OWNER_SUBSCRIPTION_SCOPE);
    }
    assert!(matches!(
        verify_send_auth_authority_sync(svc, &session, foreign),
        Err(RuntimeFailure::PrewriteRefused(_))
    ));
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .neighbor_authority = Some(neighbor());
    assert!(matches!(
        verify_send_auth_authority_sync(svc, &session, WorkOrigin::Owner),
        Err(RuntimeFailure::PrewriteRefused(_))
    ));
}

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
fn owner_subscription_classification_is_capability_and_confirmation_bound() {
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
        true,
    );
    assert_eq!(missing_sdk["confirmedBillingMethod"], Value::Null);
    assert_eq!(missing_sdk["billingConfirmationRequired"], false);
    assert_eq!(missing_sdk["entitlement"], "unknown");
    assert_eq!(missing_sdk["allowedForInference"], false);
    assert!(auth_authority_blocks_inference(Some(&missing_sdk)));

    // A key the owner confirmed earlier never blocks the subscription the CLI uses now.
    let subscription_again = classify_auth_authority_for_scope(
        &sub_obs,
        Some("inst-local"),
        "default",
        Some("api"),
        true,
        true,
    );
    assert_eq!(subscription_again["allowedForInference"], true);

    // The owner's own key serves the owner unasked, unless the owner chose the subscription.
    let key = CliAuthObservation {
        auth_method: Some("api".into()),
        subscription_type: None,
        ..sub_obs.clone()
    };
    for (confirmed, owner_tab, allowed) in [
        (None, true, true),
        (Some("api"), true, true),
        (Some("subscription"), true, false),
        (None, false, false),
        (Some("api"), false, true),
    ] {
        let authority = classify_auth_authority_for_scope(
            &key,
            Some("inst-local"),
            "default",
            confirmed,
            true,
            owner_tab,
        );
        assert_eq!(authority["allowedForInference"], allowed, "{confirmed:?}");
        assert_eq!(auth_authority_blocks_inference(Some(&authority)), !allowed);
    }

    // Confirmed subscription + live SDK readiness on eligible local General yields honest not_required.
    let ready = classify_auth_authority_for_scope(
        &sub_obs,
        Some("inst-local"),
        "default",
        Some("subscription"),
        true,
        true,
    );
    assert_eq!(ready["billingMode"], "subscription");
    assert_eq!(ready["confirmedBillingMethod"], "subscription");
    assert_eq!(ready["entitlement"], "not_required");
    assert_eq!(ready["allowedForInference"], true);
    assert!(!auth_authority_blocks_inference(Some(&ready)));

    // Same subscription on a Neighbor tab stays blocked_unverified whether confirmed or null.
    for confirmed in [None, Some("subscription")] {
        let foreign = classify_auth_authority_for_scope(
            &sub_obs,
            Some("inst-local"),
            "default",
            confirmed,
            true,
            false,
        );
        assert_eq!(foreign["entitlement"], "blocked_unverified");
        assert_eq!(foreign["allowedForInference"], false);
        assert!(auth_authority_blocks_inference(Some(&foreign)));
    }
}

#[test]
fn preflight_allows_owner_tab_and_blocks_neighbor_and_stale_scopes() {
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
    assert!(preflight_chat_send_auth_authority(svc, &tab).is_ok());

    // A tab that works for a Neighbor never uses the owner's subscription.
    svc.mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .neighbor_authority = Some(neighbor());
    let neighbor_err = preflight_chat_send_auth_authority(svc, &tab).unwrap_err();
    assert!(
        neighbor_err.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{neighbor_err}"
    );

    // An owner tab again, but clearing confirmed billing triggers stale-billing refusal.
    {
        let mut mux = svc.mux.write();
        mux.get_tab_mut(&tab).unwrap().neighbor_authority = None;
    }
    crate::service::provider_accounts::clear_confirmed_billing_method(
        svc,
        inst.as_deref(),
        &provider_id,
        "default",
        None,
    )
    .expect("clear billing");
    let stale_billing_err = preflight_chat_send_auth_authority(svc, &tab).unwrap_err();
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
    assert!(preflight_chat_send_auth_authority(svc, &tab).is_ok());
    assert_eq!(
        confirmed_billing_method(svc, inst.as_deref(), &provider_id, "default", None),
        None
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
    let conflict_err = preflight_chat_send_auth_authority(svc, &tab).unwrap_err();
    assert!(
        conflict_err.starts_with(AUTH_REFUSED_BEFORE_WRITE),
        "{conflict_err}"
    );
}

#[tokio::test]
async fn an_unread_account_is_temporary_and_paid_access_of_a_limited_peer_needs_the_owner() {
    let (fixture, tab, _peer, _cleanup) = engine::sync_fixture::sdk_subscription_general_fixture(
        engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
    );
    let svc = &fixture.service;
    let unread = json!({"cliAuth": "unknown", "sdkAuth": "missing", "allowedForInference": false});
    let refused = account_refusal(&unread, "default", None, None, None).unwrap();
    assert!(refused.starts_with("access_temporary:"), "{refused}");
    let session = engine::for_tab(&tab).unwrap();
    for (mode, refused) in [("subscription", false), ("api", true), ("sso", true)] {
        session.login.lock().auth_authority = Some(json!({
            "billingMode": mode, "cliAuth": "authenticated", "sdkAuth": "authorized",
            "allowedForInference": true,
        }));
        assert_eq!(
            refuse_unconfirmed_paid_access(svc, &tab).await.is_err(),
            refused,
            "{mode}"
        );
    }
    // An account nobody has read yet is no permission to spend.
    for unknown in [None, Some(unread)] {
        session.login.lock().auth_authority = unknown;
        let refused = refuse_unconfirmed_paid_access(svc, &tab).await.unwrap_err();
        assert!(refused.contains("access_temporary:"), "{refused}");
    }
}

#[tokio::test]
async fn limited_peer_send_on_owner_tab_rechecks_unconfirmed_paid_access() {
    let (fixture, tab, _peer, _cleanup) = engine::sync_fixture::sdk_subscription_general_fixture(
        engine::sync_fixture::RUNTIME_FIXTURE_SOURCE,
    );
    let svc = &fixture.service;
    assert!(!started_by_limited_peer(svc, &tab));
    let session = engine::for_tab(&tab).unwrap();
    let process = session.process.lock().clone().unwrap();
    let context = session.context.lock().clone();
    let inst = local_installation_id(svc);
    let paid = |confirmed: Option<&str>| {
        json!({
            "targetInstallationId": inst.as_deref(),
            "targetAccount": "default",
            "billingMode": "api",
            "confirmedBillingMethod": confirmed,
            "cliAuth": "authenticated",
            "sdkAuth": "authorized",
            "allowedForInference": true,
        })
    };
    session.login.lock().auth_authority = Some(paid(None));

    assert!(verify_send_auth_authority_sync(svc, &session, WorkOrigin::Owner).is_ok());
    assert!(
        verify_send_auth_authority(svc, &session, &process, &context, WorkOrigin::Owner)
            .await
            .is_ok()
    );

    let sync_err =
        verify_send_auth_authority_sync(svc, &session, WorkOrigin::LimitedPeer).unwrap_err();
    assert!(
        matches!(sync_err, RuntimeFailure::PrewriteRefused(ref detail) if detail.contains(UNCONFIRMED_PAID)),
        "{sync_err:?}"
    );
    let async_res =
        verify_send_auth_authority(svc, &session, &process, &context, WorkOrigin::LimitedPeer)
            .await;
    assert!(
        matches!(async_res, Err(RuntimeFailure::PrewriteRefused(ref detail)) if detail.contains(UNCONFIRMED_PAID)),
        "expected unconfirmed paid refusal"
    );

    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: &session.provider,
            account: "default",
            profile: None,
            selected_method: "api",
            observed_mode: "api",
            expected_generation: 0,
        },
    )
    .expect("confirm api billing");
    session.login.lock().auth_authority = Some(paid(Some("api")));
    assert!(verify_send_auth_authority_sync(svc, &session, WorkOrigin::LimitedPeer).is_ok());
    assert!(
        verify_send_auth_authority(svc, &session, &process, &context, WorkOrigin::LimitedPeer)
            .await
            .is_ok()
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
    use crate::service::messenger::WorkOrigin;

    let dir = tempfile::tempdir().unwrap();
    let record = admitted_send(dir.path(), WorkOrigin::DirectOwner);
    assert!(record.direct_local_owner);

    let mut serialized = serde_json::to_value(&record).unwrap();
    assert!(serialized.get("direct_local_owner").is_none());
    serialized["direct_local_owner"] = json!(true);
    let restored: crate::service::pending_delivery_payloads::user_sends::UserSendRecord =
        serde_json::from_value(serialized).unwrap();
    assert!(!restored.direct_local_owner);
}

#[test]
fn whose_message_it_is_survives_a_restart() {
    use crate::service::agent_runtime::user_delivery::restore_input;
    use crate::service::messenger::WorkOrigin;

    for (origin, restored) in [
        (WorkOrigin::LimitedPeer, WorkOrigin::LimitedPeer),
        (WorkOrigin::Foreign, WorkOrigin::Foreign),
        (WorkOrigin::Owner, WorkOrigin::Owner),
        (WorkOrigin::DirectOwner, WorkOrigin::Owner),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let record = admitted_send(dir.path(), origin);
        let saved = serde_json::from_value(serde_json::to_value(&record).unwrap()).unwrap();
        let input = restore_input(&saved, "opaque").unwrap();
        assert_eq!(input.work_origin(), restored);
    }
}

fn admitted_send(
    data: &std::path::Path,
    origin: crate::service::messenger::WorkOrigin,
) -> crate::service::pending_delivery_payloads::user_sends::UserSendRecord {
    use crate::service::pending_delivery_payloads::user_sends::{UserSendAuthority, UserSendStore};

    let store = UserSendStore::open(data).unwrap();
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
    store
        .admit_with_follow_up_deferred_with_origin(
            &reservation,
            "opaque",
            "opaque",
            None,
            None,
            true,
            false,
            origin,
        )
        .unwrap()
}

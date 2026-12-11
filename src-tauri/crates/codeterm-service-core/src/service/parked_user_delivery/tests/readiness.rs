use super::*;

// Sync test: the park helper blocks on the service runtime, which cannot nest inside a tokio test.
#[test]
fn late_verified_hook_flushes_held_send_once_without_replaying_written_input() {
    let (fixture, tab) = queue_fixture(true, None);
    let accepted = admit_current_ledger(&fixture.service, &tab, FIRST_PAYLOAD, "late-hook-client");
    refuse_and_park_current_send(&fixture.service, accepted.clone(), FIRST_PAYLOAD);
    let writes = Arc::new(AtomicUsize::new(0));
    let count = writes.clone();
    let _submit = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |_, text| {
            assert_eq!(text, FIRST_PAYLOAD.replace("\r\n", "\n"));
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );
    fixture.service.record_provisional_launch(
        &crate::service::launch_readiness::LaunchAttempt {
            tab_id: tab.clone(),
            pty_id: "opaque-pty".into(),
            binding_nonce: "opaque-current-nonce".into(),
        },
        codeterm_types::pty::BootStage::LaunchDeadlineElapsed,
        "dropped SessionStart",
    );
    assert_eq!(
        fixture.service.mux.read().get_tab(&tab).unwrap().boot_stage,
        Some(codeterm_types::pty::BootStage::LaunchDeadlineElapsed)
    );
    attach_fixture_pty(&fixture, &tab);
    fixture.service.drain_user_owner(&tab).unwrap();
    assert_eq!(writes.load(Ordering::SeqCst), 0);
    let held = fixture
        .service
        .chat_send_ledger
        .status(&accepted.send_id)
        .unwrap();
    assert_eq!(held.state, ChatSendState::Pending);
    assert!(held.pending_reason.is_some());
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .original(&tab, &accepted.send_id)
            .unwrap(),
        FIRST_PAYLOAD
    );
    for _ in 0..2 {
        crate::async_runtime::block_on(
            crate::service::hook_session_binding::recover_verified_hook_binding(
                &fixture.service,
                &tab,
                None,
                Some("opaque-session"),
                Some("opaque-current-nonce"),
            ),
        )
        .unwrap();
        let mux = fixture.service.mux.read();
        let recovered = mux.get_tab(&tab).unwrap();
        assert_eq!(
            recovered.boot_stage,
            Some(codeterm_types::pty::BootStage::AgentReady)
        );
        assert!(recovered.provisional_launch.is_none());
        assert!(recovered.launch_session_authenticated());
        drop(mux);
        fixture.service.drain_user_owner(&tab).unwrap();
    }
    await_owner_idle(&fixture, &tab);
    assert_eq!(writes.load(Ordering::SeqCst), 1);
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&accepted.send_id)
            .unwrap()
            .state,
        ChatSendState::Unknown
    );
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn restored_head_waits_with_reason_then_writes_once_after_current_nonce_binding() {
    let (fixture, tab) = queue_fixture(true, None);
    {
        let mut mux = fixture.service.mux.write();
        let restored = mux.get_tab_mut(&tab).unwrap();
        restored.boot_stage = Some(codeterm_types::pty::BootStage::LaunchWritten);
        restored.session_binding_nonce = Some("nonce-restored-current".into());
        restored.reported_session_binding_nonce = Some("nonce-before-restore".into());
        restored.agent_session_id = Some("opaque-session".into());
    }
    let accepted = admit_current_ledger(&fixture.service, &tab, FIRST_PAYLOAD, "restored-client");
    refuse_and_park_current_send(&fixture.service, accepted.clone(), FIRST_PAYLOAD);
    let writes = Arc::new(AtomicUsize::new(0));
    let count = writes.clone();
    let _submit = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |_, _| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );

    fixture.service.drain_user_owner(&tab).unwrap();
    let pending = fixture
        .service
        .chat_send_ledger
        .status(&accepted.send_id)
        .unwrap();
    assert_eq!(pending.state, ChatSendState::Pending);
    assert!(pending.pending_reason.is_some());
    assert_eq!(writes.load(Ordering::SeqCst), 0);

    mark_ready(&fixture, &tab);
    fixture.service.drain_user_owner(&tab).unwrap();
    fixture.service.drain_user_owner(&tab).unwrap();
    // `Written` is transient; the settled state is only observable once the owner is idle.
    await_owner_idle(&fixture, &tab);

    assert_eq!(writes.load(Ordering::SeqCst), 1);
    let settled = fixture
        .service
        .chat_send_ledger
        .status(&accepted.send_id)
        .unwrap();
    // Written once with no own-session turn evidence: honest uncertainty, never delivered.
    assert_eq!(settled.state, ChatSendState::Unknown);
    assert_eq!(settled.pending_reason, None);
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn authenticated_agent_ready_snapshot_reconciles_user_readiness() {
    let (fixture, tab) = queue_fixture(true, None);
    attach_fixture_pty(&fixture, &tab);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab).unwrap();
        tab.reported_session_binding_nonce = tab.session_binding_nonce.clone();
        tab.boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
    }
    let authority = fixture.service.user_send_authority(&tab).unwrap();

    assert!(fixture.service.user_authority_is_ready(&authority));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .ready_launch_is_latched(&authority));
}

#[test]
fn agent_ready_snapshot_cannot_latch_an_unbound_or_stale_pty_authority() {
    let (fixture, tab) = queue_fixture(true, None);
    attach_fixture_pty(&fixture, &tab);
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    assert!(!fixture.service.user_authority_is_ready(&authority));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .reported_session_binding_nonce = Some(authority.binding_nonce.clone());
    let mut stale = authority.clone();
    stale.pty_session_generation = authority
        .pty_session_generation
        .map(|generation| generation.wrapping_add(1));
    assert!(!fixture.service.user_authority_is_ready(&stale));
    stale = authority.clone();
    stale.binding_nonce = "another-launch".into();
    assert!(!fixture.service.user_authority_is_ready(&stale));
    assert!(fixture.service.user_authority_is_ready(&authority));
}

#[test]
fn in_place_model_request_with_ready_snapshot_flushes_chat_sends_once_in_order() {
    let (fixture, tab) = queue_fixture(true, None);
    attach_fixture_pty(&fixture, &tab);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab).unwrap();
        tab.reported_session_binding_nonce = tab.session_binding_nonce.clone();
        tab.boot_stage = Some(codeterm_types::pty::BootStage::AgentReady);
    }
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    assert!(!fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .ready_launch_is_latched(&authority));
    fixture
        .service
        .record_live_model_request(
            &tab,
            &authority.provider_id,
            "opaque-session",
            "next-model",
            None,
        )
        .unwrap();
    fixture
        .service
        .staged_model_turn_completed(&tab, "opaque-session", &authority.binding_nonce);
    assert_eq!(
        fixture.service.user_send_authority(&tab).unwrap(),
        authority
    );
    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_owned()))
                .unwrap();
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-evidence-pending".into(),
            })
        }),
    );
    let first = fixture
        .service
        .start_human_chat_send(
            &tab,
            crate::service::messenger::HumanInput::composer("first"),
            None,
            None,
        )
        .unwrap();
    let second = fixture
        .service
        .start_human_chat_send(
            &tab,
            crate::service::messenger::HumanInput::composer("second"),
            None,
            None,
        )
        .unwrap();
    await_owner_idle(&fixture, &tab);
    assert_eq!(
        writes_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        (first.send_id.clone(), "first".into())
    );
    assert_eq!(
        writes_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        (second.send_id.clone(), "\n\nsecond".into())
    );
    for send in [&first, &second] {
        assert_eq!(
            fixture
                .service
                .chat_send_ledger
                .status(&send.send_id)
                .unwrap()
                .state,
            ChatSendState::Unknown
        );
    }
    fixture.service.wake_parked_user_send(&tab);
    await_owner_idle(&fixture, &tab);
    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn agent_ready_transition_latches_the_current_pty_generation() {
    let (fixture, tab) = queue_fixture(true, None);
    attach_fixture_pty(&fixture, &tab);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab).unwrap();
        tab.reported_session_binding_nonce = tab.session_binding_nonce.clone();
    }
    let authority = fixture.service.user_send_authority(&tab).unwrap();

    fixture
        .service
        .emit_boot_stage(&tab, codeterm_types::pty::BootStage::AgentReady, None);

    assert!(fixture.service.user_authority_is_ready(&authority));
}

#[test]
fn readiness_latches_for_the_current_pty_generation() {
    let (fixture, tab) = queue_fixture(true, None);
    mark_ready(&fixture, &tab);
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    fixture
        .service
        .emit_boot_stage(&tab, codeterm_types::pty::BootStage::AgentReady, None);
    let mut rotated = authority.clone();
    rotated.pty_session_generation = authority
        .pty_session_generation
        .map(|generation| generation.wrapping_add(1));
    assert!(!fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .ready_launch_is_latched(&rotated));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .boot_stage = Some(codeterm_types::pty::BootStage::SpawnFailed);
    assert!(fixture.service.user_authority_is_ready(&authority));

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, _| {
            writes_tx.send(record.send_id.clone()).unwrap();
            Ok(())
        }),
    );
    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("client-b".into()))
        .unwrap();
    let send_id = reservation.send_id.clone();
    let (listener, settled) = settled_listener(&fixture, &tab, &send_id);
    let accepted = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer(SECOND_PAYLOAD),
            false,
        )
        .unwrap()
        .status;
    let write_id = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(write_id, accepted.send_id);
    assert_eq!(
        receive_resolved_status(&settled).unwrap()["state"],
        "submit_unconfirmed"
    );
    fixture.ui.unlisten(listener);
    await_owner_idle(&fixture, &tab);
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&accepted.send_id)
            .unwrap()
            .state,
        ChatSendState::Unknown
    );
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
}

#[test]
fn held_send_reports_readiness_before_supporter_availability() {
    use codeterm_types::pty::BootStage;

    let (fixture, tab) = queue_fixture(true, None);
    let runtime = Arc::new(crate::service::supporter::SupporterRuntime::new(
        fixture.temp.path().join("supporter"),
    ));
    let _config = fixture.service.override_supporter_decision_for_test(
        codeterm_types::config::SupporterConfig::default(),
        runtime,
    );
    let accepted =
        admit_current_ledger(&fixture.service, &tab, FIRST_PAYLOAD, "wait-reason-client");
    refuse_and_park_current_send(&fixture.service, accepted.clone(), FIRST_PAYLOAD);
    attach_fixture_pty(&fixture, &tab);

    for (stage, expected) in [
        (BootStage::LaunchWritten, "awaiting_agent_ready"),
        (BootStage::AgentReady, "supporter_adapter_unavailable"),
    ] {
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab)
            .unwrap()
            .boot_stage = Some(stage);
        fixture.service.drain_user_owner(&tab).unwrap();
        let pending = fixture
            .service
            .chat_send_ledger
            .status(&accepted.send_id)
            .unwrap();
        assert_eq!(pending.state, ChatSendState::Pending);
        assert_eq!(pending.pending_reason.as_deref(), Some(expected));
        assert!(!fixture
            .service
            .chat_send_ledger
            .user_payload_may_have_been_written(&accepted.send_id));
    }
}

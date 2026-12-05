use super::*;

#[test]
fn direct_provider_death_routes_one_recovery_and_other_pty_deaths_route_none() {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.pty_id = Some("direct-pty".into());
    tab.agent_type = Some("fixture-provider".into());
    tab.agent_session_id = Some("own-session".into());
    tab.session_binding_nonce = Some("own-nonce".into());
    tab.reported_session_binding_nonce = Some("own-nonce".into());
    tab.boot_stage = Some(BootStage::AgentReady);
    let attempt = crate::service::launch_readiness::LaunchAttempt {
        tab_id,
        pty_id: "direct-pty".into(),
        binding_nonce: "own-nonce".into(),
    };
    let mut launches = std::collections::HashMap::from([(attempt.pty_id.clone(), attempt.clone())]);
    let mut recoveries = 0;
    for _ in 0..2 {
        if let Some(action) =
            take_direct_recovery(&mut launches, "direct-pty", Some(tab), true, false)
        {
            assert_eq!(action, attempt);
            recoveries += 1;
        }
    }
    assert_eq!(recoveries, 1);
    for provider in [None, Some("fixture-provider")] {
        tab.agent_type = provider.map(str::to_owned);
        assert!(
            take_direct_recovery(&mut launches, "ordinary-pty", Some(tab), true, false).is_none()
        );
    }
    tab.agent_type = Some("fixture-provider".into());
    launches.insert(attempt.pty_id.clone(), attempt.clone());
    assert!(take_direct_recovery(&mut launches, "direct-pty", Some(tab), false, false).is_none());
    for (nonce, stage, shutdown) in [
        ("new-nonce", BootStage::AgentReady, false),
        ("own-nonce", BootStage::ReaderReady, false),
        ("own-nonce", BootStage::AgentReady, true),
    ] {
        tab.session_binding_nonce = Some(nonce.into());
        tab.boot_stage = Some(stage);
        launches.insert(attempt.pty_id.clone(), attempt.clone());
        assert!(
            take_direct_recovery(&mut launches, "direct-pty", Some(tab), true, shutdown).is_none()
        );
        assert!(launches.is_empty());
    }
}

#[test]
fn direct_launch_arms_exact_identity_before_fake_spawn_and_completes_on_reader_event() {
    use crate::service::launch_diagnostics::AgentLaunchOrigin;
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    mark_tab_agent_launch_started(&svc.mux, &tab_id);
    let claim = svc.pty_ownership.acquire(&tab_id).unwrap();
    let nonce = generation::reserve_binding_nonce(svc, &tab_id, None);
    let mut launch = LaunchGeneration::begin(&tab_id, "pending".into());
    assert!(launch.emit(svc, BootStage::PtyStarting));
    let (pty_id, registration) = arm_direct_launch(
        svc,
        &mut launch,
        &claim,
        None,
        None,
        None,
        AgentLaunchOrigin::VisibleSpawn,
        None,
        Some(nonce.clone()),
    )
    .unwrap();
    let attempt = launch.attempt().unwrap();
    assert_eq!(attempt.pty_id, pty_id);
    assert_eq!(attempt.binding_nonce, nonce);
    assert!(crate::service::launch_readiness::attempt_is_armed(&attempt));
    assert!(svc.pty.lock().get_session(&pty_id).is_none());
    let mut delivery = crate::service::launch_delivery::LaunchDeliveryGate::new();
    assert!(launch.emit(svc, BootStage::PtySpawned));
    assert!(launch.emit(svc, BootStage::ReaderReady));
    assert!(mark_direct_reader_ready(&mut launch, svc, &mut delivery));
    assert_eq!(
        svc.mux.read().get_tab(&tab_id).unwrap().boot_stage,
        Some(BootStage::LaunchWritten)
    );
    let stages: Vec<_> = fixture
        .ui
        .0
        .lock()
        .iter()
        .filter(|(name, _)| name == "tab-boot-stage")
        .map(|(_, payload)| payload["stage"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        stages,
        [
            "pty_starting",
            "pty_spawned",
            "reader_ready",
            "shell_ready",
            "agent_launching",
            "launch_written"
        ]
    );
    drop(registration);
    assert!(!crate::service::launch_readiness::attempt_is_armed(
        &attempt
    ));
    LAUNCH_REGISTRY.lock().finish(&launch);
}

#[test]
fn relaunch_links_its_new_pty_while_the_dead_provider_pty_is_still_registered() {
    use crate::service::launch_diagnostics::AgentLaunchOrigin;
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    let gate = svc.pty.lock().spawn_gate();
    let built = crate::pty::manager::build_session(gate, None, None, 80, 24, Default::default())
        .expect("spawn provider PTY");
    let (dead, session) = svc.pty.lock().register_session(None, built);
    let claim = svc.pty_ownership.acquire(&tab_id).unwrap();
    assert!(
        svc.link_pty_with_claim(&claim, &tab_id, dead.clone(), true)
            .linked
    );
    {
        let mut child = session.child.lock().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
    }
    // The provider died but its reader has not removed the session yet.
    assert!(svc.pty.lock().get_session(&dead).is_some());

    let nonce = generation::reserve_binding_nonce(svc, &tab_id, None);
    mark_tab_agent_launch_started(&svc.mux, &tab_id);
    let mut launch = LaunchGeneration::begin(&tab_id, "pending".into());
    assert!(launch.emit(svc, BootStage::PtyStarting));
    let (relaunched, registration) = arm_direct_launch(
        svc,
        &mut launch,
        &claim,
        None,
        None,
        None,
        AgentLaunchOrigin::AutomaticExitRecovery,
        None,
        Some(nonce),
    )
    .expect("the dead PTY's claim must not refuse the relaunch");
    assert_eq!(
        svc.mux.read().get_tab(&tab_id).unwrap().pty_id.as_deref(),
        Some(relaunched.as_str())
    );
    assert_eq!(
        svc.pty_ownership.launch_claim(&tab_id),
        Some(relaunched.clone())
    );
    // The old reader finishing late finds no tab of its own and changes nothing.
    reader_finished(svc, &dead);
    assert_eq!(
        svc.mux.read().get_tab(&tab_id).unwrap().pty_id.as_deref(),
        Some(relaunched.as_str())
    );
    drop(registration);
    LAUNCH_REGISTRY.lock().finish(&launch);
}

#[test]
fn failed_relaunch_keeps_the_exited_session_bound_with_its_failure_and_lineage() {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("fixture-provider".into());
        tab.boot_stage = Some(BootStage::SpawnFailed);
        tab.session_binding_nonce = Some("relaunch-nonce".into());
        tab.remember_resume_binding_nonce("own-session");
        tab.restorable_launch.exited_chat_binding =
            Some(crate::multiplexer::types::ExitedChatBinding {
                provider_id: "fixture-provider".into(),
                nonce: "own-nonce".into(),
                session_id: "own-session".into(),
            });
    }
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    assert!(!svc.keep_session_after_failed_relaunch(&tab_id, "fixture-provider", "other-session"));
    assert_eq!(
        svc.mux.read().get_tab(&tab_id).unwrap().agent_session_id,
        None
    );
    assert!(svc.keep_session_after_failed_relaunch(&tab_id, "fixture-provider", "own-session"));
    let mux = svc.mux.read();
    let tab = mux.get_tab(&tab_id).unwrap();
    assert_eq!(tab.agent_session_id.as_deref(), Some("own-session"));
    assert_eq!(tab.agent_type.as_deref(), Some("fixture-provider"));
    assert_eq!(
        tab.restorable_launch.failed_provider.as_deref(),
        Some("fixture-provider")
    );
    assert_eq!(tab.boot_stage, Some(BootStage::SpawnFailed));
    assert!(!tab.agent_booting);
    assert!(!tab.launch_session_authenticated());
    assert_eq!(
        tab.prior_session_binding_nonces
            .last()
            .and_then(|prior| prior.resume_target_session_id.as_deref()),
        Some("own-session")
    );
}

#[test]
fn direct_provider_death_is_recovered_without_any_reader_eof() {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    let gate = svc.pty.lock().spawn_gate();
    let built = crate::pty::manager::build_session(gate, None, None, 80, 24, Default::default())
        .expect("spawn provider PTY");
    let (pty_id, session) = svc.pty.lock().register_session(None, built);
    {
        let mut mux = svc.mux.write();
        // Exit recovery resolves the Tab through the mux's PTY index, as a real launch link does.
        mux.link_pty(&tab_id, pty_id.clone());
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_session_id = Some("own-session".into());
        tab.session_binding_nonce = Some("own-nonce".into());
        tab.reported_session_binding_nonce = Some("own-nonce".into());
        tab.boot_stage = Some(BootStage::AgentReady);
    }
    DIRECT_LAUNCHES.lock().insert(
        pty_id.clone(),
        crate::service::launch_readiness::LaunchAttempt {
            tab_id: tab_id.clone(),
            pty_id: pty_id.clone(),
            binding_nonce: "own-nonce".into(),
        },
    );
    // No backend reader exists, so only the child's exit can report this death.
    let watcher = watch_direct_exit(svc, &pty_id).expect("registered PTY");
    session.child.lock().unwrap().kill().unwrap();
    watcher.join().unwrap();

    assert!(!DIRECT_LAUNCHES.lock().contains_key(&pty_id));
    let mux = svc.mux.read();
    let tab = mux.get_tab(&tab_id).unwrap();
    // The confirmed exit retires the live identity and keeps the exited session resumable.
    assert_eq!(tab.agent_type, None);
    assert_eq!(
        tab.restorable_launch
            .exited_chat_binding
            .as_ref()
            .map(|exit| exit.session_id.as_str()),
        Some("own-session")
    );
    drop(mux);
    svc.kill_ptys(&[pty_id]);
}

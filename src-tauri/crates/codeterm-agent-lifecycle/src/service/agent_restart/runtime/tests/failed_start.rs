use super::*;

#[test]
fn runtime_process_ended_before_receipt_keeps_exit_reason_and_never_reports_ready() {
    let fixture = RuntimeFixture::new();
    let outcome = fixture
        .service
        .agent_restart(&fixture.tab, false, 0)
        .unwrap();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    assert!(session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire));
    let exited = Arc::new(crate::async_runtime::block_on(async {
        agent_runtime::process::test_ports::exited(23)
    }));
    let expected = exited.ended.borrow().as_ref().unwrap().to_string();
    let original = session.process.lock().replace(exited);
    let error = seal_runtime_receipt(&fixture.service, &session, outcome).unwrap_err();
    assert!(
        matches!(error, RestartAttemptError::Failed { outcome, reason, timed_out: false }
        if !outcome.agent_ready && reason == expected)
    );
    if let Some(original) = original {
        crate::async_runtime::block_on(original.finish()).unwrap();
    }
}

fn clear_thread(fixture: &RuntimeFixture) {
    let mut mux = fixture.service.mux.write();
    let tab = mux.get_tab_mut(&fixture.tab).unwrap();
    tab.agent_session_id = None;
    tab.reported_session_binding_nonce = None;
    tab.backing = TabBacking::ChatBackend {
        plugin_id: PROVIDER.into(),
        session_id: String::new(),
    };
    tab.agent_booting = true;
}

fn fresh_and_assert_loaded(fixture: &RuntimeFixture) {
    let outcome = fixture
        .service
        .agent_restart_observed_with_options(
            &fixture.tab,
            RestartOptions {
                fresh: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(outcome.agent_ready);
    assert!(!outcome.force);
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    assert!(session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire));
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert!(agent_runtime::engine::has_live_bound_session(&tab));
    assert_eq!(tab.agent_runtime_state.as_ref().unwrap()["state"], "loaded");
    assert!(tab.agent_session_id.is_some());
    assert_eq!(
        fixture
            .requests()
            .iter()
            .filter(|request| request["method"] == "resumeThread")
            .count(),
        0
    );
}

#[test]
fn exited_unbound_structured_start_fresh_restarts_without_force_but_not_while_live_or_launching() {
    let mut fixture = RuntimeFixture::prepared(SOURCE, true);
    clear_thread(&fixture);
    drop(fixture._process_ports.take());
    let failed = agent_runtime::process::test_ports::register(&fixture.tab, || {
        agent_runtime::process::test_ports::exited(42)
    });
    assert!(agent_runtime::transport::launch(
        &fixture.service,
        PROVIDER,
        &fixture.tab,
        json!({"systemPrompt":PROMPT,"model":"supplied-model"})
    )
    .is_err());
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
    assert!(!tab.agent_booting);
    assert!(tab.agent_session_id.as_deref().is_none_or(str::is_empty));
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["state"],
        "degraded"
    );
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["failureCode"],
        "process_unavailable"
    );
    assert_eq!(
        crate::agent::live_state::observe_tab_liveness(&fixture.service, &fixture.tab),
        codeterm_types::pty::AgentLiveness::Live
    );
    let snap = TabRestartSnapshot {
        tab_id: tab.id.clone(),
        pty_id: String::new(),
        provider: PROVIDER.into(),
        target_provider: None,
        session_id: tab.agent_session_id.clone(),
        cwd: tab.cwd.clone(),
        auto_approve: false,
        role: None,
        role_profile: None,
        handoff_history: None,
    };
    fixture
        .service
        .require_fresh_restart_allowed(&snap, false)
        .unwrap();
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_booting = true;
        tab.boot_stage = Some(codeterm_types::pty::BootStage::AgentLaunching);
    }
    assert!(fixture
        .service
        .require_fresh_restart_allowed(&snap, false)
        .is_err());
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_booting = false;
        tab.boot_stage = Some(codeterm_types::pty::BootStage::SpawnFailed);
    }
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let (process, peer) =
        crate::async_runtime::block_on(async { agent_runtime::process::test_ports::connected() });
    let process = Arc::new(process);
    *session.process.lock() = Some(process.clone());
    assert!(fixture
        .service
        .require_fresh_restart_allowed(&snap, false)
        .is_err());
    crate::async_runtime::block_on(process.finish()).unwrap();
    drop(peer);
    drop(failed);
    let (changed, events) = tokio::sync::watch::channel(0);
    fixture.request_events = events;
    fixture._process_ports = Some(register_duplex_process(
        &fixture.tab,
        fixture.requests.clone(),
        changed,
        fixture.exits.clone(),
    ));
    fresh_and_assert_loaded(&fixture);
    assert_eq!(
        fixture
            .requests()
            .iter()
            .filter(|request| request["method"] == "openThread")
            .count(),
        1
    );
}

#[test]
fn refused_unbound_start_fresh_restarts_without_force_into_a_loaded_runtime() {
    for retain_adapter in [true, false] {
        let source = SOURCE.replace("module.exports = {", "let refusedStart=false; module.exports = {")
        .replace("runtimeResponse(ctx, op, state, reply) {", r#"runtimeResponse(ctx, op, state, reply) {
            if (op.kind === 'openThread' && !refusedStart) {
                refusedStart=true;
                return {kind:'refused',reason:{code:'provider_refused',message:'opaque initial refusal'},beforeAcceptance:true};
            }"#);
        let fixture = RuntimeFixture::prepared(&source, true);
        clear_thread(&fixture);
        assert!(agent_runtime::transport::launch(
            &fixture.service,
            PROVIDER,
            &fixture.tab,
            json!({"systemPrompt":PROMPT,"model":"supplied-model"})
        )
        .is_err());
        let tab = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .clone();
        assert_eq!(
            tab.agent_runtime_state.as_ref().unwrap()["failureCode"],
            "runtime_start_unbound"
        );
        assert!(agent_runtime::start_failure::for_tab(&tab));
        if !retain_adapter {
            agent_runtime::engine::for_tab(&fixture.tab)
                .unwrap()
                .adapter
                .lock()
                .take();
        }
        fresh_and_assert_loaded(&fixture);
        assert_eq!(
            fixture
                .requests()
                .iter()
                .filter(|request| request["method"] == "openThread")
                .count(),
            2
        );
    }
}

#[test]
fn restored_unbound_start_remints_fresh_restart_authority() {
    let fixture = RuntimeFixture::prepared(SOURCE, true);
    clear_thread(&fixture);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_runtime_state = Some(json!({"state":"degraded","epoch":1,
            "failureCode":"runtime_start_unbound","reason":"Provider refused: ACP session is already bound"}));
        let bytes = serde_json::to_vec(&mux.to_session_snapshot()).unwrap();
        *mux = MultiplexerState::from_session_snapshot(&serde_json::from_slice(&bytes).unwrap());
    }
    assert!(agent_runtime::engine::for_tab(&fixture.tab).is_none());
    assert!(agent_runtime::restore::tab(&fixture.service, &fixture.tab).unwrap());
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["failureCode"],
        "runtime_start_unbound"
    );
    assert!(!agent_runtime::authority::verifies(
        &fixture.service,
        &fixture.tab,
        PROVIDER,
        tab.session_binding_nonce.as_deref().unwrap()
    ));
    fresh_and_assert_loaded(&fixture);
    assert_eq!(
        fixture
            .requests()
            .iter()
            .filter(|request| request["method"] == "openThread")
            .count(),
        1
    );
}

#[test]
fn persisted_degraded_state_from_previous_process_starts_cleanly_while_in_process_refusals_require_explicit_retry(
) {
    // 1. Persisted degraded state from a previous process must never block a working new start.
    {
        let fixture = RuntimeFixture::prepared(SOURCE, true);
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&fixture.tab).unwrap();
            tab.restored_from_snapshot = true;
            tab.boot_stage = Some(codeterm_types::pty::BootStage::SpawnFailed);
            tab.agent_runtime_state = Some(json!({
                "state": "degraded",
                "epoch": 1,
                "failureCode": "provider_refused",
                "reason": "Provider refused: stale previous-process refusal"
            }));
            assert!(crate::service::lazy_restore::automatic_restore_refusal(tab).is_none());
        }
        assert!(agent_runtime::engine::for_tab(&fixture.tab).is_none());
        crate::async_runtime::block_on(agent_runtime::engine::ensure(
            &fixture.service,
            &fixture.tab,
        ))
        .unwrap();
        let tab = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .clone();
        assert_eq!(
            tab.agent_runtime_state.as_ref().unwrap()["state"],
            json!("loaded")
        );
        assert_eq!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::AgentReady)
        );
    }

    // 2. An in-process provider_refused keeps automatic retries blocked until explicit retry/restart.
    for via_runtime_retry in [false, true] {
        let source = SOURCE
            .replace("module.exports = {", "let refusedOnce = false; module.exports = {")
            .replace(
                "runtimeResponse(ctx, op, state, reply) {",
                r#"runtimeResponse(ctx, op, state, reply) {
                    if (op.kind === 'resumeThread' && !refusedOnce) {
                        refusedOnce = true;
                        return {kind:'refused',reason:{code:'provider_refused',message:'opaque install refusal'},beforeAcceptance:true};
                    }"#,
            );
        let fixture = RuntimeFixture::prepared(&source, true);
        agent_runtime::authority::record_spawn_for_test(
            &fixture.service,
            &fixture.tab,
            PROVIDER,
            "own-nonce",
        );
        let retained = |fixture: &RuntimeFixture| {
            let mux = fixture.service.mux.read();
            let state = mux
                .get_tab(&fixture.tab)
                .unwrap()
                .agent_runtime_state
                .clone()
                .unwrap();
            (
                state["state"].clone(),
                state["failureCode"].clone(),
                state["reason"].clone(),
            )
        };
        let clear_cooldown = |fixture: &RuntimeFixture| {
            fixture
                .service
                .ext::<crate::service::agent_restart::RestartTracker>()
                .lock()
                .last_restart
                .remove(&fixture.tab);
        };
        assert!(
            crate::async_runtime::block_on(agent_runtime::engine::ensure(
                &fixture.service,
                &fixture.tab
            ))
            .is_err()
        );
        let first_retained = retained(&fixture);
        assert_eq!(first_retained.0, json!("degraded"));
        assert_eq!(first_retained.1, json!("provider_refused"));
        let requests_after_first = fixture.requests().len();
        for _ in 0..2 {
            assert!(
                crate::async_runtime::block_on(agent_runtime::engine::ensure(
                    &fixture.service,
                    &fixture.tab
                ))
                .is_err()
            );
            assert_eq!(retained(&fixture), first_retained);
        }
        assert_eq!(fixture.requests().len(), requests_after_first);
        clear_cooldown(&fixture);
        if via_runtime_retry {
            let snapshot = crate::async_runtime::block_on(agent_runtime::retry(
                &fixture.service,
                &fixture.tab,
            ))
            .unwrap();
            assert_eq!(snapshot.state, "loaded");
        } else {
            let outcome = fixture
                .service
                .agent_restart_observed_with_options(
                    &fixture.tab,
                    RestartOptions {
                        retry_refused_start: true,
                        ..Default::default()
                    },
                )
                .unwrap();
            assert!(outcome.agent_ready);
            assert_eq!(outcome.session_id.as_deref(), Some("own-thread"));
        }
        let requests = fixture.requests();
        let resumed: Vec<_> = requests
            .iter()
            .filter(|frame| frame["method"] == "resumeThread")
            .collect();
        assert_eq!(resumed.len(), 2);
        assert_eq!(resumed[1]["params"]["threadId"], "own-thread");
        assert!(requests.iter().all(|frame| frame["method"] != "openThread"));
        let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
        assert!(session
            .thread_loaded
            .load(std::sync::atomic::Ordering::Acquire));
        assert_eq!(retained(&fixture).0, json!("loaded"));
    }
}

#[test]
fn unused_thread_replacement_during_restart_succeeds_across_two_restarts() {
    let source = SOURCE
        .replace("module.exports = {", "let opens = 0; module.exports = {")
        .replace(
            "runtimeResponse(ctx, op, state, reply) {",
            r#"runtimeResponse(ctx, op, state, reply) {
                if (op.kind === 'resumeThread') {
                    return {kind:'refused',reason:{code:'thread_not_found',message:'absent unused thread'},beforeAcceptance:false};
                }
                if (op.kind === 'openThread') {
                    opens += 1;
                    return {kind:'complete',result:{kind:'threadLoaded',threadId:'fresh-thread-' + opens,settings:op.settings}};
                }
                if (op.kind === 'readHistory') {
                    return {kind:'complete',result:{kind:'historyPage',threadId:op.threadId,items:[],openItems:[]}};
                }"#,
        );
    let fixture = RuntimeFixture::prepared(&source, true);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.restored_from_snapshot = true;
        tab.boot_stage = Some(codeterm_types::pty::BootStage::SpawnFailed);
        tab.agent_runtime_config.get_or_insert_with(|| json!({}))["unusedThreadId"] =
            json!("own-thread");
        tab.agent_runtime_state = Some(json!({
            "state": "degraded",
            "epoch": 1,
            "failureCode": "provider_refused",
            "reason": "Provider refused: stale previous-process refusal"
        }));
    }
    let clear_cooldown = |fixture: &RuntimeFixture| {
        fixture
            .service
            .ext::<crate::service::agent_restart::RestartTracker>()
            .lock()
            .last_restart
            .remove(&fixture.tab);
    };

    // First restart via runtime/retry: replaces unused own-thread with fresh-thread-1 cleanly (no binding_mismatch).
    let snapshot =
        crate::async_runtime::block_on(agent_runtime::retry(&fixture.service, &fixture.tab))
            .unwrap();
    assert_eq!(snapshot.state, "loaded");
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&fixture.tab).unwrap();
        assert_eq!(tab.agent_session_id.as_deref(), Some("fresh-thread-1"));
        assert_eq!(
            tab.agent_runtime_config.as_ref().unwrap()["unusedThreadId"],
            json!("fresh-thread-1")
        );
        assert_eq!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::AgentReady)
        );
        assert_eq!(
            tab.agent_runtime_state.as_ref().unwrap()["state"],
            json!("loaded")
        );
    }

    // Second non-fresh restart: replaces unused fresh-thread-1 with fresh-thread-2 cleanly.
    clear_cooldown(&fixture);
    let outcome = fixture
        .service
        .agent_restart_observed_with_options(&fixture.tab, RestartOptions::default())
        .unwrap();
    assert!(outcome.agent_ready);
    assert_eq!(outcome.session_id.as_deref(), Some("fresh-thread-2"));
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert_eq!(tab.agent_session_id.as_deref(), Some("fresh-thread-2"));
    assert_eq!(
        tab.agent_runtime_config.as_ref().unwrap()["unusedThreadId"],
        json!("fresh-thread-2")
    );
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["state"],
        json!("loaded")
    );
}

#[test]
fn superseded_restart_never_degrades_a_live_session() {
    let fixture = RuntimeFixture::new();
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    let nonce = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .session_binding_nonce
        .clone()
        .unwrap();
    session.gate.close();
    let attempt = crate::async_runtime::block_on(agent_runtime::restart::restart_with_selection(
        &fixture.service,
        &fixture.tab,
        PROVIDER,
        &nonce,
        None,
        false,
        None,
    ));
    assert!(matches!(
        attempt.session,
        Err(agent_runtime::model::RuntimeFailure::Superseded)
    ));
    assert!(session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire));
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentReady)
    );
    assert_eq!(
        tab.agent_runtime_state.as_ref().unwrap()["state"],
        json!("loaded")
    );
}

#[test]
fn unbound_recovery_requires_exact_unbound_runtime_shape() {
    let fixture = RuntimeFixture::prepared(SOURCE, true);
    clear_thread(&fixture);
    let mut tab = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .clone();
    tab.agent_runtime_state =
        Some(json!({"state":"degraded","failureCode":"runtime_start_unbound"}));
    assert!(agent_runtime::start_failure::for_tab(&tab));
    let valid = tab.clone();
    tab.agent_runtime_state.as_mut().unwrap()["failureCode"] = json!("provider_refused");
    assert!(!agent_runtime::start_failure::for_tab(&tab));
    tab = valid.clone();
    tab.agent_session_id = Some("bound-thread".into());
    assert!(!agent_runtime::start_failure::for_tab(&tab));
    tab = valid.clone();
    tab.reported_session_binding_nonce = tab.session_binding_nonce.clone();
    assert!(!agent_runtime::start_failure::for_tab(&tab));
    tab = valid.clone();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: "foreign".into(),
        session_id: String::new(),
    };
    assert!(!agent_runtime::start_failure::for_tab(&tab));
    tab = valid.clone();
    tab.backing = TabBacking::ChatBackend {
        plugin_id: PROVIDER.into(),
        session_id: "bound-thread".into(),
    };
    assert!(!agent_runtime::start_failure::for_tab(&tab));
    tab = valid.clone();
    tab.session_binding_nonce = None;
    assert!(!agent_runtime::start_failure::for_tab(&tab));
    tab = valid;
    tab.agent_runtime_state = Some(json!({"state":"loaded","failureCode":"runtime_start_unbound"}));
    assert!(!agent_runtime::start_failure::for_tab(&tab));
}

#[test]
fn resume_replay_cannot_replace_the_requested_effort() {
    let source = SOURCE.replace(
        "return {kind:'complete',result};",
        "return {kind:'complete',result,events:op.kind === 'resumeThread' ? [{kind:'controlsConfirmed',threadId:op.threadId,settings:{effort:'old-effort'}}] : []};",
    );
    let fixture = RuntimeFixture::prepared(&source, true);
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&fixture.tab).unwrap();
        tab.agent_runtime_config.as_mut().unwrap()["effort"] = json!("selected-effort");
    }
    fixture.service.ensure_agent_pad(&fixture.tab).unwrap();
    agent_runtime::authority::record_spawn_for_test(
        &fixture.service,
        &fixture.tab,
        PROVIDER,
        "own-nonce",
    );
    let snapshot =
        crate::async_runtime::block_on(agent_runtime::retry(&fixture.service, &fixture.tab))
            .unwrap();
    assert_eq!(snapshot.state, "loaded");
    let session = agent_runtime::engine::for_tab(&fixture.tab).unwrap();
    assert_eq!(
        session.context.lock().settings.effort.as_deref(),
        Some("selected-effort")
    );
    let requests = fixture.requests();
    let resumed: Vec<_> = requests
        .iter()
        .filter(|frame| frame["method"] == "resumeThread")
        .collect();
    assert_eq!(resumed.len(), 1);
    assert_eq!(
        resumed[0]["params"]["settings"]["effort"],
        "selected-effort"
    );
    assert!(requests.iter().all(|frame| frame["method"] != "openThread"));
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .agent_session_id
            .as_deref(),
        Some("own-thread")
    );
}

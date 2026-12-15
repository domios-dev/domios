//! Tests for the PTY spawn/kill commands and restored-snapshot launch input.

#[tokio::test]
async fn protected_frontend_attach_reuses_the_backend_launch_claim() {
    let (mut mux, tab_id) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().protected = true;
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let svc = std::sync::Arc::new(fixture.service.clone());
    let (backend, _) = {
        let gate = svc.pty.lock().spawn_gate();
        codeterm_service_core::pty::manager::build_session(
            gate,
            None,
            None,
            80,
            24,
            Default::default(),
        )
        .map(|built| svc.pty.lock().register_session(None, built))
    }
    .unwrap();
    let claim = svc.pty_ownership.acquire(&tab_id).unwrap();
    let selected = svc.link_pty_with_claim(&claim, &tab_id, backend.clone(), true);
    assert!(selected.linked);
    drop(claim);
    let attached = super::spawn_pty_core(
        &svc,
        None,
        None,
        80,
        24,
        Some("frontend-must-not-exist".into()),
        Some(tab_id.clone()),
    )
    .await
    .unwrap();
    assert_eq!(attached, backend);
    assert_eq!(
        svc.pty_ownership.launch_claim(&tab_id),
        Some(backend.clone())
    );
    assert!(svc
        .pty
        .lock()
        .get_session("frontend-must-not-exist")
        .is_none());
    svc.kill_ptys(&[backend]);
}

#[test]
fn frontend_restore_launch_arms_shared_readiness_with_snapshot_origin() {
    use codeterm_service_core::service::launch_readiness::test_support;
    use codeterm_service_core::service::launch_test_support::FakeRegisteredLaunch;
    use codeterm_service_core::service::{AgentLaunchOrigin, RestoredFreshLaunchInput};

    let (mut mux, tab_id) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.pty_id = Some("frontend-restore-fake-pty".into());
    tab.agent_type = Some("fixture-provider".into());
    tab.restored_from_snapshot = true;
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let input = RestoredFreshLaunchInput {
        params: Default::default(),
        launch_parameters: Default::default(),
        launch_task: None,
    };
    assert!(test_support::snapshot(&tab_id).is_none());
    let launch = super::dispatch_restored_snapshot_launch_with(
        &fixture.service,
        &tab_id,
        "fixture-provider",
        &input,
        |origin| {
            FakeRegisteredLaunch::register(
                &fixture.service,
                &tab_id,
                "frontend-restore-fake-pty",
                origin,
            )
            .unwrap()
        },
    );
    let armed = test_support::snapshot(&tab_id).unwrap();
    assert_eq!(armed.attempt, launch.attempt());
    assert_eq!(armed.origin, Some(AgentLaunchOrigin::RestoredSnapshot));
    assert_eq!(armed.registrations, 1);
    assert!(!armed.acknowledged);
    assert!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .restorable_launch
            .captured
    );
    assert!(test_support::acknowledge(&launch.attempt()));
    assert!(test_support::consume_acknowledgement(&launch.attempt()));
    assert!(!test_support::consume_acknowledgement(&launch.attempt()));
    assert!(test_support::snapshot(&tab_id).is_none());
}

mod restored_fresh_launch_tests {
    use super::super::restored_fresh_launch_input;

    const HISTORICAL_TASK: &str = "historical assigned task";
    const RESTORED_INSTRUCTIONS: &str = "opaque-restored-instructions-61d9";

    fn worker_params(
        provider: &str,
        historical_task: Option<&str>,
    ) -> codeterm_service_core::service::SpawnAgentParams {
        codeterm_service_core::service::SpawnAgentParams {
            agent: Some(provider.into()),
            cwd: Some("fixture-cwd".into()),
            model: Some("fixture-model".into()),
            role: Some("Worker".into()),
            role_profile: Some("fixture-profile".into()),
            task: historical_task.map(str::to_string),
            system_prompt: Some(RESTORED_INSTRUCTIONS.into()),
            ..Default::default()
        }
    }

    #[test]
    fn restored_fresh_launch_preserves_saved_parameters_without_starter_turn() {
        let registry = codeterm_service_core::agent::registry::AgentRegistry::new();
        registry.register_provider(Box::new(
            codeterm_service_core::agent::test_provider::MockProvider::new("fixture-provider")
                .with_session_config_delivery(),
        ));
        for historical_task in [Some(HISTORICAL_TASK), None] {
            let input = restored_fresh_launch_input(
                &registry,
                worker_params("fixture-provider", historical_task),
                codeterm_service_core::multiplexer::types::RestorableLaunchParameters {
                    context_files: None,
                    context_skills: None,
                    worker_restart: None,
                    captured: true,
                    identity_instructions: Some(RESTORED_INSTRUCTIONS.into()),
                    ..Default::default()
                },
            );

            assert_eq!(input.params.task, None);
            assert_eq!(input.params.role.as_deref(), Some("Worker"));
            assert_eq!(
                input.params.role_profile.as_deref(),
                Some("fixture-profile")
            );
            assert_eq!(input.params.cwd.as_deref(), Some("fixture-cwd"));
            assert_eq!(input.params.model.as_deref(), Some("fixture-model"));
            assert_eq!(
                input.params.starter_prompt,
                codeterm_service_core::agent::provider::StarterPrompt::NoStarter
            );
            assert_eq!(input.launch_task.as_deref(), Some(RESTORED_INSTRUCTIONS));
            assert!(!input
                .launch_task
                .as_deref()
                .unwrap()
                .contains(HISTORICAL_TASK));
        }
    }

    #[test]
    fn restored_fresh_launch_command_carries_the_supplied_instruction() {
        let (mux, tab_id) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
        let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
        let registry = &*fixture.service.agent_registry;
        registry.register_provider(Box::new(
            codeterm_service_core::plugin::agent_claude::ClaudeProvider::new(),
        ));

        for historical_task in [Some(HISTORICAL_TASK), None] {
            let input = restored_fresh_launch_input(
                registry,
                worker_params("claude", historical_task),
                codeterm_service_core::multiplexer::types::RestorableLaunchParameters {
                    context_files: None,
                    context_skills: None,
                    worker_restart: None,
                    captured: true,
                    identity_instructions: Some(RESTORED_INSTRUCTIONS.into()),
                    ..Default::default()
                },
            );
            let command = input
                .command(&fixture.service, &tab_id)
                .expect("restored launch command succeeds")
                .expect("restored launch command");

            assert_eq!(command.matches("--append-system-prompt-file").count(), 1);
            let path = command
                .rsplit_once("--append-system-prompt-file ")
                .expect("declared flag carries a path")
                .1
                .trim()
                .trim_matches(['\'', '"']);
            let delivered = std::fs::read_to_string(path).expect("prompt file the command names");
            let delivered = delivered.strip_prefix('\u{feff}').unwrap_or(&delivered);
            assert!(delivered.starts_with(RESTORED_INSTRUCTIONS));
            assert_eq!(delivered.matches(RESTORED_INSTRUCTIONS).count(), 1);
            let rule = codeterm_service_core::plugin::agent_claude::launch_prompt_rule().unwrap();
            assert_eq!(delivered.matches(rule.as_str()).count(), 1);
            assert!(!delivered.contains(HISTORICAL_TASK));
            assert!(command.contains("--model "));
        }
    }

    #[test]
    fn restored_fresh_launch_passes_a_minted_marker_and_resume_passes_none() {
        use codeterm_service_core::service::registered_launch_marker;

        let (mut mux, fresh_tab_id) =
            codeterm_service_core::multiplexer::state::MultiplexerState::new();
        let workspace_id = mux.list_workspaces()[0].id.clone();
        let resume_tab_id = mux.create_tab(&workspace_id).unwrap();
        let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
        let registry = &*fixture.service.agent_registry;
        registry.register_provider(Box::new(
            codeterm_service_core::agent::test_provider::MockProvider::new("restored-marked"),
        ));

        let fresh = restored_fresh_launch_input(
            registry,
            worker_params("restored-marked", None),
            codeterm_service_core::multiplexer::types::RestorableLaunchParameters::default(),
        )
        .command(&fixture.service, &fresh_tab_id)
        .expect("restored fresh launch command succeeds")
        .expect("restored fresh launch command");
        let marker = registered_launch_marker(&fresh_tab_id)
            .expect("restored fresh launch registers its launch marker");
        assert!(!marker.is_empty());
        assert!(fresh.ends_with(&format!(" --launch-marker {marker}")));

        let mut resume_params = worker_params("restored-marked", None);
        resume_params.resume_session_id = Some("session-restored".into());
        let resumed = restored_fresh_launch_input(
            registry,
            resume_params,
            codeterm_service_core::multiplexer::types::RestorableLaunchParameters::default(),
        )
        .command(&fixture.service, &resume_tab_id)
        .expect("restored resume command succeeds")
        .expect("restored resume command");
        assert!(!resumed.contains("--launch-marker"));
        assert_eq!(
            registered_launch_marker(&resume_tab_id).as_deref(),
            Some("session-restored")
        );
    }
}

mod spawn_pty_restore_tests {
    use std::sync::Arc;

    use super::super::spawn_pty_core;
    use codeterm_service_core::agent::test_provider::MockProvider;
    use codeterm_service_core::multiplexer::state::MultiplexerState;
    use codeterm_service_core::multiplexer::types::RestorableLaunchParameters;
    use codeterm_service_core::service::test_fixture::ServiceFixture;

    const PROVIDER: &str = "restore-record";
    const SESSION: &str = "restore-record-session";
    const INSTRUCTIONS: &str = "opaque-restore-system-input-c531";

    fn restored_fixture() -> (
        ServiceFixture,
        String,
        Arc<parking_lot::Mutex<Vec<codeterm_service_core::agent::provider::AgentResumeParams>>>,
    ) {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(PROVIDER.into());
        tab.agent_session_id = Some(SESSION.into());
        tab.restored_from_snapshot = true;
        tab.protected = false;
        tab.pty_id = Some("restore-pty-not-yet-materialized".into());
        tab.boot_stage = Some(codeterm_service_core::service::boot_stage::BootStage::SpawnFailed);

        let fixture = ServiceFixture::new(mux);
        fixture.set_agent_full_access(true);
        use_fixture_dir_as_tab_cwd(&fixture, &tab_id);
        let resume_context = Arc::new(parking_lot::Mutex::new(Vec::new()));
        fixture.service.agent_registry.register_provider(Box::new(
            MockProvider::with_session(PROVIDER, SESSION)
                .with_session_config_delivery()
                .with_resume_context_log(resume_context.clone()),
        ));
        (fixture, tab_id, resume_context)
    }

    /// A restored launch refuses a cwd that is not a directory, so the fixture's
    /// own directory stands in for the saved project.
    fn use_fixture_dir_as_tab_cwd(fixture: &ServiceFixture, tab_id: &str) {
        fixture.service.mux.write().get_tab_mut(tab_id).unwrap().cwd =
            Some(fixture.temp.path().display().to_string());
    }

    #[tokio::test]
    async fn spawn_pty_core_restore_branch_builds_record_and_selects_first_turn_readiness() {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(PROVIDER.into());
        tab.agent_session_id = Some(SESSION.into());
        tab.restored_from_snapshot = true;
        tab.restorable_launch = RestorableLaunchParameters {
            execution_mode: None,
            execution_sandbox: None,
            failed_provider: None,
            exited_chat_binding: None,
            structured_runtime_mode: None,
            context_files: None,
            context_skills: None,
            worker_restart: None,
            captured: true,
            requested_model: Some("gpt-6-luna".into()),
            model: Some("gpt-6-luna".into()),
            requested_reasoning_effort: Some("xhigh".into()),
            resolved_reasoning_effort: Some("xhigh".into()),
            args: Some(vec!["--opaque-launch-arg".into(), "restored-value".into()]),
            agent_name: Some("restored-agent-name".into()),
            identity_instructions: Some(INSTRUCTIONS.into()),
            permission_bypass_requested: false,
            runtime_launch_options: None,
            ..Default::default()
        };

        let fixture = ServiceFixture::new(mux);
        use_fixture_dir_as_tab_cwd(&fixture, &tab_id);
        let resume_context = Arc::new(parking_lot::Mutex::new(Vec::new()));
        fixture.service.agent_registry.register_provider(Box::new(
            MockProvider::with_session(PROVIDER, SESSION)
                .with_session_config_delivery()
                .with_session_starts_on_first_user_turn()
                .with_models(vec![codeterm_service_core::agent::provider::ModelInfo {
                    id: "gpt-6-luna".into(),
                    display_name: "gpt-6-luna".into(),
                    reasoning_efforts: Some(vec![
                        codeterm_service_core::agent::provider::ReasoningEffortInfo {
                            id: "xhigh".into(),
                            display_name: "xhigh".into(),
                            description: None,
                        },
                    ]),
                    ..Default::default()
                }])
                .with_resume_context_log(resume_context.clone()),
        ));

        let service = Arc::new(fixture.service.clone());
        let pty_id = spawn_pty_core(&service, None, None, 80, 24, None, Some(tab_id.clone()))
            .await
            .expect("restore PTY spawn succeeds");
        let built = resume_context
            .lock()
            .first()
            .cloned()
            .expect("spawn_pty_core reaches the contextual resume builder");

        assert_eq!(built.session_id, SESSION);
        assert_eq!(built.agent_name.as_deref(), Some("restored-agent-name"));
        assert_eq!(built.system_prompt.as_deref(), Some(INSTRUCTIONS));
        assert!(built.instance_id.is_some());
        assert_eq!(
            built.args,
            vec![
                "--opaque-launch-arg".to_string(),
                "restored-value".to_string(),
                "--model".to_string(),
                "gpt-6-luna".to_string(),
                "--effort".to_string(),
                "xhigh".to_string(),
            ]
        );
        assert!(!built.skip_permissions);

        let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
        assert_eq!(tab.agent_requested_model.as_deref(), Some("gpt-6-luna"));
        assert_eq!(
            tab.agent_provider_resolved_model.as_deref(),
            Some("gpt-6-luna")
        );
        assert_eq!(
            tab.reasoning_effort_identity.resolved.as_deref(),
            Some("xhigh")
        );
        assert!(!tab.auto_approve);
        assert!(
            !codeterm_service_core::service::launch_waits_for_first_turn_binding(
                &fixture.service,
                &tab_id,
                PROVIDER,
                true,
                codeterm_service_core::service::AgentLaunchOrigin::RestoredSnapshot,
            )
        );

        let mut pty = fixture.service.pty.lock();
        pty.kill(&pty_id).expect("test PTY cleanup");
    }

    #[tokio::test]
    async fn restored_agent_relaunches_once_when_ensure_pty_activates_first() {
        let (fixture, tab_id, resume_context) = restored_fixture();
        assert_eq!(
            codeterm_service_core::agent::live_state::observe_tab_liveness(
                &fixture.service,
                &tab_id
            ),
            codeterm_types::pty::AgentLiveness::Absent
        );
        assert!(!fixture
            .service
            .reconcile_tab_restored_without_agent(&tab_id));
        fixture
            .service
            .ensure_tab_pty_for_send(&tab_id)
            .expect("backend materialization activates and resumes the restored tab");
        assert_eq!(resume_context.lock().len(), 1);

        let pty_id = spawn_pty_core(
            &Arc::new(fixture.service.clone()),
            None,
            None,
            80,
            24,
            None,
            Some(tab_id.clone()),
        )
        .await
        .expect("frontend attach reuses the activated PTY");

        assert_eq!(resume_context.lock().len(), 1);
        let mut pty = fixture.service.pty.lock();
        pty.kill(&pty_id).expect("test PTY cleanup");
    }

    #[tokio::test]
    async fn unobserved_liveness_then_ensure_pty_activation_schedules_restore_relaunch() {
        let (fixture, tab_id, resume_context) = restored_fixture();
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.pty_id = None;
            tab.boot_stage = None;
        }
        assert_eq!(
            codeterm_service_core::agent::live_state::observe_tab_liveness(
                &fixture.service,
                &tab_id
            ),
            codeterm_types::pty::AgentLiveness::Unobserved
        );

        fixture
            .service
            .ensure_tab_pty_for_send(&tab_id)
            .expect("ensure-pty activates and materializes the restored agent");

        assert_eq!(resume_context.lock().len(), 1);
        let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
        assert!(!tab.restored_from_snapshot);
        let mut pty = fixture.service.pty.lock();
        pty.kill(tab.pty_id.as_deref().unwrap())
            .expect("test PTY cleanup");
    }

    #[tokio::test]
    async fn restored_agent_relaunches_once_when_frontend_attaches_first() {
        let (fixture, tab_id, resume_context) = restored_fixture();
        let backend_pty_id = "backend-materialized-restored-pty";
        {
            let gate = fixture.service.pty.lock().spawn_gate();
            codeterm_service_core::pty::manager::build_session(
                gate,
                None,
                None,
                80,
                24,
                Default::default(),
            )
            .map(|built| {
                fixture
                    .service
                    .pty
                    .lock()
                    .register_session(Some(backend_pty_id.into()), built)
            })
        }
        .expect("backend materialization creates a live PTY");
        {
            let mut mux = fixture.service.mux.write();
            mux.link_pty(&tab_id, backend_pty_id.into());
        }
        let service = Arc::new(fixture.service.clone());
        let pty_id = spawn_pty_core(&service, None, None, 80, 24, None, Some(tab_id.clone()))
            .await
            .expect("frontend materialization activates and resumes the restored tab");
        assert_eq!(resume_context.lock().len(), 1);
        assert_eq!(pty_id, backend_pty_id);

        fixture
            .service
            .ensure_tab_pty_for_send(&tab_id)
            .expect("backend materialization reuses the frontend PTY");

        assert_eq!(resume_context.lock().len(), 1);
        let mut pty = fixture.service.pty.lock();
        pty.kill(&pty_id).expect("test PTY cleanup");
    }

    #[tokio::test]
    async fn spawn_pty_live_restored_reuse_returns_after_materialization() {
        let (fixture, tab_id, resume_context) = restored_fixture();
        let pty_guard = fixture.bind_test_pty_session(&tab_id, SESSION, "restored-reuse-nonce");
        let backend = fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .pty_id
            .clone()
            .unwrap();
        let service = Arc::new(fixture.service.clone());
        let target = tab_id.clone();
        let (completed_tx, completed_rx) = tokio::sync::oneshot::channel();
        let operation = tokio::spawn(async move {
            let result = spawn_pty_core(&service, None, None, 80, 24, None, Some(target)).await;
            completed_tx.send(result).unwrap();
        });
        assert_eq!(completed_rx.await.unwrap().unwrap(), backend);
        operation.await.unwrap();
        assert_eq!(resume_context.lock().len(), 1);
        let restored = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
        assert!(!restored.restored_from_snapshot);
        assert_eq!(restored.pty_id.as_deref(), Some(backend.as_str()));
        drop(pty_guard);
    }

    #[tokio::test]
    async fn manual_restart_claim_prevents_frontend_remount_restore_launch() {
        let (fixture, tab_id, resume_context) = restored_fixture();
        let pty_id = "manual-restart-restored-pty";
        {
            let gate = fixture.service.pty.lock().spawn_gate();
            codeterm_service_core::pty::manager::build_session(
                gate,
                None,
                None,
                80,
                24,
                Default::default(),
            )
            .map(|built| {
                fixture
                    .service
                    .pty
                    .lock()
                    .register_session(Some(pty_id.into()), built)
            })
        }
        .expect("manual restart owns a live PTY");
        {
            let mut mux = fixture.service.mux.write();
            mux.link_pty(&tab_id, pty_id.into());
        }
        codeterm_service_core::service::mark_tab_agent_launch_started(
            &fixture.service.mux,
            &tab_id,
        );

        let attached = spawn_pty_core(
            &Arc::new(fixture.service.clone()),
            None,
            None,
            80,
            24,
            None,
            Some(tab_id.clone()),
        )
        .await
        .expect("frontend remount reuses the manual-restart PTY");

        assert_eq!(attached, pty_id);
        assert!(resume_context.lock().is_empty());
        let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
        assert!(!tab.restored_from_snapshot);
        assert!(tab.agent_booting);
        let mut pty = fixture.service.pty.lock();
        pty.kill(pty_id).expect("test PTY cleanup");
    }

    #[tokio::test]
    async fn frontend_attach_keeps_live_pty_when_restore_materialization_fails() {
        use codeterm_service_core::service::{LinkOutcome, PtyOwnership};
        let ownership = PtyOwnership::default();
        let claim = ownership
            .acquire_async("failed-restore-attach".into())
            .await
            .unwrap();
        let linked = Arc::new(parking_lot::Mutex::new(None::<String>));
        let link_state = linked.clone();
        let materialized = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let attempted = materialized.clone();
        let attached = super::super::reuse_live_pty_with_claim(
            claim,
            "live-pty".into(),
            true,
            move |claim, existing| {
                claim.settle(
                    existing,
                    false,
                    |id| id == "live-pty",
                    |id| LinkOutcome::Linked(link_state.lock().replace(id.into())),
                    |_| panic!("restore failure must preserve the live PTY"),
                    |_| {},
                )
            },
            move |_| {
                attempted.store(true, std::sync::atomic::Ordering::Release);
                Err("injected restore materialization failure".into())
            },
        )
        .await
        .unwrap();
        assert!(materialized.load(std::sync::atomic::Ordering::Acquire));
        assert_eq!(attached, "live-pty");
        assert_eq!(linked.lock().as_deref(), Some("live-pty"));
        assert_eq!(
            ownership
                .acquire_async("failed-restore-attach".into())
                .await
                .unwrap()
                .tab_id(),
            "failed-restore-attach"
        );
    }
}

mod restored_scrollback_tests {
    use codeterm_service_core::multiplexer::state::MultiplexerState;
    use codeterm_service_core::service::test_fixture::ServiceFixture;
    use std::sync::Arc;

    #[tokio::test]
    async fn frontend_first_spawn_seeds_history_before_reader_start() {
        let (mut mux, tab_id) = MultiplexerState::new();
        let tail = b"restored frontend spawn history\r\n";
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.scrollback_seed_pending = true;
        tab.pending_scrollback_tail = Some(Arc::from(tail.to_vec()));
        let fixture = ServiceFixture::new(mux);
        let service = Arc::new(fixture.service.clone());

        let pty_id = crate::commands::pty::spawn_pty_core(
            &service,
            None,
            None,
            80,
            24,
            None,
            Some(tab_id.clone()),
        )
        .await
        .expect("frontend spawn should materialize the restored PTY");

        let buffer = service.output_buf.lock();
        assert!(buffer.copy_full(&pty_id).unwrap().starts_with(tail));
        assert_eq!(
            buffer.read_since(&pty_id, 0).0.get(..tail.len()),
            Some(tail.as_slice())
        );
        drop(buffer);
        service.kill_ptys(&[pty_id]);
    }
}

#[tokio::test]
async fn live_restored_reuse_transfers_its_claim_and_completes_on_materialization() {
    use codeterm_service_core::service::{LinkOutcome, OwnershipEvent, PtyOwnership};
    use std::sync::{Arc, Mutex};

    let ownership = PtyOwnership::default();
    ownership.set_test_observer(Arc::new(|_, event| {
        if event == OwnershipEvent::AwaitingActivation {
            panic!("the reuse operation reacquired its activation permit");
        }
    }));
    let claim = ownership
        .acquire_async("restored-reuse".into())
        .await
        .unwrap();
    let linked = Arc::new(Mutex::new(None::<String>));
    let link_state = linked.clone();
    let (materialized_tx, materialized_rx) = tokio::sync::oneshot::channel();
    let (completed_tx, completed_rx) = tokio::sync::oneshot::channel();
    let operation = tokio::spawn(async move {
        let result = super::reuse_live_pty_with_claim(
            claim,
            "live-pty".into(),
            true,
            move |claim, existing| {
                claim.settle(
                    existing,
                    false,
                    |id| id == "live-pty",
                    |id| LinkOutcome::Linked(link_state.lock().unwrap().replace(id.into())),
                    |_| panic!("the live PTY must remain owned"),
                    |_| {},
                )
            },
            move |claim| {
                assert_eq!(claim.tab_id(), "restored-reuse");
                materialized_tx.send(()).unwrap();
                Ok(())
            },
        )
        .await;
        completed_tx.send(result).unwrap();
    });
    materialized_rx.await.unwrap();
    assert_eq!(completed_rx.await.unwrap().unwrap(), "live-pty");
    operation.await.unwrap();
    assert_eq!(linked.lock().unwrap().as_deref(), Some("live-pty"));
    let next_claim = ownership
        .acquire_async("restored-reuse".into())
        .await
        .unwrap();
    assert_eq!(next_claim.tab_id(), "restored-reuse");
}

#[tokio::test]
async fn locked_restored_tab_spawn_refuses_before_process_or_launch_claim() {
    let (mut mux, tab) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&tab).unwrap();
    for _ in 0..35 {
        mux.create_tab(&workspace).unwrap();
    }
    let tab = mux.locks().agent_tabs.iter().next().unwrap().to_owned();
    mux.get_tab_mut(&tab).unwrap().restored_from_snapshot = true;
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let svc = std::sync::Arc::new(fixture.service.clone());
    let result = super::spawn_pty_core(
        &svc,
        Some("must-not-run".into()),
        None,
        80,
        24,
        Some("refused-pty".into()),
        Some(tab.clone()),
    )
    .await;
    assert!(result.unwrap_err().starts_with("plan_limit_locked: "));
    assert!(svc.pty.lock().get_session("refused-pty").is_none());
    assert!(svc.pty_ownership.launch_claim(&tab).is_none());
    assert!(svc.mux.read().get_tab(&tab).unwrap().pty_id.is_none());
}

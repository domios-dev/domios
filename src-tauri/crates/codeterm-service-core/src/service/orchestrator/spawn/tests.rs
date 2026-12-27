use super::*;

mod neighbor_authority;

#[test]
fn remote_task_binding_matches_startup_identity_without_local_supervisor() {
    let remote = crate::service::RemoteTaskBinding {
        plan_id: "plan-remote".into(),
        task_id: "task-remote".into(),
        attempt_id: "attempt-remote".into(),
        origin_peer_id: "origin-peer".into(),
    };
    let identity = crate::service::startup_lease::StartupTaskIdentity {
        plan_id: "plan-remote".into(),
        task_id: "task-remote".into(),
        attempt_id: "attempt-remote".into(),
    };
    assert!(remote_task_binding_matches(Some(&remote), Some(&identity)));
    let mut mismatched = identity;
    mismatched.attempt_id = "attempt-other".into();
    assert!(!remote_task_binding_matches(
        Some(&remote),
        Some(&mismatched)
    ));
    assert!(!remote_task_binding_matches(Some(&remote), None));
}

#[test]
fn tab_spawn_spec_carries_matching_remote_binding_to_the_startup_gate() {
    let spec_for = |attempt: &str| {
        let params = crate::service::SpawnAgentParams {
            agent: Some("codex".into()),
            task_launch_authority: Some(crate::service::TaskLaunchAuthority {
                plan_id: "plan-remote".into(),
                task_id: "task-remote".into(),
                attempt_id: attempt.into(),
                lane_base: None,
            }),
            remote_task_binding: Some(crate::service::RemoteTaskBinding {
                plan_id: "plan-remote".into(),
                task_id: "task-remote".into(),
                attempt_id: "attempt-remote".into(),
                origin_peer_id: "origin-peer".into(),
            }),
            ..Default::default()
        };
        match crate::service::spawn::SpawnTabSpec::from_agent_params(params).command {
            crate::service::spawn::TabCommand::Agent(agent) => agent.remote_task_bound,
            _ => panic!("agent spawn spec"),
        }
    };
    assert!(spec_for("attempt-remote"));
    assert!(!spec_for("attempt-other"));
}

#[test]
fn sync_spawn_persists_restorable_launch_parameters() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace_id = mux.create_workspace("sync restore capture".into(), None).id;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("sync-restorable")
            .with_launch_binary(crate::agent::test_provider::test_shell_binary()),
    ));

    let result = fixture
        .service
        .spawn_agent_sync(SpawnAgentParams {
            agent: Some("sync-restorable".into()),
            agent_name: Some("sync-restorable-name".into()),
            args: Some(vec!["--preserved-launch-arg".into()]),
            workspace_id: Some(workspace_id),
            ..Default::default()
        })
        .unwrap();

    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&result.tab_id).unwrap();
        assert!(tab.restorable_launch.captured);
        assert_eq!(
            tab.restorable_launch.args,
            Some(vec!["--preserved-launch-arg".into()])
        );
        assert_eq!(
            tab.restorable_launch.agent_name.as_deref(),
            Some("sync-restorable-name")
        );
        assert_eq!(
            tab.restorable_launch.permission_bypass_requested,
            tab.auto_approve
        );
    }
    fixture.service.close_tab(&result.tab_id).unwrap();
}

#[test]
fn activated_spawn_highlights_without_moving_the_last_selection() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace_id = mux.create_workspace("spawn highlight".into(), None).id;
    let selected = mux.create_tab(&workspace_id).unwrap();
    mux.set_active_tab(&workspace_id, &selected).unwrap();
    mux.set_focused_tab(&selected).unwrap();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("spawn-highlight")
            .with_launch_binary(crate::agent::test_provider::test_shell_binary()),
    ));
    let params = SpawnAgentParams {
        agent: Some("spawn-highlight".into()),
        workspace_id: Some(workspace_id.clone()),
        activate: Some(true),
        ..Default::default()
    };
    let spawned = [
        fixture
            .service
            .spawn_agent_sync(params.clone())
            .unwrap()
            .tab_id,
        fixture
            .service
            .spawn_visible_agent_impl(
                crate::service::spawn::SpawnTabSpec::from_agent_params(params),
                None,
            )
            .unwrap()
            .tab_id,
    ];
    {
        let mux = fixture.service.mux.read();
        let workspace = mux.get_workspace(&workspace_id).unwrap();
        assert_eq!(workspace.active_tab_id.as_deref(), Some(selected.as_str()));
        assert_eq!(mux.get_focused_tab_id(), Some(selected.as_str()));
        for tab_id in &spawned {
            assert!(mux.get_tab(tab_id).unwrap().focus_requested);
        }
    }
    for tab_id in spawned {
        fixture.service.close_tab(&tab_id).unwrap();
    }
}

#[test]
fn sync_planner_spawn_resolves_plan_owner_before_provisioning() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let mut plan = crate::plan::Plan::new(
        "parent resolution fixture".into(),
        fixture.temp.path().display().to_string(),
        crate::plan::OrchestratorRef::from_tab("absent-owner-fixture"),
    );
    fixture.service.plan_store.save(&mut plan, 1).unwrap();
    let before = fixture.service.mux.read().all_tabs().count();
    let result = fixture.service.spawn_agent_sync(SpawnAgentParams {
        role: Some("Planner".into()),
        plan_id: Some(plan.id.clone()),
        ..Default::default()
    });
    let Err(error) = result else {
        panic!("a missing Plan owner must refuse before spawn");
    };
    assert!(error.contains(&plan.id));
    assert!(error.contains("absent-owner-fixture"));
    assert_eq!(fixture.service.mux.read().all_tabs().count(), before);
}

#[test]
fn task_specific_empty_provider_command_is_refused_before_task_binding_and_cleans_tab() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace_id = mux.create_workspace("spawn rollback".into(), None).id;
    let parent_tab_id = mux.create_tab(&workspace_id).unwrap();
    let tab_id = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&parent_tab_id).unwrap().agent_type = Some("supervisor".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_empty_launch_command_when_task_present(
            "task-sensitive-empty-launch",
        )
        .with_launch_binary(crate::agent::test_provider::test_shell_binary()),
    ));
    fixture
        .service
        .require_agent_provider_ready("task-sensitive-empty-launch")
        .expect("provider preflight without a task succeeds");
    let mut plan = fixture
        .service
        .plan_store
        .create_plan_for_team(
            "empty provider launch".into(),
            fixture.temp.path().display().to_string(),
            crate::plan::OrchestratorRef::from_tab(&parent_tab_id),
            "team-empty-launch".into(),
            vec![],
            1,
        )
        .unwrap();
    plan.mode = crate::plan::PlanMode::Approved;
    fixture.service.plan_store.save(&mut plan, 2).unwrap();
    let task_id = fixture
        .service
        .plan_store
        .add_task(
            &plan.id,
            crate::service::plan::NewTask {
                name: "empty-launch".into(),
                handle: Some("empty-launch".into()),
                body: "Refuse a provider that cannot build a task launch.".into(),
                acceptance_criteria: vec!["No task attempt is bound.".into()],
                ..Default::default()
            },
            3,
        )
        .unwrap();
    crate::service::plan::plan_skills::create_plan_skill(
        &fixture.service.plan_store,
        &plan.id,
        crate::service::plan::plan_skills::NewPlanSkill {
            slug: "launch-order-contract".into(),
            title: Some("Launch Order Contract".into()),
            area: Some("testing".into()),
            check: None,
            rationale: Some("verify task binding follows launch validation".into()),
        },
    )
    .unwrap();
    let manifest = crate::service::plan::plan_skills::plan_skill_manifest(
        &fixture.service.plan_store,
        &plan.id,
    )
    .unwrap();
    fixture.service.ensure_agent_pad(&tab_id).unwrap();
    fixture
        .service
        .register_agent_startup_supervision(&parent_tab_id, &tab_id, "Worker");
    assert!(fixture.service.has_agent_startup_supervision(&tab_id));

    let launch_authority = crate::service::TaskLaunchAuthority {
        plan_id: plan.id.clone(),
        task_id: task_id.clone(),
        attempt_id: crate::plan::ids::short_id("attempt"),
        lane_base: None,
    };
    let params = SpawnAgentParams {
        agent: Some("task-sensitive-empty-launch".into()),
        task: Some("assigned work".into()),
        role: Some("Worker".into()),
        parent_tab_id: Some(parent_tab_id),
        workspace_id: Some(workspace_id),
        existing_tab_id: Some(tab_id.clone()),
        plan_id: Some(plan.id.clone()),
        plan_task: Some("empty-launch".into()),
        execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
        task_launch_authority: Some(launch_authority),
        plan_skill_manifest: Some(manifest),
        provider_reserve_pct: None,
        ..Default::default()
    };
    let error = build_or_refuse_orchestrated_launch_command(
        &fixture.service,
        &tab_id,
        "task-sensitive-empty-launch",
        &params,
        params.task.as_deref(),
        None,
    )
    .unwrap_err();
    assert!(
        error.contains("did not resolve a launch command"),
        "{error}"
    );
    assert!(fixture.service.mux.read().get_tab(&tab_id).is_some());
    fixture.service.rollback_failed_agent_spawn(&tab_id, &error);
    let mux = fixture.service.mux.read();
    assert!(mux.get_tab(&tab_id).is_none());
    assert_eq!(mux.all_tabs().count(), 1);
    drop(mux);
    assert_eq!(
        crate::service::launch_session_detection::registered_launch_marker(&tab_id),
        None
    );
    assert!(!fixture.service.has_agent_startup_supervision(&tab_id));
    assert!(crate::service::agent_pad::AgentPad::open(&crate::paths::data_dir(), &tab_id).is_err());

    let stored_plan = fixture.service.plan_store.get(&plan.id).unwrap();
    let task = stored_plan
        .tasks
        .iter()
        .find(|task| task.id == task_id)
        .unwrap();
    assert_eq!(task.status, crate::plan::TaskStatus::Pending);
    assert!(task.assigned_tab_id.is_none());
    assert!(task.execution_attempts.is_empty());
}

#[test]
fn task_binding_precondition_failure_rolls_back_provisional_tab() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace_id = mux.create_workspace("binding rollback".into(), None).id;
    let parent_tab_id = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&parent_tab_id).unwrap().agent_type = Some("supervisor".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let mut plan = fixture
        .service
        .plan_store
        .create_plan_for_team(
            "binding preconditions".into(),
            fixture.temp.path().display().to_string(),
            crate::plan::OrchestratorRef::from_tab(&parent_tab_id),
            "team-binding-preconditions".into(),
            vec![],
            1,
        )
        .unwrap();
    plan.mode = crate::plan::PlanMode::Approved;
    fixture.service.plan_store.save(&mut plan, 2).unwrap();
    let task_id = fixture
        .service
        .plan_store
        .add_task(
            &plan.id,
            crate::service::plan::NewTask {
                name: "binding-preconditions".into(),
                handle: Some("binding-preconditions".into()),
                ..Default::default()
            },
            3,
        )
        .unwrap();
    let manifest = crate::service::plan::plan_skills::plan_skill_manifest(
        &fixture.service.plan_store,
        &plan.id,
    )
    .unwrap();

    for missing in [
        "execution_intent",
        "launch_authority",
        "plan_skill_manifest",
    ] {
        let tab_id = fixture
            .service
            .mux
            .write()
            .create_tab(&workspace_id)
            .unwrap();
        fixture.service.ensure_agent_pad(&tab_id).unwrap();
        fixture
            .service
            .register_agent_startup_supervision(&parent_tab_id, &tab_id, "Worker");
        let mut launch = crate::agent::provider::AgentLaunchParams::default();
        crate::service::launch_session_detection::mark_fresh_launch(&tab_id, &mut launch);
        let mut params = SpawnAgentParams {
            agent: Some("task-sensitive-bind-failure".into()),
            role: Some("Worker".into()),
            plan_id: Some(plan.id.clone()),
            plan_task: Some("binding-preconditions".into()),
            execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
            task_launch_authority: Some(crate::service::TaskLaunchAuthority {
                plan_id: plan.id.clone(),
                task_id: task_id.clone(),
                attempt_id: crate::plan::ids::short_id("attempt"),
                lane_base: None,
            }),
            plan_skill_manifest: Some(manifest.clone()),
            ..Default::default()
        };
        match missing {
            "execution_intent" => params.execution_intent = None,
            "launch_authority" => params.task_launch_authority = None,
            "plan_skill_manifest" => params.plan_skill_manifest = None,
            _ => unreachable!(),
        }

        let error = fixture
            .service
            .bind_worker_plan_task_or_rollback_tab(&params, &tab_id)
            .unwrap_err();

        assert!(error.contains("plan-task spawn"), "{error}");
        assert!(fixture.service.mux.read().get_tab(&tab_id).is_none());
        assert_eq!(
            crate::service::launch_session_detection::registered_launch_marker(&tab_id),
            None
        );
        assert!(!fixture.service.has_agent_startup_supervision(&tab_id));
        assert!(
            crate::service::agent_pad::AgentPad::open(&crate::paths::data_dir(), &tab_id).is_err()
        );
    }

    let task = fixture
        .service
        .plan_store
        .get(&plan.id)
        .unwrap()
        .tasks
        .into_iter()
        .find(|task| task.id == task_id)
        .unwrap();
    assert_eq!(task.status, crate::plan::TaskStatus::Pending);
    assert!(task.assigned_tab_id.is_none());
    assert!(task.execution_attempts.is_empty());
}

#[test]
fn pending_delivery_failure_reverts_task_dispatch_and_rolls_back_tab() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace_id = mux
        .create_workspace("pending delivery rollback".into(), None)
        .id;
    let parent_tab_id = mux.create_tab(&workspace_id).unwrap();
    let tab_id = mux.create_tab(&workspace_id).unwrap();
    mux.get_tab_mut(&parent_tab_id).unwrap().agent_type = Some("supervisor".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("task-pending-failure")
            .with_launch_binary(crate::agent::test_provider::test_shell_binary())
            .with_execution_sandbox(crate::plugin::provider::ExecutionSandboxCapability {
                platforms: vec![crate::agent::provider::current_platform_tag().into()],
                read_only: Some(crate::plugin::provider::ExecutionSandboxMode {
                    launch_args: vec!["--read-only".into()],
                    runtime_mode: None,
                }),
                ..Default::default()
            }),
    ));
    let mut plan = fixture
        .service
        .plan_store
        .create_plan_for_team(
            "pending delivery rollback".into(),
            fixture.temp.path().display().to_string(),
            crate::plan::OrchestratorRef::from_tab(&parent_tab_id),
            "team-pending-delivery-rollback".into(),
            vec![],
            1,
        )
        .unwrap();
    plan.mode = crate::plan::PlanMode::Approved;
    fixture.service.plan_store.save(&mut plan, 2).unwrap();
    let task_id = fixture
        .service
        .plan_store
        .add_task(
            &plan.id,
            crate::service::plan::NewTask {
                name: "pending-delivery".into(),
                handle: Some("pending-delivery".into()),
                ..Default::default()
            },
            3,
        )
        .unwrap();
    let manifest = crate::service::plan::plan_skills::plan_skill_manifest(
        &fixture.service.plan_store,
        &plan.id,
    )
    .unwrap();
    fixture.service.ensure_agent_pad(&tab_id).unwrap();
    fixture
        .service
        .register_agent_startup_supervision(&parent_tab_id, &tab_id, "Worker");
    let launch_authority = crate::service::TaskLaunchAuthority {
        plan_id: plan.id.clone(),
        task_id: task_id.clone(),
        attempt_id: crate::plan::ids::short_id("attempt"),
        lane_base: None,
    };
    let attempt_id = launch_authority.attempt_id.clone();
    let params = SpawnAgentParams {
        agent: Some("task-pending-failure".into()),
        cwd: Some(fixture.temp.path().display().to_string()),
        task: Some("assigned work".into()),
        role: Some("Worker".into()),
        parent_tab_id: Some(parent_tab_id),
        workspace_id: Some(workspace_id),
        existing_tab_id: Some(tab_id.clone()),
        plan_id: Some(plan.id.clone()),
        plan_task: Some("pending-delivery".into()),
        execution_intent: Some(crate::plan::ExecutionIntent::ReadOnly),
        task_launch_authority: Some(launch_authority),
        plan_skill_manifest: Some(manifest),
        ..Default::default()
    };

    let launch_cmd = build_or_refuse_orchestrated_launch_command(
        &fixture.service,
        &tab_id,
        "task-pending-failure",
        &params,
        params.task.as_deref(),
        None,
    )
    .unwrap();
    assert!(!launch_cmd.is_empty());
    let before_launch = crate::multiplexer::types::TaskBinding {
        plan_id: Some(plan.id.clone()),
        task_id: Some(task_id.clone()),
        attempt_id: Some(attempt_id.clone()),
        spawn_handle: None,
        bound_at: 1,
    };
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .task_binding = Some(before_launch.clone());
    fixture
        .service
        .bind_worker_plan_task_or_rollback_tab(&params, &tab_id)
        .unwrap();
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .task_binding,
        Some(before_launch),
        "binding the store must not change the authority a starting launch compares"
    );
    let bound_task = fixture
        .service
        .plan_store
        .get(&plan.id)
        .unwrap()
        .tasks
        .into_iter()
        .find(|task| task.id == task_id)
        .unwrap();
    assert_eq!(bound_task.status, crate::plan::TaskStatus::Pending);
    assert_eq!(bound_task.assigned_tab_id.as_deref(), Some(tab_id.as_str()));
    assert_eq!(bound_task.execution_attempts.len(), 1);
    assert!(bound_task.execution_attempts[0].closed_at.is_none());

    let fallback_spec =
        crate::service::launch_delivery::fallback_delivery_spec(None, params.task.as_deref(), None)
            .unwrap();
    let payload_dir = fixture
        .service
        .pending_delivery_payloads
        .path_for_test(&crate::multiplexer::types::PendingDeliveryRecord::new(
            crate::service::launch_delivery::pending_delivery(&fallback_spec.payload).digest,
            fallback_spec.channel.clone(),
        ))
        .parent()
        .unwrap()
        .to_path_buf();
    std::fs::remove_dir(&payload_dir).unwrap();
    std::fs::write(&payload_dir, b"store unavailable").unwrap();
    let error = create_pending_delivery_or_rollback_dispatch(
        &fixture.service,
        &params,
        &tab_id,
        &fallback_spec,
    )
    .unwrap_err();
    assert!(error.contains("pending delivery payload"), "{error}");
    assert!(fixture.service.mux.read().get_tab(&tab_id).is_some());
    fixture.service.rollback_failed_agent_spawn(&tab_id, &error);
    let mux = fixture.service.mux.read();
    assert!(mux.get_tab(&tab_id).is_none());
    assert_eq!(mux.all_tabs().count(), 1);
    drop(mux);
    assert_eq!(
        crate::service::launch_session_detection::registered_launch_marker(&tab_id),
        None
    );
    assert!(!fixture.service.has_agent_startup_supervision(&tab_id));
    assert!(crate::service::agent_pad::AgentPad::open(&crate::paths::data_dir(), &tab_id).is_err());

    let reverted_task = fixture
        .service
        .plan_store
        .get(&plan.id)
        .unwrap()
        .tasks
        .into_iter()
        .find(|task| task.id == task_id)
        .unwrap();
    assert_eq!(reverted_task.status, crate::plan::TaskStatus::Pending);
    assert!(reverted_task.assigned_tab_id.is_none());
    assert_eq!(reverted_task.execution_attempts.len(), 1);
    assert_eq!(reverted_task.execution_attempts[0].id, attempt_id);
    assert!(reverted_task.execution_attempts[0].closed_at.is_some());
}

#[test]
fn effort_provenance_keeps_plan_and_request_distinct() {
    let planned = resolved_effort_provenance(Some("high".into()), Some("medium".into()));
    assert_eq!(planned.planned.as_deref(), Some("high"));
    assert_eq!(planned.requested.as_deref(), Some("medium"));
    assert_eq!(planned.resolved.as_deref(), Some("medium"));

    let ordinary = resolved_effort_provenance(None, Some("high".into()));
    assert_eq!(ordinary.planned, None);
    assert_eq!(ordinary.requested.as_deref(), Some("high"));
}

fn worker_params(spawned_by: Option<&str>) -> SpawnAgentParams {
    SpawnAgentParams {
        role: Some("Worker".into()),
        spawned_by_tab_id: spawned_by.map(str::to_string),
        ..Default::default()
    }
}

// Live bounce oracle (dev aa793130a, notification 958a78b0): POST
// /api/agents/spawn with audience=automation still minted a user bell.
#[test]
fn ordinary_pty_tab_creation_carries_description_and_audience_from_params() {
    use crate::multiplexer::types::TabAudience;
    let mut state = crate::multiplexer::state::MultiplexerState::empty();
    let ws_id = state.create_workspace("ws".to_string(), None).id;
    let tab_id = state.create_tab(&ws_id).expect("tab created");
    let ownership = codeterm_types::pty::RemoteOwnership {
        peer_id: "origin-peer".into(),
        peer_name: "Origin".into(),
        controller_tab_id: Some("origin-controller".into()),
        controller_title: "Controller".into(),
        team: None,
    };
    let params = SpawnAgentParams {
        agent: Some("claude".into()),
        audience: TabAudience::Automation,
        description: Some("Reviews plans and records task progress".into()),
        ownership: Some(ownership.clone()),
        report_target_mesh_peer: Some("origin-peer".into()),
        ..Default::default()
    };

    initialize_ordinary_pty_agent_tab(state.get_tab_mut(&tab_id).expect("tab"), &params);

    assert_eq!(
        state.get_tab(&tab_id).unwrap().ownership.as_ref(),
        Some(&ownership)
    );
    assert_eq!(
        state
            .get_tab(&tab_id)
            .unwrap()
            .report_target_mesh_peer
            .as_deref(),
        Some("origin-peer")
    );

    assert_eq!(
        state.get_tab(&tab_id).expect("tab").audience,
        TabAudience::Automation,
        "audience declared on SpawnAgentParams must survive into the ordinary PTY tab record"
    );
    assert_eq!(
        state.get_tab(&tab_id).expect("tab").description.as_deref(),
        Some("Reviews plans and records task progress")
    );
}

// Negative control: an undeclared spawn stays user-facing on the same path.
#[test]
fn ordinary_pty_tab_creation_defaults_to_user_audience() {
    use crate::multiplexer::types::TabAudience;
    let mut state = crate::multiplexer::state::MultiplexerState::empty();
    let ws_id = state.create_workspace("ws".to_string(), None).id;
    let tab_id = state.create_tab(&ws_id).expect("tab created");
    let params = SpawnAgentParams {
        agent: Some("claude".into()),
        ..Default::default()
    };

    initialize_ordinary_pty_agent_tab(state.get_tab_mut(&tab_id).expect("tab"), &params);

    assert_eq!(
        state.get_tab(&tab_id).expect("tab").audience,
        TabAudience::User,
        "an undeclared spawn keeps the user audience and still bells"
    );
}

#[test]
fn worker_without_parent_defaults_to_caller_and_reports_to_parent() {
    let mut p = worker_params(Some("caller-tab"));
    apply_worker_hierarchy_defaults(&mut p);
    assert_eq!(p.parent_tab_id.as_deref(), Some("caller-tab"));
    assert_eq!(p.report_target_tab_id.as_deref(), Some("caller-tab"));
    assert_eq!(p.explicit_report_target, None);
}

#[test]
fn explicit_parent_and_report_target_are_untouched() {
    let mut p = worker_params(Some("caller-tab"));
    p.parent_tab_id = Some("boss".into());
    p.report_target_tab_id = Some("boss".into());
    apply_worker_hierarchy_defaults(&mut p);
    assert_eq!(p.parent_tab_id.as_deref(), Some("boss"));
    assert_eq!(p.report_target_tab_id.as_deref(), Some("boss"));
}

#[test]
fn cross_mesh_and_non_worker_are_skipped() {
    let mut mesh = worker_params(Some("caller"));
    mesh.report_target_mesh_peer = Some("peer".into());
    apply_worker_hierarchy_defaults(&mut mesh);
    assert_eq!(mesh.parent_tab_id, None);

    let mut orch = SpawnAgentParams {
        role: Some("Orchestrator".into()),
        spawned_by_tab_id: Some("caller".into()),
        ..Default::default()
    };
    apply_worker_hierarchy_defaults(&mut orch);
    assert_eq!(orch.parent_tab_id, None);
}

#[test]
fn chatbackend_worker_receives_identity_context_contract_and_assignment_once() {
    let mut params = SpawnAgentParams {
        role: Some("Worker".into()),
        task: Some("repair transport".into()),
        ..Default::default()
    };

    let prompt = compose_chatbackend_system_prompt(&mut params).unwrap();

    assert!(prompt.starts_with(crate::service::persona::occasion::DEFAULT_WORKER_IDENTITY));
    assert_eq!(
        prompt
            .matches(crate::prompts::WORKER_CODETERM_CONTEXT.trim())
            .count(),
        1
    );
    assert_eq!(
        prompt
            .matches(crate::prompts::AGENT_CODETERM_PRIMER.trim())
            .count(),
        1
    );
    assert_eq!(
        prompt
            .matches(
                crate::service::builtin_roles::builtin_prose("worker")
                    .unwrap()
                    .trim()
            )
            .count(),
        1
    );
    assert_eq!(prompt.matches("repair transport").count(), 1);
    assert_eq!(params.task, None);
}

fn team_bound_bootstrap(
    coordination: Option<&str>,
) -> crate::service::role_identity::ManagerBootstrapInputs {
    crate::service::role_identity::ManagerBootstrapInputs {
        role: "Orchestrator".into(),
        role_kind: "orchestrator".into(),
        team_id: "team_abcd1234".into(),
        team_name: "Halley".into(),
        plan_id: crate::service::spawn_factory::UNBOUND_PLAN.into(),
        project: "CodeTerm".into(),
        coordination: coordination.map(str::to_string),
    }
}

#[test]
fn system_capable_idle_manager_bootstrap_adds_no_user_starter_turn() {
    let coordination = "Your Planner counterpart is Euler (tab planner-1).";
    let mut params = SpawnAgentParams {
        manager_bootstrap: Some(team_bound_bootstrap(Some(coordination))),
        ..Default::default()
    };

    let bootstrap = prepare_manager_bootstrap(&mut params, true).unwrap();

    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::NoStarter,
        "a system-prompt-capable idle Manager never repeats its bootstrap as a user turn"
    );
    assert_eq!(params.task.as_deref(), Some(bootstrap.as_str()));
    assert_eq!(bootstrap.matches(coordination).count(), 1);
    assert_eq!(
        team_bootstrap_payload(true, bootstrap.clone()),
        bootstrap,
        "the system channel carries the contract unwrapped"
    );
}

#[test]
fn external_idle_manager_bootstrap_keeps_the_team_starter_turn() {
    let coordination = "Your Planner counterpart is Euler (tab planner-1).";
    let mut params = SpawnAgentParams {
        manager_bootstrap: Some(team_bound_bootstrap(Some(coordination))),
        ..Default::default()
    };

    let bootstrap = prepare_manager_bootstrap(&mut params, false).unwrap();

    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::TeamBootstrap,
        "a provider without system prompts still needs the CodeTerm envelope turn"
    );
    assert_eq!(params.task.as_deref(), Some(bootstrap.as_str()));
    let fallback = team_bootstrap_payload(false, bootstrap);
    assert_eq!(
        codeterm_wire::message_markers::parse_host_injected(&fallback).map(|frame| frame.kind),
        Some("system".to_string())
    );
}

#[test]
fn idle_manager_bootstrap_carries_the_bound_team_and_an_unbound_plan() {
    let mut params = SpawnAgentParams {
        manager_bootstrap: Some(team_bound_bootstrap(None)),
        ..Default::default()
    };

    let bootstrap = prepare_manager_bootstrap(&mut params, true).unwrap();

    assert!(bootstrap.contains("team_abcd1234"));
    assert!(bootstrap.contains("Halley"));
    assert!(bootstrap.contains(crate::service::spawn_factory::UNBOUND_PLAN));
    assert!(!bootstrap.contains(crate::service::spawn_factory::UNBOUND_TEAM));
}

#[test]
fn bootstrap_bound_team_id_returns_real_id_and_rejects_placeholders() {
    let bound = team_bound_bootstrap(None);
    assert_eq!(bootstrap_bound_team_id(Some(&bound)), Some("team_abcd1234"));

    assert_eq!(bootstrap_bound_team_id(None), None);

    let mut unbound = team_bound_bootstrap(None);
    unbound.team_id = crate::service::spawn_factory::UNBOUND_TEAM.into();
    assert_eq!(bootstrap_bound_team_id(Some(&unbound)), None);

    let mut blank = team_bound_bootstrap(None);
    blank.team_id = "   ".into();
    assert_eq!(bootstrap_bound_team_id(Some(&blank)), None);
}

#[test]
fn assigned_manager_bootstrap_keeps_the_assigned_task_starter_in_both_modes() {
    for system_prompt_capable in [true, false] {
        let mut params = SpawnAgentParams {
            task: Some("Audit the delivery path.".into()),
            manager_bootstrap: Some(team_bound_bootstrap(None)),
            ..Default::default()
        };

        let bootstrap = prepare_manager_bootstrap(&mut params, system_prompt_capable).unwrap();
        let expected = format!("{bootstrap}\n\nAudit the delivery path.");
        assert_eq!(
            params.starter_prompt,
            crate::agent::provider::StarterPrompt::AssignedTask
        );
        assert_eq!(params.task.as_deref(), Some(expected.as_str()));
    }
}

#[test]
fn bootstrap_user_created_pair_preserves_system_identity_without_a_handshake() {
    for role in ["Orchestrator", "Planner"] {
        let mut params = SpawnAgentParams {
            role: Some(role.into()),
            parent_tab_id: Some("pair-orchestrator".into()),
            spawned_by_tab_id: Some("pair-orchestrator".into()),
            user_created: true,
            manager_bootstrap: Some(team_bound_bootstrap(None)),
            ..Default::default()
        };
        let identity = prepare_manager_bootstrap(&mut params, true).unwrap();
        let task = params.task.clone();
        apply_startup_handshake(&mut params, true, true);
        assert_eq!(
            params.starter_prompt,
            crate::agent::provider::StarterPrompt::NoStarter
        );
        assert_eq!(params.task, task);
        assert_eq!(params.task.as_deref(), Some(identity.as_str()));
    }
}

#[test]
fn bootstrap_agent_created_pair_keeps_parent_startup_handshake() {
    let mut params = SpawnAgentParams {
        role: Some("Planner".into()),
        user_created: false,
        manager_bootstrap: Some(team_bound_bootstrap(None)),
        ..Default::default()
    };
    prepare_manager_bootstrap(&mut params, true);
    apply_startup_handshake(&mut params, true, true);
    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::StartupHandshake
    );
}

#[test]
fn bootstrap_user_creation_origin_cannot_be_supplied_by_wire_input() {
    let input = serde_json::json!({"user_created": true, "role": "worker"});
    assert!(
        !serde_json::from_value::<SpawnAgentParams>(input.clone())
            .unwrap()
            .user_created
    );
    assert!(!SpawnAgentParams::from_json(&input).unwrap().user_created);
}

#[test]
fn cartographer_attach_injects_handshake_only_with_armed_attempt() {
    let mut params = SpawnAgentParams {
        starter_prompt: crate::agent::provider::StarterPrompt::AssignedTask,
        ..Default::default()
    };

    apply_startup_handshake(&mut params, false, true);
    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::AssignedTask
    );

    apply_startup_handshake(&mut params, true, false);
    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::AssignedTask
    );
    apply_startup_handshake(&mut params, true, true);
    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::StartupHandshake
    );
}

#[test]
fn native_planner_startup_keeps_manager_contract_and_onboarding() {
    let payload = planner_startup_payload(true, Some("system contract".into()), "planner startup");

    assert!(payload.starts_with("system contract"));
    assert!(payload.ends_with("planner startup"));
    assert!(!payload.contains(codeterm_wire::domios::DOMIOS_CLOSE_TAG));
}

#[test]
fn team_bootstrap_marks_only_the_fallback_transport() {
    let system_prompt = team_bootstrap_payload(true, "system contract".into());
    assert_eq!(system_prompt, "system contract");

    let fallback = team_bootstrap_payload(false, "fallback contract".into());
    let frame = codeterm_wire::domios::parse_message(&fallback).expect("fallback is one frame");
    assert_eq!(frame.attr("from"), Some("system"));
    assert_eq!(frame.attr("context"), Some("team-bootstrap"));
    assert_eq!(frame.attr("tab"), None);
    assert_eq!(
        frame.content, "fallback contract",
        "no reply hint or typed suffix"
    );
}

#[test]
fn roleless_agent_starts_without_a_visible_turn() {
    let mut params = SpawnAgentParams::default();

    prepare_standard_starter_prompt(&mut params);

    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::NoStarter
    );
}

#[test]
fn roleless_task_is_system_context_without_a_visible_turn() {
    let mut params = SpawnAgentParams {
        task: Some("Inspect the launch path.".into()),
        ..Default::default()
    };

    prepare_standard_starter_prompt(&mut params);

    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::NoStarter
    );
}

#[test]
fn role_assignment_keeps_the_assigned_task_turn() {
    let mut params = SpawnAgentParams {
        task: Some("Inspect the launch path.".into()),
        role: Some("Worker".into()),
        ..Default::default()
    };

    prepare_standard_starter_prompt(&mut params);

    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::AssignedTask
    );
}

// Pin the daemon cwd when both inputs are absent; `None` desyncs the tab
// from the inherited PTY cwd and points chat at the wrong session store.
#[test]
fn no_cwd_and_no_workspace_pins_the_daemon_cwd() {
    let (resolved, warning) = ServiceContext::resolve_agent_cwd(&None, &None);
    assert!(warning.is_none());
    let expected = std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(String::from));
    assert_eq!(resolved, expected);
    assert!(
        resolved.as_deref().is_none_or(|d| !d.is_empty()),
        "resolved cwd must never be an empty string"
    );
}

#[test]
fn supervised_task_spawn_keeps_the_assigned_task_starter() {
    let mut params = SpawnAgentParams {
        starter_prompt: crate::agent::provider::StarterPrompt::AssignedTask,
        task_launch_authority: Some(crate::service::TaskLaunchAuthority {
            plan_id: "plan-a".into(),
            task_id: "task-a".into(),
            attempt_id: "attempt-a".into(),
            lane_base: None,
        }),
        ..Default::default()
    };

    apply_startup_handshake(&mut params, true, true);

    assert_eq!(
        params.starter_prompt,
        crate::agent::provider::StarterPrompt::AssignedTask
    );
}

#[test]
fn paths_equal_ignores_windows_verbatim_prefix() {
    assert!(ServiceContext::paths_equal(
        r"\\?\C:\lanes\worker\",
        r"C:\lanes\worker"
    ));
    assert!(ServiceContext::paths_equal(
        r"\\?\UNC\server\share\lanes",
        r"\\server\share\lanes"
    ));
}

#[test]
fn resolved_agent_cwd_strips_windows_verbatim_prefix_before_launch() {
    let (resolved, warning) = ServiceContext::resolve_agent_cwd(
        &Some(r"\\?\C:\lanes\worker".into()),
        &Some(r"C:\lanes\worker".into()),
    );
    assert_eq!(resolved.as_deref(), Some(r"C:\lanes\worker"));
    assert!(warning.is_none());
}

#[test]
fn taskless_worker_spawn_joins_parent_team_and_returns_its_membership() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace = mux.create_workspace("Worker membership".into(), None).id;
    let parent = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&parent).unwrap().agent_type = Some("membership-fixture".into());
    mux.set_orchestrator_role(&parent).unwrap();
    let team = mux
        .resolve_or_mint_team_for_parent(&parent)
        .unwrap()
        .team_id;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("membership-fixture")
            .with_launch_binary(crate::agent::test_provider::test_shell_binary()),
    ));
    let result = fixture
        .service
        .spawn_agent_sync(SpawnAgentParams {
            agent: Some("membership-fixture".into()),
            role: Some("Worker".into()),
            parent_tab_id: Some(parent.clone()),
            workspace_id: Some(workspace),
            ..Default::default()
        })
        .unwrap();
    let serialized = serde_json::to_value(&result).unwrap();
    {
        let mux = fixture.service.mux.read();
        let worker = mux.get_tab(&result.tab_id).unwrap();
        assert_eq!(worker.team_id.as_deref(), Some(team.as_str()));
        assert_eq!(worker.parent_tab_id.as_deref(), Some(parent.as_str()));
        assert_eq!(
            worker.role,
            Some(crate::multiplexer::types::AgentRole::Worker)
        );
        assert!(worker.task_binding.is_none());
        assert!(mux.team_member_tab_ids(&team).contains(&result.tab_id));
    }
    assert_eq!(result.team_id.as_deref(), Some(team.as_str()));
    assert_eq!(serialized["team_id"], team);
    fixture.service.close_tab(&result.tab_id).unwrap();
}

#[test]
fn remote_pty_worker_spawn_stamps_attempt_binding_before_startup_supervision() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    let workspace = mux.create_workspace("remote pty startup".into(), None).id;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("remote-pty-fixture")
            .with_launch_binary(crate::agent::test_provider::test_shell_binary()),
    ));
    let identity = crate::service::startup_lease::StartupTaskIdentity {
        plan_id: "plan-remote".into(),
        task_id: "task-remote".into(),
        attempt_id: "attempt-remote".into(),
    };
    let params = SpawnAgentParams {
        agent: Some("remote-pty-fixture".into()),
        workspace_id: Some(workspace),
        plan_id: Some(identity.plan_id.clone()),
        task_id: Some(identity.task_id.clone()),
        task_launch_authority: Some(crate::service::TaskLaunchAuthority {
            plan_id: identity.plan_id.clone(),
            task_id: identity.task_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            lane_base: Some("base-sha".into()),
        }),
        remote_task_binding: Some(crate::service::RemoteTaskBinding {
            plan_id: identity.plan_id.clone(),
            task_id: identity.task_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            origin_peer_id: "origin-peer".into(),
        }),
        report_target_mesh_peer: Some("origin-peer".into()),
        ..Default::default()
    };
    let spec = crate::service::spawn::SpawnTabSpec::from_agent_params(params);
    // Call spawn_visible_agent_impl directly without post-spawn bind_worker_plan_task_or_rollback_tab,
    // reproducing the exact window where the background PTY thread activates startup supervision.
    let handle = fixture
        .service
        .spawn_visible_agent_impl(spec, None)
        .unwrap();
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&handle.tab_id).unwrap();
        let binding = tab
            .task_binding
            .as_ref()
            .expect("remote task binding stamped before launch");
        assert_eq!(binding.plan_id.as_deref(), Some("plan-remote"));
        assert_eq!(binding.task_id.as_deref(), Some("task-remote"));
        assert_eq!(binding.attempt_id.as_deref(), Some("attempt-remote"));
        assert_eq!(tab.report_target_mesh_peer.as_deref(), Some("origin-peer"));
    }
    fixture.service.close_tab(&handle.tab_id).unwrap();

    // Verify stamped authority directly satisfies activate_agent_startup_supervision without a local waiter.
    let verified_tab_id = {
        let mut mux = fixture.service.mux.write();
        let ws = mux.list_workspaces()[0].id.clone();
        let tab_id = mux.create_tab(&ws).unwrap();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        crate::service::spawn::stamp_launch_authority(
            tab,
            &SpawnAgentParams {
                remote_task_binding: Some(crate::service::RemoteTaskBinding {
                    plan_id: identity.plan_id.clone(),
                    task_id: identity.task_id.clone(),
                    attempt_id: identity.attempt_id.clone(),
                    origin_peer_id: "origin-peer".into(),
                }),
                ..Default::default()
            },
        );
        tab.pty_id = Some("pty-remote-race".into());
        tab.session_binding_nonce = Some("nonce-remote-race".into());
        tab_id
    };
    fixture
        .service
        .activate_agent_startup_supervision(
            &verified_tab_id,
            "pty-remote-race",
            "nonce-remote-race",
            Some(&identity),
        )
        .expect("remote PTY launch must pass startup supervision without a local supervisor");
}

use super::*;
use crate::multiplexer::types::TaskBinding;
use crate::plan::{AgentRef, OrchestratorRef, Plan, PlanMode};
use crate::service::agent_restart::RestartAdmission;
use crate::service::plan::{
    interruption::TaskMutationAuthority, task_assignment::AssignmentRuntimeBinding,
    task_attempts::BoundWorkerReport, NewTask,
};
use crate::service::test_fixture::ServiceFixture;

#[test]
fn stale_expected_source_refuses_before_changing_the_tab() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("source".into());
    tab.agent_session_id = Some("current".into());
    tab.session_binding_nonce = Some("current-nonce".into());
    let fixture = ServiceFixture::new(mux);
    let before = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let result = fixture.service.switch_provider_in_place_selected(
        &id,
        ProviderSwitchRequest {
            provider: "target".into(),
            model: None,
            launch_profile: None,
            reasoning_effort: None,
            resume_session_id: None,
            expect_latest: false,
            expected_source: Some(operations::ExpectedSource {
                provider: "source".into(),
                session_id: Some("old".into()),
                nonce: Some("old-nonce".into()),
            }),
            force: false,
        },
    );
    assert!(matches!(result, Err(error) if error.starts_with("provider_switch_superseded:")));
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .agent_session_id,
        before.agent_session_id
    );
}

#[test]
fn session_candidates_share_switch_selection_and_tab_ownership() {
    use crate::multiplexer::types::ProviderSessionVisit;
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("source-fixture".into());
    tab.cwd = Some("cwd".into());
    for (visit_id, session, account) in [
        ("one", "old", None),
        ("other", "foreign", Some("other")),
        ("two", "new", None),
    ] {
        tab.archive_provider_visit(
            "target-fixture",
            "cwd",
            session,
            ContextEpochTransport::AgentProvider,
            ProviderSessionVisit {
                id: visit_id.into(),
                tab_id: id.clone(),
                account_id: account.map(str::to_owned),
                account_namespace: account.map(str::to_owned),
                launch_profile: None,
                model: None,
                session_name: None,
                last_used_ms: 0,
                start_after: None,
                end_at: None,
                end_offset: None,
                start_digest: None,
                end_digest: None,
                source_identity: Some("identity".into()),
            },
        );
    }
    let fixture = ServiceFixture::new(mux);
    for provider in ["source-fixture", "target-fixture"] {
        fixture.service.agent_registry.register_provider(Box::new(
            crate::agent::test_provider::MockProvider::new(provider),
        ));
    }
    let candidates = fixture
        .service
        .provider_switch_sessions(&id, "target-fixture", None)
        .unwrap();
    assert_eq!(
        candidates
            .iter()
            .map(|candidate| candidate.session_id.as_str())
            .collect::<Vec<_>>(),
        ["new", "old"]
    );
}

#[test]
fn switch_retirement_cannot_clear_a_replacement_or_reparented_source_after_reap() {
    use crate::service::agent_restart::shutdown::SwitchRetirementBoundary;
    use crate::service::messenger::switch_handoff::SwitchSourceAuthority;
    for replacement in [false, true] {
        let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.agent_type = Some("source".into());
        tab.agent_session_id = Some("source-session".into());
        tab.session_binding_nonce = Some("source-nonce".into());
        tab.reported_session_binding_nonce = Some("source-nonce".into());
        tab.pty_id = Some("reaped-source-pty".into());
        let source = SwitchSourceAuthority::admitted(tab);
        let snap = TabRestartSnapshot {
            tab_id: id.clone(),
            pty_id: "reaped-source-pty".into(),
            provider: "source".into(),
            target_provider: None,
            session_id: Some("source-session".into()),
            cwd: None,
            auto_approve: false,
            role: None,
            role_profile: None,
            handoff_history: None,
        };
        let fixture = ServiceFixture::new(mux);
        let (entered, observed) = std::sync::mpsc::sync_channel(1);
        let (release, blocked) = std::sync::mpsc::sync_channel(1);
        let blocked = parking_lot::Mutex::new(blocked);
        let _ = fixture.service.ext_or_init(|| {
            SwitchRetirementBoundary(std::sync::Arc::new(move || {
                entered.send(()).unwrap();
                blocked
                    .lock()
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .unwrap();
            }))
        });
        let service = fixture.service.clone();
        let retiring = std::thread::spawn(move || service.tear_down_switch_pty(&snap, &source));
        observed
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap();
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&id).unwrap();
            tab.team_id = Some("replacement-team".into());
            tab.parent_tab_id = Some("replacement-parent".into());
            tab.report_target_tab_id = Some("replacement-report".into());
            if replacement {
                tab.pty_id = Some("replacement-pty".into());
                tab.session_binding_nonce = Some("replacement-nonce".into());
                tab.reported_session_binding_nonce = Some("replacement-nonce".into());
                tab.agent_session_id = Some("replacement-session".into());
                tab.restorable_launch.account_namespace = Some("replacement-namespace".into());
            }
        }
        let before =
            serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap();
        release.send(()).unwrap();
        assert!(retiring
            .join()
            .unwrap()
            .unwrap_err()
            .starts_with("provider_switch_superseded:"));
        assert_eq!(
            serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap(),
            before
        );
    }
}

#[test]
fn owner_switch_bypasses_restart_cooldown_but_keeps_lifecycle_exclusion() {
    let (mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let restart = fixture
        .service
        .claim_restart(&id, RestartAdmission::Standard)
        .unwrap();
    assert!(fixture.service.claim_provider_switch(&id).is_err());
    drop(restart);
    let switch = fixture.service.claim_provider_switch(&id).unwrap();
    assert!(fixture
        .service
        .claim_restart(&id, RestartAdmission::AutomaticRecovery)
        .is_err());
    assert!(fixture.service.claim_provider_switch(&id).is_err());
    drop(switch);
    drop(fixture.service.claim_provider_switch(&id).unwrap());
    assert!(matches!(
        fixture
            .service
            .claim_restart(&id, RestartAdmission::Standard),
        Err(super::super::AgentRestartError::RateLimited { .. })
    ));
}

#[test]
fn switch_restart_refusals_keep_typed_details_without_debug_formatting() {
    use super::super::AgentRestartError;
    assert_eq!(
        switch_restart_error(
            "provider_switch_in_progress",
            AgentRestartError::RateLimited {
                retry_after_secs: 19
            }
        ),
        "provider_switch_rate_limited: 19"
    );
    assert_eq!(
        switch_restart_error(
            "provider_switch_in_progress",
            AgentRestartError::BadRequest("already restarting".into())
        ),
        "provider_switch_in_progress: already restarting"
    );
    assert_eq!(
        switch_restart_error(
            "provider_switch_launch_failed",
            AgentRestartError::Internal("launch unavailable".into())
        ),
        "provider_switch_launch_failed: launch unavailable"
    );
    assert_eq!(
        switch_restart_error(
            "unused",
            AgentRestartError::BackgroundWork {
                items: vec!["background task".into()]
            }
        ),
        "provider_switch_background_work: background task"
    );
    assert_eq!(
        switch_restart_error(
            "unused",
            AgentRestartError::RuntimeProviderHandoffUnsupported
        ),
        "runtime_provider_handoff_unsupported: this harness cannot transfer its session"
    );
    let snap = TabRestartSnapshot {
        tab_id: "own-tab".into(),
        pty_id: "own-pty".into(),
        provider: "source".into(),
        target_provider: None,
        session_id: Some("own-session".into()),
        cwd: None,
        auto_approve: false,
        role: None,
        role_profile: None,
        handoff_history: None,
    };
    assert_eq!(
        switch_attempt_error(
            "provider_switch_launch_failed",
            super::super::RestartAttemptError::Request(AgentRestartError::RateLimited {
                retry_after_secs: 7
            })
        ),
        "provider_switch_rate_limited: 7"
    );
    for code in [
        "provider_switch_launch_failed",
        "provider_switch_binding_failed",
    ] {
        assert_eq!(
            switch_attempt_error(
                code,
                super::super::RestartAttemptError::Failed {
                    outcome: RestartOutcome::accepted(&snap, false, false),
                    reason: "target did not become ready".into(),
                    timed_out: true,
                }
            ),
            format!("{code}: target did not become ready")
        );
    }
}

#[test]
fn provider_switch_keeps_roleless_spawn_metadata_without_plan_authority() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let binding = crate::multiplexer::types::TaskBinding {
        spawn_handle: Some("opaque-spawn-task".into()),
        bound_at: 17,
        ..Default::default()
    };
    mux.get_tab_mut(&id).unwrap().task_binding = Some(binding.clone());
    let fixture = ServiceFixture::new(mux);
    assert!(fixture
        .service
        .authorize_provider_switch_binding(&id, "source", "target", "nonce")
        .unwrap()
        .is_none());
    fixture
        .service
        .finalize_runtime_worker_session(&id, "new-thread", "new-nonce")
        .unwrap();
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&id)
            .unwrap()
            .task_binding
            .as_ref(),
        Some(&binding)
    );
}

#[test]
fn unavailable_target_refuses_before_retiring_or_mutating_source() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("source-fixture".into());
    tab.agent_session_id = Some("source-thread".into());
    tab.session_binding_nonce = Some("source-nonce".into());
    tab.reported_session_binding_nonce = Some("source-nonce".into());
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("source-fixture"),
    ));
    assert!(fixture
        .service
        .switch_provider_in_place(&id, "missing-target", None, None, None, false)
        .is_err());
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&id).unwrap();
    assert_eq!(tab.agent_type.as_deref(), Some("source-fixture"));
    assert_eq!(tab.agent_session_id.as_deref(), Some("source-thread"));
    assert_eq!(tab.session_binding_nonce.as_deref(), Some("source-nonce"));
}

#[test]
fn host_handoff_carries_identity_and_archive_reference_as_data() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.title = "Opaque".into();
    tab.description = Some("description-token".into());
    tab.cwd = Some("cwd-token".into());
    tab.agent_type = Some("source-token".into());
    tab.agent_session_id = Some("session-token".into());
    let fixture = ServiceFixture::new(mux);
    let tab = fixture.service.mux.read().get_tab(&id).cloned().unwrap();
    let input = fixture
        .service
        .provider_switch_input(
            &tab,
            &[],
            std::path::Path::new("archive-token"),
            "target",
            None,
            false,
            None,
        )
        .unwrap();
    assert_eq!(prepare_handoff(&input).unwrap().text(), input);
    assert!(prepare_handoff("opaque invalid frame")
        .err()
        .unwrap()
        .starts_with("provider_switch_handoff_invalid:"));
    let frame = codeterm_wire::message_markers::parse_host_injected(&input).unwrap();
    assert_eq!(frame.kind, "system");
    assert_eq!(
        frame.attrs.get("context").map(String::as_str),
        Some(provider_handoff::input::HANDOFF_CONTEXT)
    );
    let context: serde_json::Value =
        serde_json::from_str(frame.payload.split("\n\n").nth(1).unwrap()).unwrap();
    assert_eq!(context["tab_id"], id);
    assert_eq!(context["title"], tab.title);
    assert_eq!(context["description"], "description-token");
    assert_eq!(context["previous_provider"], "source-token");
    assert_eq!(context["previous_session_id"], "session-token");
    assert_eq!(context["previous_transcript_path"], "archive-token");
    assert_eq!(context["cwd"], "cwd-token");
    assert!(!context["pad_path"].as_str().unwrap().is_empty());
    assert!(input.len() <= provider_handoff::input::MAX_INPUT_BYTES);

    let rows: Vec<_> = (0..20)
        .map(|index| crate::agent::chat_types::ChatMsg {
            kind: "user".into(),
            content: format!("opaque-{index}-{}", "x".repeat(8000)),
            ..Default::default()
        })
        .collect();
    let reference = serde_json::json!({"visits":[{"source":"provider_session","session_id":"visit:opaque:session","before_offset":123}]});
    let returned = fixture
        .service
        .provider_switch_input(
            &tab,
            &rows,
            std::path::Path::new("archive-token"),
            "target",
            None,
            true,
            Some(&reference),
        )
        .unwrap();
    assert!(returned.len() <= provider_handoff::input::MAX_INPUT_BYTES);
    let returned = codeterm_wire::message_markers::parse_host_injected(&returned).unwrap();
    let parts: Vec<_> = returned.payload.split("\n\n").collect();
    assert!(parts[0].contains("may omit"));
    assert!(parts[0].contains("input byte limits"));
    let context: serde_json::Value = serde_json::from_str(parts[1]).unwrap();
    assert_eq!(context["intervening_history"], reference);
    let history: String = serde_json::from_str(parts[2]).unwrap();
    assert!(!history.contains("opaque-0-"));
    assert!(history.len() < rows.iter().map(|row| row.content.len()).sum::<usize>());
}

#[test]
fn source_archive_failure_releases_authority_and_fences_the_attempt() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("source-provider".into());
    tab.agent_session_id = Some("source-thread".into());
    tab.session_binding_nonce = Some("source-nonce".into());
    tab.reported_session_binding_nonce = Some("source-nonce".into());
    let fixture = ServiceFixture::new(mux);
    let store = &fixture.service.plan_store;
    let mut plan = Plan::new(
        "archive failure".into(),
        fixture.temp.path().display().to_string(),
        OrchestratorRef::from_tab("orchestrator"),
    );
    plan.mode = PlanMode::Execution;
    store.save(&mut plan, 1).unwrap();
    let task = store
        .add_task(
            &plan.id,
            NewTask {
                name: "opaque work".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .assign_task_with_runtime_binding(
            &plan.id,
            &task,
            &id,
            None,
            Some("worker"),
            Some(&AssignmentRuntimeBinding {
                session_id: "source-thread".into(),
                session_binding_nonce: "source-nonce".into(),
                provider: Some("source-provider".into()),
                model: None,
                session_model: None,
                reasoning_effort: None,
            }),
            None,
            3,
        )
        .unwrap();
    store
        .edit_plan_fixture(&plan.id, 4, |plan| {
            let task = plan
                .tasks
                .iter_mut()
                .find(|entry| entry.id == task)
                .unwrap();
            task.interruption.execution_intent = crate::plan::ExecutionIntent::Mutating;
            task.lane.worktree_path = Some(fixture.temp.path().display().to_string());
            Ok(())
        })
        .unwrap();
    let carry = fixture
        .service
        .authorize_provider_switch_binding(
            &id,
            "source-provider",
            "target-provider",
            "source-nonce",
        )
        .unwrap();
    assert!(carry.is_some());
    let source = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let _claim = fixture
        .service
        .claim_restart(&id, RestartAdmission::Standard)
        .unwrap();
    fixture.service.stage_runtime_restart_binding(&id, carry);
    let (tx, rx) = std::sync::mpsc::channel();
    let listener = fixture.ui.listen("coordination-incident", move |payload| {
        if payload["kind"] == "worker_interruption_checkpoint_failed" {
            tx.send(()).unwrap();
        }
    });
    let retire =
        || -> Result<(), String> {
            let _cleanup = SwitchBindingCleanup {
                service: &fixture.service,
                tab_id: &id,
                interrupt_on_failure: true,
                preserve: false,
            };
            assert!(!fixture.service.signal_worker_interruption(
            &id,
            crate::service::worker_interruption::WorkerInterruptionEvent::ForcedContextReset
        ).unwrap());
            assert!(fixture.service.mux.write().remove_tab(&id).is_some());
            fixture
                .service
                .archive_provider_switch_source(&id, &source)?;
            Ok(())
        };
    assert!(retire()
        .unwrap_err()
        .contains("tab closed after source retirement"));
    rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
    fixture.ui.unlisten(listener);
    let fenced = store.inspect_task_for_test(&task).unwrap().task;
    assert!(fenced.interruption.handoff_required);
    assert!(fenced.execution_attempts[0].closed_at.is_some());
    assert_eq!(
        fenced.execution_attempts[0].interruption.reason.as_deref(),
        Some("forced_context_reset")
    );
    assert!(!fixture
        .service
        .carry_authorized_runtime_restart_binding(&id, "foreign-thread", "foreign-nonce")
        .unwrap());
}

#[test]
fn provider_history_reads_only_the_tabs_own_archive() {
    let (mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let pad = fixture.service.ensure_agent_pad(&id).unwrap();
    let message = crate::agent::chat_types::ChatMsg {
        kind: "user".into(),
        content: "opaque-history".into(),
        ..Default::default()
    };
    let path = pad
        .write_inbox_body(&serde_json::to_vec(&vec![message]).unwrap())
        .unwrap();
    let messages = fixture
        .service
        .provider_switch_history(&id, path.to_str().unwrap())
        .unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "opaque-history");
    assert!(fixture
        .service
        .provider_switch_history(&id, "../other/inbox/archive.md")
        .is_err());
    assert!(fixture
        .service
        .provider_switch_history(&id, "state.md")
        .is_err());
}

#[test]
fn provider_switch_retires_source_bootstrap_without_replaying_it() {
    let (mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .create_pending_delivery(
            &id,
            crate::multiplexer::types::PendingDeliveryChannel::InteractiveInput,
            "opaque-source-bootstrap",
        )
        .unwrap();
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .pending_delivery
        .is_some());
    fixture.service.retire_provider_switch_input(&id).unwrap();
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .pending_delivery
        .is_none());
}

#[test]
fn provider_switch_restores_plan_attempt_for_acknowledgement_and_report() {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("source-provider".into());
    tab.agent_session_id = Some("source-thread".into());
    tab.session_binding_nonce = Some("source-nonce".into());
    tab.reported_session_binding_nonce = Some("source-nonce".into());
    let fixture = ServiceFixture::new(mux);
    let store = &fixture.service.plan_store;
    let mut plan = Plan::new(
        "provider switch carry".into(),
        fixture.temp.path().display().to_string(),
        OrchestratorRef::from_tab("orchestrator"),
    );
    plan.mode = PlanMode::Execution;
    store.save(&mut plan, 1).unwrap();
    let task_id = store
        .add_task(
            &plan.id,
            NewTask {
                name: "worker task".into(),
                acceptance_criteria: vec!["the attempt retains the target session".into()],
                test_plan: Some("verify the rebound task attempt and report".into()),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .assign_task_with_runtime_binding(
            &plan.id,
            &task_id,
            &tab_id,
            None,
            Some("worker"),
            Some(&AssignmentRuntimeBinding {
                session_id: "source-thread".into(),
                session_binding_nonce: "source-nonce".into(),
                provider: Some("source-provider".into()),
                model: None,
                session_model: None,
                reasoning_effort: None,
            }),
            None,
            3,
        )
        .unwrap();
    let attempt_id = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .id
        .clone();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .task_binding = Some(TaskBinding {
        spawn_handle: Some("opaque-spawn-metadata".into()),
        bound_at: 3,
        ..Default::default()
    });
    let acknowledgement = store
        .acknowledge_live_task_attempt_for_tab_with_runtime_binding(
            &tab_id,
            Some(&plan.id),
            Some(&task_id),
            Some(("source-thread", "source-nonce")),
            4,
        )
        .unwrap();
    let acknowledged_at = acknowledgement.attempt.acknowledged_at;
    let original_lane = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .lane
        .clone();

    let source_snapshot = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    let admitted = crate::service::messenger::switch_handoff::SwitchSourceAuthority::admitted(
        &source_snapshot,
    );
    let replacement = std::sync::Arc::new(parking_lot::Mutex::new(None));
    let captured = replacement.clone();
    let changed_tab = tab_id.clone();
    fixture
        .service
        .before_switch_binding_commit_for_test(std::sync::Arc::new(move |service| {
            let mut mux = service.mux.write();
            let tab = mux.get_tab_mut(&changed_tab).unwrap();
            tab.team_id = Some("replacement-team".into());
            tab.parent_tab_id = Some("replacement-parent".into());
            tab.report_target_tab_id = Some("replacement-report".into());
            tab.restorable_launch.account_namespace = Some("replacement-namespace".into());
            *captured.lock() = Some(serde_json::to_value(tab).unwrap());
        }))
        .unwrap();
    assert!(fixture
        .service
        .authorize_provider_switch_binding_from_source(&admitted, "target-provider")
        .is_err());
    assert_eq!(
        serde_json::to_value(fixture.service.mux.read().get_tab(&tab_id).unwrap()).unwrap(),
        replacement.lock().clone().unwrap()
    );
    *fixture.service.mux.write().get_tab_mut(&tab_id).unwrap() = source_snapshot;
    let authority = fixture
        .service
        .authorize_provider_switch_binding_from_source(&admitted, "target-provider")
        .unwrap()
        .expect("the exact plan attempt is carried even when tab metadata is incomplete");
    let restored_tab_binding = fixture
        .service
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .task_binding
        .clone()
        .unwrap();
    assert_eq!(authority.authorized_task_binding(), &restored_tab_binding);
    assert_eq!(
        restored_tab_binding.plan_id.as_deref(),
        Some(plan.id.as_str())
    );
    assert_eq!(
        restored_tab_binding.task_id.as_deref(),
        Some(task_id.as_str())
    );
    assert_eq!(
        restored_tab_binding.attempt_id.as_deref(),
        Some(attempt_id.as_str())
    );
    assert_eq!(
        restored_tab_binding.spawn_handle.as_deref(),
        Some("opaque-spawn-metadata")
    );
    fixture
        .service
        .stage_runtime_restart_binding(&tab_id, Some(authority));
    {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("target-provider".into());
        tab.agent_session_id = Some("target-thread".into());
        tab.session_binding_nonce = Some("target-nonce".into());
        tab.reported_session_binding_nonce = Some("target-nonce".into());
    }
    fixture
        .service
        .finalize_runtime_worker_session(&tab_id, "target-thread", "target-nonce")
        .unwrap();
    assert!(fixture
        .service
        .finalize_authorized_runtime_restart_binding(&tab_id, "target-thread", "target-nonce")
        .unwrap());

    let rebound = store.inspect_task_for_test(&task_id).unwrap().task;
    assert_eq!(rebound.execution_attempts.len(), 1);
    assert_eq!(rebound.execution_attempts[0].id, attempt_id);
    assert_eq!(rebound.lane, original_lane);
    assert_eq!(
        rebound.execution_attempts[0].provider.as_deref(),
        Some("target-provider")
    );
    assert_eq!(
        rebound.execution_attempts[0].session_id.as_deref(),
        Some("target-thread")
    );
    assert_eq!(
        rebound.execution_attempts[0]
            .session_binding_nonce
            .as_deref(),
        Some("target-nonce")
    );
    assert_eq!(
        rebound.execution_attempts[0].acknowledged_at,
        acknowledged_at
    );

    let repeated_ack = store
        .acknowledge_live_task_attempt_for_tab_with_runtime_binding(
            &tab_id,
            Some(&plan.id),
            Some(&task_id),
            Some(("target-thread", "target-nonce")),
            5,
        )
        .unwrap();
    assert!(repeated_ack.already_acknowledged);
    let accepted_report = store
        .ingest_bound_worker_report(
            &plan.id,
            &task_id,
            &AgentRef::from_tab(&tab_id),
            BoundWorkerReport {
                message: "provider switch report".into(),
                status: Some(codeterm_types::agent::ReportStatus::InReview),
                authority: Some(TaskMutationAuthority {
                    tab_id: tab_id.clone(),
                    session_id: "target-thread".into(),
                    session_binding_nonce: "target-nonce".into(),
                    owner_epoch: rebound.interruption.owner_epoch,
                }),
                ..Default::default()
            },
            6,
        )
        .unwrap()
        .committed_review;
    assert!(accepted_report);
    let reported = store.inspect_task_for_test(&task_id).unwrap().task;
    assert_eq!(reported.execution_attempts[0].id, attempt_id);
    assert_eq!(
        reported.execution_attempts[0]
            .report
            .as_ref()
            .and_then(|report| report.message.as_deref()),
        Some("provider switch report")
    );
}

#[test]
fn provider_switch_refuses_an_attempt_owned_by_another_tab_before_mutation() {
    let (mut mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.create_workspace("provider-switch-fixture".into(), None);
    let tab_id = mux.create_tab(&workspace.id).unwrap();
    let foreign_tab_id = mux.create_tab(&workspace.id).unwrap();
    for (id, session, nonce) in [
        (&tab_id, "source-thread", "source-nonce"),
        (&foreign_tab_id, "foreign-thread", "foreign-nonce"),
    ] {
        let tab = mux.get_tab_mut(id).unwrap();
        tab.agent_type = Some("source-provider".into());
        tab.agent_session_id = Some(session.into());
        tab.session_binding_nonce = Some(nonce.into());
        tab.reported_session_binding_nonce = Some(nonce.into());
    }
    let fixture = ServiceFixture::new(mux);
    let store = &fixture.service.plan_store;
    let mut plan = Plan::new(
        "foreign provider switch".into(),
        fixture.temp.path().display().to_string(),
        OrchestratorRef::from_tab("orchestrator"),
    );
    plan.mode = PlanMode::Execution;
    store.save(&mut plan, 1).unwrap();
    let task_id = store
        .add_task(
            &plan.id,
            NewTask {
                name: "worker task".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .assign_task_with_runtime_binding(
            &plan.id,
            &task_id,
            &tab_id,
            None,
            Some("worker"),
            Some(&AssignmentRuntimeBinding {
                session_id: "source-thread".into(),
                session_binding_nonce: "source-nonce".into(),
                provider: Some("source-provider".into()),
                model: None,
                session_model: None,
                reasoning_effort: None,
            }),
            None,
            3,
        )
        .unwrap();
    let attempt_id = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .id
        .clone();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&foreign_tab_id)
        .unwrap()
        .task_binding = Some(TaskBinding {
        plan_id: Some(plan.id.clone()),
        task_id: Some(task_id.clone()),
        attempt_id: Some(attempt_id),
        bound_at: 3,
        ..Default::default()
    });

    let result = fixture.service.authorize_provider_switch_binding(
        &foreign_tab_id,
        "source-provider",
        "target-provider",
        "foreign-nonce",
    );
    assert!(result.is_err());
    let tab = fixture
        .service
        .mux
        .read()
        .get_tab(&foreign_tab_id)
        .cloned()
        .unwrap();
    assert_eq!(tab.agent_type.as_deref(), Some("source-provider"));
    assert_eq!(tab.agent_session_id.as_deref(), Some("foreign-thread"));
    assert_eq!(tab.session_binding_nonce.as_deref(), Some("foreign-nonce"));
    let attempt = &store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0];
    assert_eq!(attempt.session_id.as_deref(), Some("source-thread"));
    assert_eq!(
        attempt.session_binding_nonce.as_deref(),
        Some("source-nonce")
    );
}

#[test]
fn unavailable_switch_details_omit_the_executable_search_path() {
    let error = crate::service::spawn_cli::ProviderPreflightError::BinaryUnavailable {
        provider_id: "target".into(),
        display_name: "Target".into(),
        binary: "target-cli".into(),
        searched: vec![std::path::PathBuf::from("opaque-private-path".repeat(1000))],
        install_hint: None,
    };
    let message = super::switch_preflight_error(error);
    assert!(message.starts_with("provider_switch_unavailable:"));
    assert!(message.contains("target-cli"));
    assert!(!message.contains("opaque-private-path"));
    assert!(message.len() < 256);
}

#[test]
fn profile_provider_switch_refuses_missing_unknown_and_uninstalled_profile_before_retiring_source()
{
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    use std::sync::Arc;

    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some("source-fixture".into());
    tab.agent_session_id = Some("source-thread".into());
    tab.session_binding_nonce = Some("source-nonce".into());
    tab.reported_session_binding_nonce = Some("source-nonce".into());
    tab.backing = TabBacking::Pty;
    tab.pty_id = Some("source-pty".into());
    tab.agent_booting = false;
    let fixture = ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("source-fixture"),
    ));
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("plain-target"),
    ));
    let target = "profile-refusal-target";
    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id": target,
            "version": "1.0.0",
            "displayName": "Profile target",
            "binaryName": "nonexistent-placeholder-binary",
            "capabilities": {
                "agentProvider": true,
                "chatBackend": {"spawnable": true, "sessionConfig": true, "agentTasks": true},
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "command": {"binary": "nonexistent-placeholder-binary", "args": []},
                    "launchProfiles": {
                        "uninstalled": {
                            "binary": "missing-profile-bin",
                            "args": [],
                            "ownerConfigured": true
                        }
                    },
                    "requestMethods": {"initialize": ["initialize"]},
                    "notificationMethods": []
                }
            },
            "permissions": {
                "subprocess": {"allow": ["nonexistent-placeholder-binary", "missing-profile-bin"]}
            }
        })
        .to_string(),
    )
    .unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(target, "module.exports = {};".into()).unwrap()),
        )));

    let before = serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap();
    for (profile, code) in [
        (None, "launch_profile_required:"),
        (Some("unknown"), "unknown_launch_profile:"),
        (Some("uninstalled"), "launch_profile_not_installed:"),
    ] {
        let error = fixture
            .service
            .switch_provider_in_place(&id, target, None, None, profile.map(str::to_owned), true)
            .err()
            .unwrap();
        assert!(error.starts_with(code), "{profile:?}: {error}");
        assert_eq!(
            serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap(),
            before,
            "{profile:?}"
        );
    }

    let unexpected = fixture
        .service
        .switch_provider_in_place(
            &id,
            "plain-target",
            None,
            None,
            Some("unexpected".into()),
            true,
        )
        .err()
        .unwrap();
    assert!(
        unexpected.starts_with("unknown_launch_profile:"),
        "{unexpected}"
    );
    assert_eq!(
        serde_json::to_value(fixture.service.mux.read().get_tab(&id).unwrap()).unwrap(),
        before
    );
}

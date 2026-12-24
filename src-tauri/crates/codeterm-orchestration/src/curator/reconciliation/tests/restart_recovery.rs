use super::*;
use codeterm_service_core::cron::{
    clock::{Clock, MockClock},
    reconcile_restored_runs,
    store::{CronCancelReason, CronStorageOptions},
    RestoredCronSession,
};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::AgentRole;
use codeterm_service_core::persistence_test_support::{close, ServiceInstance};
use codeterm_service_core::plan::{CuratorRun, OrchestratorRef, Plan};
use codeterm_service_core::service::lazy_restore::automatic_restore_refusal;
use codeterm_service_core::service::session_persist::write_session_snapshot_with_intent;
use codeterm_service_core::session::store::SaveIntent;
use codeterm_service_core::{CronState, CronWake};
use std::path::Path;

const ROUND_RUN_ID: &str = "run-interrupted-mid-round";
const ROUND_NONCE: &str = "boot1-curator-nonce";
const ROUND_SESSION: &str = "boot1-curator-session";
const ROUND_PTY: &str = "boot1-curator-pty";

struct BootedInstance {
    instance: ServiceInstance,
    cron: CronState,
    wake: CronWake,
    owner_tab: String,
}

impl BootedInstance {
    fn service(&self) -> &codeterm_service_core::service::ServiceContext {
        &self.instance.fixture.service
    }
}

fn attach_cron_and_provider(
    instance: &ServiceInstance,
    root: &Path,
    clock: Arc<MockClock>,
) -> (CronState, CronWake) {
    let svc = &instance.fixture.service;
    svc.agent_registry.register_provider(Box::new(
        codeterm_service_core::agent::test_provider::MockProvider::new("provider-neutral"),
    ));
    let cron: CronState = Arc::new(Mutex::new(
        CronStore::open_storage(
            &instance.storage,
            root.join("crons"),
            clock,
            CronStorageOptions::default(),
            "provider-neutral".into(),
        )
        .expect("open storage-backed cron store"),
    ));
    let wake = CronWake::default();
    assert!(svc.set_ext(cron.clone()).is_ok());
    assert!(svc.set_ext(wake.clone()).is_ok());
    (cron, wake)
}

fn boot_seed_mid_round(
    root: &Path,
    clock: Arc<MockClock>,
    note_text: Option<&str>,
) -> (BootedInstance, String, String, String) {
    let (mut mux, owner_tab) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    mux.set_orchestrator_role(&owner_tab).unwrap();
    let team_id = mux
        .resolve_or_mint_team_for_parent(&owner_tab)
        .unwrap()
        .team_id;
    {
        let owner = mux.get_tab_mut(&owner_tab).unwrap();
        owner.agent_type = Some("provider-neutral".into());
        owner.agent_session_id = Some("owner-session".into());
        owner.agent_session_model = Some("fixture-model".into());
        owner.session_binding_nonce = Some("owner-nonce".into());
        owner.reported_session_binding_nonce = Some("owner-nonce".into());
        owner.pty_id = Some("owner-pty".into());
        owner.chat_view = true;
        assert!(codeterm_service_core::service::plan_reconcile::tab_has_live_agent(owner));
    }
    let curator_tab = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&curator_tab).unwrap();
        tab.team_id = Some(team_id.clone());
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab.agent_session_id = Some(ROUND_SESSION.into());
        tab.session_binding_nonce = Some(ROUND_NONCE.into());
        tab.reported_session_binding_nonce = Some(ROUND_NONCE.into());
        tab.pty_id = Some(ROUND_PTY.into());
    }

    let instance = crate::test_fixture::open_instance_with_mux(root, mux);
    let (cron, wake) = attach_cron_and_provider(&instance, root, clock.clone());
    let svc = &instance.fixture.service;
    let now = clock.now_ms();

    if let Some(note) = note_text {
        let pad = svc.ensure_agent_pad(&curator_tab).unwrap();
        std::fs::write(pad.path().join("note.md"), note).unwrap();
    }

    let mut plan = Plan::new(
        "Restart recovery fixture".into(),
        root.display().to_string(),
        OrchestratorRef::from_tab(&owner_tab),
    );
    plan.team_id = Some(team_id.clone());
    plan.mode = PlanMode::Execution;
    plan.owner.session_id = Some("owner-session".into());
    svc.plan_store.save(&mut plan, now).unwrap();
    let plan_id = plan.id.clone();

    let job = commit(&cron, |store| {
        let mut prepared =
            store.prepare_create(codeterm_service_core::cron::store::CronCreateParams {
                name: format!("curator:{plan_id}"),
                workspace_id: workspace.clone(),
                team_id: Some(team_id.clone()),
                detach_from_team: false,
                schedule: (now + 1_000).to_string(),
                task: plan_id.clone(),
                description: None,
                agent: Some("mirror:orchestrator".into()),
                model: None,
                reasoning_effort: None,
                cwd: Some(root.display().to_string()),
                role: Some("curator".into()),
                skill: None,
                creator_tab_id: Some(owner_tab.clone()),
                report_target_tab_id: None,
                enabled: Some(true),
                max_history: None,
                oneshot: Some(true),
                jitter_max_ms: Some(0),
                tz: None,
                timeout_seconds: Some(codeterm_types::plan::CURATOR_TIMEOUT_SECS),
            })?;
        prepared.value.protected = true;
        prepared.changes = vec![CronChange::Create(prepared.value.clone())];
        Ok(prepared)
    })
    .unwrap()
    .value;

    commit(&cron, |store| {
        store.prepare_record_run(
            &job.id,
            CronRunInfo {
                scheduled_occurrence_at: None,
                fired_at: Some(now),
                late_by_ms: None,
                provider: Some("provider-neutral".into()),
                owner_instance_id: None,
                cancel_reason: None,
                run_id: ROUND_RUN_ID.into(),
                started_at: now,
                finished_at: None,
                status: CronRunStatus::Running,
                tab_id: Some(curator_tab.clone()),
                session_id: Some(ROUND_SESSION.into()),
                cwd: Some(root.display().to_string()),
                summary: None,
                report_delivery: None,
            },
        )
    })
    .unwrap();
    cron.lock()
        .register_tab(&curator_tab, &job.id, ROUND_RUN_ID);

    svc.plan_store
        .edit_plan_fixture(&plan_id, now, |p| {
            p.control_loop.cron_id = Some(job.id.clone());
            p.control_loop.running = Some(CuratorRun {
                number: 1,
                tab_id: Some(curator_tab.clone()),
                run_id: Some(ROUND_RUN_ID.into()),
                session_id: Some(ROUND_SESSION.into()),
                binding_nonce: Some(ROUND_NONCE.into()),
                started_at: now,
                ..Default::default()
            });
            p.control_loop.next_at = None;
            p.control_loop.real_rounds_started = 1;
            Ok(())
        })
        .unwrap();

    svc.run_watcher
        .seed_provisional_cron_owner_for_test(
            svc,
            &cron,
            &job.id,
            ROUND_RUN_ID,
            &curator_tab,
            ROUND_NONCE,
            Some(ROUND_PTY),
        )
        .unwrap();

    write_session_snapshot_with_intent(svc, &svc.mux, SaveIntent::AuthorizedReduction)
        .expect("persist snapshot before restart");

    (
        BootedInstance {
            instance,
            cron,
            wake,
            owner_tab,
        },
        plan_id,
        job.id,
        curator_tab,
    )
}

fn restart_daemon(
    booted: BootedInstance,
    root: &Path,
    clock: Arc<MockClock>,
    start_events: bool,
) -> (BootedInstance, usize, usize) {
    let owner_tab = booted.owner_tab.clone();
    write_session_snapshot_with_intent(
        booted.service(),
        &booted.service().mux,
        SaveIntent::AuthorizedReduction,
    )
    .expect("persist snapshot before restart");
    drop(booted.cron);
    let instance = booted.instance.restart(root);
    let (cron, wake) = attach_cron_and_provider(&instance, root, clock);
    // Simulate the Orchestrator tab coming back live while leaving any restored
    // Curator tab untouched (restored_from_snapshot = true, pty_id = None).
    {
        let mut mux = instance.fixture.service.mux.write();
        if let Some(owner) = mux.get_tab_mut(&owner_tab) {
            owner.pty_id = Some("owner-pty-restarted".into());
            owner.restored_from_snapshot = false;
            assert!(codeterm_service_core::service::plan_reconcile::tab_has_live_agent(owner));
        }
    }
    let restored = RestoredCronSession::from_mux(&instance.fixture.service.mux.read());
    let (retained, terminalized) =
        reconcile_restored_runs(&cron, &restored).expect("startup cron reconciliation");
    instance
        .fixture
        .service
        .run_watcher
        .ensure_cron_recovery_for_test(&instance.fixture.service, &cron)
        .expect("startup continuation recovery");
    if start_events {
        instance
            .fixture
            .service
            .start_curator_events()
            .expect("start curator event loop");
    }
    (
        BootedInstance {
            instance,
            cron,
            wake,
            owner_tab,
        },
        retained,
        terminalized,
    )
}

fn wait_for_settled(
    booted: &BootedInstance,
    plan_id: &str,
    job_id: &str,
    curator_tab: &str,
    expected_next: Option<u64>,
) {
    let (tx, rx) = mpsc::channel();
    let tx_plan = tx.clone();
    let plan_listener = booted.instance.fixture.ui.listen("plan-changed", move |_| {
        let _ = tx_plan.send(());
    });
    let tx_mux = tx.clone();
    let mux_listener = booted
        .instance
        .fixture
        .ui
        .listen("mux-state-changed", move |_| {
            let _ = tx_mux.send(());
        });
    let until = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let plan = booted.service().plan_store.get(plan_id).unwrap();
        let tab_gone = booted.service().mux.read().get_tab(curator_tab).is_none();
        if plan.control_loop.running.is_none() && plan.control_loop.next_at.is_some() && tab_gone {
            break;
        }
        let remaining = until.saturating_duration_since(std::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for autonomous curator recovery"
        );
        rx.recv_timeout(remaining).expect("curator recovery event");
    }
    booted.instance.fixture.ui.unlisten(plan_listener);
    booted.instance.fixture.ui.unlisten(mux_listener);

    loop {
        let observed = booted.wake.observe();
        let target_next = expected_next.or_else(|| {
            booted
                .service()
                .plan_store
                .get(plan_id)
                .unwrap()
                .control_loop
                .next_at
        });
        let job_armed =
            booted.cron.lock().get(job_id).is_some_and(|job| {
                job.enabled && target_next.is_some() && job.next_run == target_next
            });
        if job_armed {
            break;
        }
        let remaining = until.saturating_duration_since(std::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for curator cron schedule update"
        );
        booted.wake.wait_after(observed, remaining);
    }
}

fn round_stride_count(plan: &Plan) -> usize {
    plan.strides
        .iter()
        .filter(|s| s.kind == "curator_round")
        .count()
}

#[test]
fn restart_in_mid_round_settles_autonomously_without_read_and_blocks_restored_turn() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let clock = MockClock::starting_at(NOW);
    let (boot1, plan_id, job_id, curator_tab) =
        boot_seed_mid_round(root, clock.clone(), Some("mid-round recovered retro"));

    // Advance 60s — well short of the 15-minute deadline.
    let restart_at = clock.advance_ms(60_000);
    let (boot2, retained, terminalized) = restart_daemon(boot1, root, clock.clone(), false);
    assert_eq!((retained, terminalized), (0, 1));

    // Restored Curator tab must not be materialized into a paid turn.
    {
        let mux = boot2.service().mux.read();
        let tab = mux
            .get_tab(&curator_tab)
            .expect("curator tab restored before reap");
        assert!(tab.restored_from_snapshot);
        assert!(tab.pty_id.is_none());
        assert!(
            automatic_restore_refusal(tab).is_some(),
            "restored curator tab must be refused for automatic restore"
        );
    }

    // Binding check stays strict: a changed nonce is still refused.
    boot2.service().start_curator_events().unwrap();
    let changed_nonce = AuthenticatedPlanCaller {
        tab_id: Some(curator_tab.clone()),
        session_id: Some(ROUND_SESSION.into()),
        binding_nonce: Some("boot2-new-nonce".into()),
    };
    assert!(boot2.service().curator_identity(&changed_nonce).is_err());

    // Wait for autonomous settlement with NO control_loop_show read and NO cron cancel.
    let expected_next = restart_at + CuratorWindow::HOST.delay(None) * 1000;
    wait_for_settled(&boot2, &plan_id, &job_id, &curator_tab, Some(expected_next));

    let plan = boot2.service().plan_store.get(&plan_id).unwrap();
    let state = &plan.control_loop;
    assert!(state.running.is_none());
    assert_eq!(state.consecutive_failures, 0);
    assert_eq!(state.fallback_reason, None);
    assert_eq!(state.next_at, Some(expected_next));
    assert_eq!(round_stride_count(&plan), 1);
    let round = state.last_round.as_ref().expect("round settled");
    assert_eq!(round.outcome, codeterm_types::plan::CuratorOutcome::Partial);
    assert_eq!(round.reason, "restart_reconcile");
    assert_eq!(round.run_id.as_deref(), Some(ROUND_RUN_ID));

    let recovered_notes: Vec<_> = plan
        .strides
        .iter()
        .filter(|s| s.kind == "curator_recovery")
        .collect();
    assert_eq!(recovered_notes.len(), 1);
    assert_eq!(recovered_notes[0].text, "mid-round recovered retro");

    let run = boot2
        .cron
        .lock()
        .run_receipt(&job_id, ROUND_RUN_ID)
        .expect("terminal receipt")
        .clone();
    assert_eq!(run.status, CronRunStatus::Cancelled);
    assert_eq!(run.cancel_reason, Some(CronCancelReason::RestartReconcile));

    // Journal was archived so the next round is not blocked.
    boot2
        .service()
        .run_watcher
        .reserve_cron_slot_for_test(
            boot2.service(),
            &boot2.cron,
            &job_id,
            "next-round-after-restart",
        )
        .expect("next round admission must not be blocked");

    // No duplicate Curator tabs.
    assert_eq!(
        boot2
            .service()
            .mux
            .read()
            .all_tabs()
            .filter(|tab| tab.role_profile.as_deref() == Some("curator"))
            .count(),
        0
    );

    drop(boot2.cron);
    close(boot2.instance);
    temp.close()
        .expect("restart recovery temp dir removes cleanly");
}

#[test]
fn unknown_continuation_outcome_does_not_block_curator_schedule() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let clock = MockClock::starting_at(NOW);
    let (boot1, plan_id, job_id, curator_tab) =
        boot_seed_mid_round(root, clock.clone(), Some("unknown-outcome note"));

    let journal_path = boot1
        .cron
        .lock()
        .terminal_recovery_root()
        .join(".terminal-owners.json");
    let _ = std::fs::remove_file(&journal_path);
    {
        let mut fresh_watcher = boot1.service().clone();
        fresh_watcher.run_watcher =
            Arc::new(codeterm_service_core::agent::run_watcher::RunWatcherRegistry::new());
        fresh_watcher
            .run_watcher
            .seed_delivery_intent_for_test(
                &fresh_watcher,
                &boot1.cron,
                &job_id,
                ROUND_RUN_ID,
                &curator_tab,
                ROUND_NONCE,
            )
            .unwrap();
    }

    clock.advance_ms(60_000);
    let (boot2, retained, terminalized) = restart_daemon(boot1, root, clock.clone(), true);
    assert_eq!((retained, terminalized), (0, 1));

    wait_for_settled(&boot2, &plan_id, &job_id, &curator_tab, None);

    let archive = boot2
        .cron
        .lock()
        .log_file(&job_id, ROUND_RUN_ID)
        .unwrap()
        .with_extension("terminal-adjudicated.json");
    assert!(
        archive.exists(),
        "unknown continuation evidence must be archived"
    );

    boot2
        .service()
        .run_watcher
        .reserve_cron_slot_for_test(boot2.service(), &boot2.cron, &job_id, "next-after-unknown")
        .expect("unknown continuation must not block next scheduled curator round");

    drop(boot2.cron);
    close(boot2.instance);
    temp.close()
        .expect("restart recovery temp dir removes cleanly");
}

#[test]
fn finish_just_before_restart_keeps_real_result_without_double_settle() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let clock = MockClock::starting_at(NOW);
    let (boot1, plan_id, job_id, curator_tab) = boot_seed_mid_round(root, clock.clone(), None);

    // Curator finishes the round right before the daemon restarts (before cron finalizer closes the tab).
    let finish_at = clock.advance_ms(10_000);
    let note = codeterm_plan::service_plan::curator::note::CuratorNote {
        next_secs: 7_200,
        next_move: "inspect fixture [task_fixture]".into(),
        ..Default::default()
    };
    boot1
        .service()
        .plan_store
        .finish_curator_round(&plan_id, 1, &note, finish_at)
        .unwrap();
    let expected_next = finish_at + 7_200_000;

    clock.advance_ms(5_000);
    let (boot2, retained, terminalized) = restart_daemon(boot1, root, clock.clone(), true);
    assert_eq!((retained, terminalized), (0, 1));

    wait_for_settled(&boot2, &plan_id, &job_id, &curator_tab, Some(expected_next));

    let plan = boot2.service().plan_store.get(&plan_id).unwrap();
    assert!(plan.control_loop.running.is_none());
    assert_eq!(plan.control_loop.next_at, Some(expected_next));
    assert_eq!(plan.control_loop.consecutive_failures, 0);
    assert_eq!(round_stride_count(&plan), 1);
    let round = plan
        .control_loop
        .last_round
        .as_ref()
        .expect("finished round preserved");
    assert_eq!(round.outcome, codeterm_types::plan::CuratorOutcome::Done);
    assert_eq!(round.number, 1);
    assert_eq!(round.next_delay_secs, 7_200);

    boot2
        .service()
        .run_watcher
        .reserve_cron_slot_for_test(
            boot2.service(),
            &boot2.cron,
            &job_id,
            "next-after-finish-restart",
        )
        .expect("next round admission must succeed");

    drop(boot2.cron);
    close(boot2.instance);
    temp.close()
        .expect("restart recovery temp dir removes cleanly");
}

#[test]
fn two_restarts_in_a_row_settle_once_with_no_duplicate_curator() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let clock = MockClock::starting_at(NOW);
    let (boot1, plan_id, job_id, curator_tab) =
        boot_seed_mid_round(root, clock.clone(), Some("survives two restarts"));

    // First restart crashes again before async start_curator_events settles the plan.
    clock.advance_ms(30_000);
    let (boot2, retained1, terminalized1) = restart_daemon(boot1, root, clock.clone(), false);
    assert_eq!((retained1, terminalized1), (0, 1));

    // Second restart boots cleanly and settles autonomously.
    let boot3_at = clock.advance_ms(30_000);
    let (boot3, retained2, terminalized2) = restart_daemon(boot2, root, clock.clone(), true);
    assert_eq!((retained2, terminalized2), (0, 0));

    let expected_next = boot3_at + CuratorWindow::HOST.delay(None) * 1000;
    wait_for_settled(&boot3, &plan_id, &job_id, &curator_tab, Some(expected_next));

    let settled_plan = boot3.service().plan_store.get(&plan_id).unwrap();
    assert_eq!(settled_plan.control_loop.next_at, Some(expected_next));
    assert_eq!(round_stride_count(&settled_plan), 1);
    let round = settled_plan
        .control_loop
        .last_round
        .as_ref()
        .expect("round settled");
    assert_eq!(round.outcome, codeterm_types::plan::CuratorOutcome::Partial);
    assert_eq!(round.reason, "restart_reconcile");

    // One more restart after settlement must not double-settle or duplicate notes.
    clock.advance_ms(30_000);
    let (boot4, retained3, terminalized3) = restart_daemon(boot3, root, clock.clone(), true);
    assert_eq!((retained3, terminalized3), (0, 0));
    boot4
        .service()
        .reconcile_curator_for_test(&plan_id, clock.now_ms());

    let after_plan = boot4.service().plan_store.get(&plan_id).unwrap();
    assert!(after_plan.control_loop.running.is_none());
    assert_eq!(
        after_plan.control_loop.last_round,
        settled_plan.control_loop.last_round
    );
    assert_eq!(after_plan.control_loop.next_at, Some(expected_next));
    assert_eq!(round_stride_count(&after_plan), 1);
    assert_eq!(
        after_plan
            .strides
            .iter()
            .filter(|s| s.kind == "curator_recovery")
            .count(),
        1
    );
    assert_eq!(
        boot4
            .service()
            .mux
            .read()
            .all_tabs()
            .filter(|tab| tab.role_profile.as_deref() == Some("curator"))
            .count(),
        0
    );

    drop(boot4.cron);
    close(boot4.instance);
    temp.close()
        .expect("restart recovery temp dir removes cleanly");
}

#[test]
fn unsettled_deadline_attempt_causes_bounded_reconciles() {
    use codeterm_provider_signals::{ApiErrorKind, SessionObservations};
    use codeterm_service_core::agent::chat_types::RichMessage;
    use std::sync::atomic::AtomicUsize;

    let clock = MockClock::starting_at(NOW);
    let (fixture, id, _cron) = fixture_with_clock(false, clock.clone());
    let service = &fixture.service;
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let tab = {
        let mut mux = service.mux.write();
        let workspace = mux.find_workspace_for_tab(&owner).unwrap();
        let tab = mux.create_tab(&workspace).unwrap();
        let current = mux.get_tab_mut(&tab).unwrap();
        current.team_id = Some(team);
        current.role_profile = Some("curator".into());
        current.agent_type = Some("provider-neutral".into());
        current.agent_session_id = Some(ROUND_SESSION.into());
        current.session_binding_nonce = Some(ROUND_NONCE.into());
        current.reported_session_binding_nonce = Some(ROUND_NONCE.into());
        tab
    };
    // Early Ok(()) path in reconcile_curator_gated: access_lost with run_id == None
    // returns Ok(()) without settling `running`.
    codeterm_service_core::service::provider_signals::apply(
        service,
        &tab,
        ROUND_SESSION,
        ROUND_NONCE,
        &[RichMessage {
            provider_session_id: Some(ROUND_SESSION.into()),
            provider_observations: Some(SessionObservations {
                api_error: Some(ApiErrorKind::Authentication),
                ..Default::default()
            }),
            ..Default::default()
        }],
    );
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.running = Some(CuratorRun {
                number: 1,
                tab_id: Some(tab.clone()),
                run_id: None,
                session_id: Some(ROUND_SESSION.into()),
                binding_nonce: Some(ROUND_NONCE.into()),
                started_at: NOW,
                ..Default::default()
            });
            Ok(())
        })
        .unwrap();

    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    let (tx, rx) = mpsc::channel();
    let boundary = service.ext_or_init(test_boundary::Boundary::default);
    *boundary.0.lock() = Some(Arc::new(test_boundary::Probe {
        plan_id: id.clone(),
        snapshot: Arc::new(move || {
            let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = tx.send(n);
        }),
        contended: Arc::new(|| {}),
    }));

    service.start_curator_events().unwrap();
    // 1. Initial bootstrap reconcile arms the future deadline.
    assert_eq!(rx.recv_timeout(DEADLINE).expect("bootstrap reconcile"), 1);

    // 2. Advancing to the deadline triggers one attempt that returns Ok without settling.
    clock.advance_ms(codeterm_service_core::plan::CURATOR_TIMEOUT_MS);
    assert_eq!(rx.recv_timeout(DEADLINE).expect("deadline attempt"), 2);

    // 3. Subsequent clock advances past the already-passed deadline must not re-fire it.
    clock.advance_ms(1_000);
    clock.advance_ms(60_000);

    // Barrier through the same event loop: reconcile a separate paused plan and wait for its
    // committed plan-changed event to confirm no extra deadline reconciles ran in between.
    let mut barrier_plan = Plan::new(
        "Barrier plan".into(),
        fixture.temp.path().display().to_string(),
        OrchestratorRef::default(),
    );
    barrier_plan.mode = PlanMode::Paused;
    service
        .plan_store
        .save(&mut barrier_plan, clock.now_ms())
        .unwrap();
    let barrier_id = barrier_plan.id.clone();
    let (barrier_tx, barrier_rx) = mpsc::channel();
    let expected_barrier = barrier_id.clone();
    let listener = fixture.ui.listen("plan-changed", move |payload| {
        if payload["plan_id"].as_str() == Some(expected_barrier.as_str()) {
            let _ = barrier_tx.send(());
        }
    });
    service.events.publish_internal(
        "curator-reconcile",
        serde_json::json!({"plan_id": barrier_id}),
    );
    barrier_rx
        .recv_timeout(DEADLINE)
        .expect("barrier plan reconciled");
    fixture.ui.unlisten(listener);

    assert_eq!(
        count.load(Ordering::SeqCst),
        2,
        "an unsettled passed deadline must get one attempt and wait for an event"
    );
}

#[test]
fn cancelled_curator_run_with_live_process_blocks_next_round_until_gone() {
    use codeterm_service_core::cron::store::finish_run_with_summary;

    let clock = MockClock::starting_at(NOW);
    let (fixture, id, cron) = fixture_with_clock(false, clock.clone());
    let service = &fixture.service;
    let initial = service.control_loop_show(&id).unwrap();
    let job_id = initial.cron_id.unwrap();
    let team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let workspace = service.mux.read().team_workspace(&team).unwrap();

    // Part 1: live tab + PTY owned by cron_cleanup with an unknown/cancelled record.
    // The barrier blocks next-round admission while live; then the daemon's own
    // reconcile_curator_plan -> recover_pad -> close_orphan -> recover_curator_close
    // closes the tab, keeps note.md, kills the PTY, and lifts the barrier.
    let curator_tab = {
        let mut mux = service.mux.write();
        let tab_id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.team_id = Some(team);
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab_id
    };
    let pad = service.ensure_agent_pad(&curator_tab).unwrap();
    std::fs::write(pad.path().join("note.md"), "live-cancelled retro").unwrap();
    let _pty_guard = fixture.bind_test_pty_session(&curator_tab, ROUND_SESSION, ROUND_NONCE);
    let pty_id = service
        .mux
        .read()
        .get_tab(&curator_tab)
        .unwrap()
        .pty_id
        .clone()
        .expect("live pty linked");

    commit(&cron, |store| {
        store.prepare_record_run(
            &job_id,
            CronRunInfo {
                scheduled_occurrence_at: None,
                fired_at: Some(NOW),
                late_by_ms: None,
                provider: Some("provider-neutral".into()),
                owner_instance_id: None,
                cancel_reason: None,
                run_id: ROUND_RUN_ID.into(),
                started_at: NOW,
                finished_at: None,
                status: CronRunStatus::Running,
                tab_id: Some(curator_tab.clone()),
                session_id: Some(ROUND_SESSION.into()),
                cwd: None,
                summary: None,
                report_delivery: None,
            },
        )
    })
    .unwrap();
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.running = Some(CuratorRun {
                number: 1,
                tab_id: Some(curator_tab.clone()),
                run_id: Some(ROUND_RUN_ID.into()),
                session_id: Some(ROUND_SESSION.into()),
                binding_nonce: Some(ROUND_NONCE.into()),
                started_at: NOW,
                ..Default::default()
            });
            Ok(())
        })
        .unwrap();
    service
        .run_watcher
        .seed_unknown_live_cron_owner_for_test(
            service,
            &cron,
            &job_id,
            ROUND_RUN_ID,
            &curator_tab,
            ROUND_NONCE,
            Some(&pty_id),
        )
        .unwrap();

    finish_run_with_summary(
        &cron,
        &job_id,
        ROUND_RUN_ID,
        CronRunStatus::Cancelled,
        "Cancelled while original process is still alive",
        Some(CronCancelReason::RestartReconcile),
    )
    .unwrap();

    // While the original tab and PTY are live, reserve_cron_slot must keep the barrier.
    assert!(
        service
            .run_watcher
            .reserve_cron_slot_for_test(service, &cron, &job_id, "blocked-while-live")
            .is_err(),
        "next Curator round must be blocked while original tab and PTY are live"
    );

    // The daemon itself (start_curator_events -> reconcile_curator_plan -> recover_pad ->
    // close_orphan -> recover_curator_close) closes the tab, keeps the note, and lifts the barrier.
    let (tx, rx) = mpsc::channel();
    let listener = fixture.ui.listen("plan-changed", move |_| {
        let _ = tx.send(());
    });
    service.start_curator_events().unwrap();
    let until = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let settled = service
            .plan_store
            .get(&id)
            .unwrap()
            .control_loop
            .running
            .is_none()
            && service.mux.read().get_tab(&curator_tab).is_none();
        if settled {
            break;
        }
        let remaining = until.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            panic!(
                "daemon did not close live cancelled curator tab: running_none={}, tab_present={}, pty_present={}, reconcile_errors={:?}",
                service.plan_store.get(&id).unwrap().control_loop.running.is_none(),
                service.mux.read().get_tab(&curator_tab).is_some(),
                service.pty.lock().get_session(&pty_id).is_some(),
                test_boundary::errors_for(service, &id),
            );
        }
        if let Err(err) = rx.recv_timeout(remaining) {
            panic!(
                "plan-changed event: {err:?} (running_none={}, tab_present={}, pty_present={}, reconcile_errors={:?})",
                service.plan_store.get(&id).unwrap().control_loop.running.is_none(),
                service.mux.read().get_tab(&curator_tab).is_some(),
                service.pty.lock().get_session(&pty_id).is_some(),
                test_boundary::errors_for(service, &id),
            );
        }
    }
    fixture.ui.unlisten(listener);

    assert!(service.mux.read().get_tab(&curator_tab).is_none());
    assert!(service.pty.lock().get_session(&pty_id).is_none());
    let plan = service.plan_store.get(&id).unwrap();
    assert!(plan
        .strides
        .iter()
        .any(|s| s.kind == "curator_recovery" && s.text == "live-cancelled retro"));
    service
        .run_watcher
        .reserve_cron_slot_for_test(service, &cron, &job_id, "admitted-after-daemon-close")
        .expect("next Curator round must be admitted once the daemon closed the live tab");

    // Part 2: detached live PTY (tab already removed from mux) still holds the barrier until gone.
    // Uses a fresh fixture so Part 1's background curator event loop cannot race with tab2.
    let (fixture2, id2, cron2) = fixture_with_clock(false, MockClock::starting_at(NOW));
    let service2 = &fixture2.service;
    let job_id2 = service2.control_loop_show(&id2).unwrap().cron_id.unwrap();
    let team2 = service2.plan_store.get(&id2).unwrap().team_id.unwrap();
    let workspace2 = service2.mux.read().team_workspace(&team2).unwrap();
    let run2 = "run-orphan-live-pty";
    let tab2 = {
        let mut mux = service2.mux.write();
        let tab_id = mux.create_tab(&workspace2).unwrap();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.team_id = Some(team2);
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab_id
    };
    let pty_guard2 = fixture2.bind_test_pty_session(&tab2, "session-2", "nonce-2");
    let pty_id2 = service2
        .mux
        .read()
        .get_tab(&tab2)
        .unwrap()
        .pty_id
        .clone()
        .expect("second live pty linked");
    commit(&cron2, |store| {
        store.prepare_record_run(
            &job_id2,
            CronRunInfo {
                scheduled_occurrence_at: None,
                fired_at: Some(NOW + 1),
                late_by_ms: None,
                provider: Some("provider-neutral".into()),
                owner_instance_id: None,
                cancel_reason: None,
                run_id: run2.into(),
                started_at: NOW + 1,
                finished_at: None,
                status: CronRunStatus::Running,
                tab_id: Some(tab2.clone()),
                session_id: Some("session-2".into()),
                cwd: None,
                summary: None,
                report_delivery: None,
            },
        )
    })
    .unwrap();
    service2
        .run_watcher
        .seed_unknown_live_cron_owner_for_test(
            service2,
            &cron2,
            &job_id2,
            run2,
            &tab2,
            "nonce-2",
            Some(&pty_id2),
        )
        .unwrap();
    finish_run_with_summary(
        &cron2,
        &job_id2,
        run2,
        CronRunStatus::Cancelled,
        "Cancelled with orphan PTY",
        Some(CronCancelReason::RestartReconcile),
    )
    .unwrap();
    let _ = service2.mux.write().close_tab(&tab2).unwrap();
    assert!(service2.mux.read().get_tab(&tab2).is_none());
    assert!(service2.pty.lock().get_session(&pty_id2).is_some());
    assert!(
        service2
            .run_watcher
            .reserve_cron_slot_for_test(service2, &cron2, &job_id2, "blocked-by-orphan-pty")
            .is_err(),
        "detached live PTY must still hold the barrier"
    );
    drop(pty_guard2);
    assert!(service2.pty.lock().get_session(&pty_id2).is_none());
    service2
        .run_watcher
        .reserve_cron_slot_for_test(service2, &cron2, &job_id2, "admitted-once-pty-gone")
        .expect("next round admitted once orphan PTY is gone");
}

#[test]
fn settled_round_orphan_close_retries_recoverable_cron_cleanup_tab() {
    use codeterm_service_core::cron::store::finish_run_with_summary;

    let clock = MockClock::starting_at(NOW);
    let (fixture, id, cron) = fixture_with_clock(false, clock);
    let service = &fixture.service;
    let job_id = service.control_loop_show(&id).unwrap().cron_id.unwrap();
    let team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let workspace = service.mux.read().team_workspace(&team).unwrap();

    // Post-commit state when a round already settled (`running = None`) but an earlier
    // `close_orphan` attempt left the live cancelled Curator tab and its cron_cleanup owner.
    let curator_tab = {
        let mut mux = service.mux.write();
        let tab_id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.team_id = Some(team);
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab_id
    };
    let pad = service.ensure_agent_pad(&curator_tab).unwrap();
    std::fs::write(pad.path().join("note.md"), "retry-orphan retro").unwrap();
    let _pty_guard = fixture.bind_test_pty_session(&curator_tab, ROUND_SESSION, ROUND_NONCE);
    let pty_id = service
        .mux
        .read()
        .get_tab(&curator_tab)
        .unwrap()
        .pty_id
        .clone()
        .expect("live pty linked");
    commit(&cron, |store| {
        store.prepare_record_run(
            &job_id,
            CronRunInfo {
                scheduled_occurrence_at: None,
                fired_at: Some(NOW),
                late_by_ms: None,
                provider: Some("provider-neutral".into()),
                owner_instance_id: None,
                cancel_reason: None,
                run_id: ROUND_RUN_ID.into(),
                started_at: NOW,
                finished_at: None,
                status: CronRunStatus::Running,
                tab_id: Some(curator_tab.clone()),
                session_id: Some(ROUND_SESSION.into()),
                cwd: None,
                summary: None,
                report_delivery: None,
            },
        )
    })
    .unwrap();
    service
        .run_watcher
        .seed_unknown_live_cron_owner_for_test(
            service,
            &cron,
            &job_id,
            ROUND_RUN_ID,
            &curator_tab,
            ROUND_NONCE,
            Some(&pty_id),
        )
        .unwrap();
    finish_run_with_summary(
        &cron,
        &job_id,
        ROUND_RUN_ID,
        CronRunStatus::Cancelled,
        "Cancelled with pending orphan close",
        Some(CronCancelReason::RestartReconcile),
    )
    .unwrap();

    assert!(service
        .plan_store
        .get(&id)
        .unwrap()
        .control_loop
        .running
        .is_none());
    assert!(service
        .run_watcher
        .reserve_cron_slot_for_test(service, &cron, &job_id, "blocked-before-retry")
        .is_err());

    service.reconcile_curator_for_test(&id, NOW);

    assert!(service.mux.read().get_tab(&curator_tab).is_none());
    assert!(service.pty.lock().get_session(&pty_id).is_none());
    let plan = service.plan_store.get(&id).unwrap();
    assert!(plan
        .strides
        .iter()
        .any(|s| s.kind == "curator_recovery" && s.text == "retry-orphan retro"));
    service
        .run_watcher
        .reserve_cron_slot_for_test(service, &cron, &job_id, "admitted-after-orphan-retry")
        .expect("next Curator round must be admitted once orphan reconcile retries close");
}

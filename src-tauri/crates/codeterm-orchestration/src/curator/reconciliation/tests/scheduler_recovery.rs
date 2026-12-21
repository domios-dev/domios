use super::*;
use codeterm_service_core::cron::{
    clock::MockClock,
    scheduler::test_support::{finish_with_cleanup_held, tick_with_spawn},
    store::finish_run_with_summary,
};
use codeterm_service_core::service::spawn::TabHandle;

#[test]
fn scheduled_retry_releases_stale_owner_launches_and_finishes_after_cleanup_fence() {
    check_scheduled_retry(false);
}

#[test]
fn owner_close_releases_live_tab_with_proven_terminal_collision() {
    check_scheduled_retry(true);
}

fn check_scheduled_retry(old_tab_alive: bool) {
    const OLD_RUN: &str = "previous-run";
    let clock = MockClock::starting_at(NOW);
    let (fixture, id, cron) = fixture_with_clock(false, clock.clone());
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let plan = service.plan_store.get(&id).unwrap();
    let owner = plan.owner.tab_id.unwrap();
    let team = plan.team_id.unwrap();
    let workspace = service.mux.read().team_workspace(&team).unwrap();
    let _owner_deliveries =
        fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let storage = fixture.install_seeded_storage_desk();
    let sentinels = Arc::new(Mutex::new(codeterm_sentinel::store::Store::with_storage(
        &storage,
        clock.clone(),
    )));
    crate::team::tests::sentinel_fixture::manage(service, &sentinels);
    let state = service.control_loop_show(&id).unwrap();
    let job = state.cron_id.unwrap();
    let retry = state.next_at.unwrap();
    let old_tab = if old_tab_alive {
        let mut mux = service.mux.write();
        let id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.team_id = Some(team.clone());
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab.session_binding_nonce = Some("original-generation".into());
        id
    } else {
        "previous-tab".into()
    };
    let old = CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: None,
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        run_id: OLD_RUN.into(),
        started_at: NOW - 1_000,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: Some(old_tab.clone()),
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    };
    // Seed the same durable boundary as the production terminal collision.
    service
        .run_watcher
        .seed_curator_terminal_collision_for_test(service, &cron, &job, OLD_RUN, &old_tab)
        .unwrap();
    commit(&cron, |store| store.prepare_record_run(&job, old.clone())).unwrap();
    finish_run_with_summary(
        &cron,
        &job,
        OLD_RUN,
        CronRunStatus::Success,
        "First receipt",
        None,
    )
    .unwrap();
    let previous = cron.lock().run_receipt(&job, OLD_RUN).unwrap().clone();
    if old_tab_alive {
        assert!(service.mux.read().get_tab(&old_tab).is_some());
        service.close_tab_guarded(None, &old_tab, true).unwrap();
        assert!(service.mux.read().get_tab(&old_tab).is_none());
        assert!(cron
            .lock()
            .log_file(&job, OLD_RUN)
            .unwrap()
            .with_extension("terminal-adjudicated.json")
            .exists());
    }
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.consecutive_failures = 76;
            plan.control_loop.fallback_reason = Some(CuratorFailure::ConsecutiveFailures);
            plan.control_loop.next_at = Some(retry);
            Ok(())
        })
        .unwrap();
    service.reconcile_curator_for_test(&id, NOW);
    tick_with_spawn(&cron, &Arc::new(service.clone()), |_, _, _| {
        panic!("Retry fired before its due time")
    });
    clock.set_ms(retry);

    let mut launch = None;
    tick_with_spawn(
        &cron,
        &Arc::new(service.clone()),
        |job_id, run_id, provider| {
            assert_eq!(job_id, &job);
            assert_ne!(run_id, OLD_RUN);
            let tab_id = {
                let mut mux = service.mux.write();
                let id = mux.create_tab(&workspace)?;
                let tab = mux.get_tab_mut(&id).unwrap();
                tab.team_id = Some(team.clone());
                tab.role_profile = Some("curator".into());
                tab.agent_type = Some(provider.into());
                id
            };
            service.prepare_runtime_cron_owner_for_test(&tab_id, job_id, run_id)?;
            assert!(launch
                .replace((tab_id.clone(), run_id.to_string()))
                .is_none());
            Ok(TabHandle {
                command_submission: None,
                tab_id,
                pty_id: None,
                workspace_id: workspace.clone(),
                description: None,
                worker_id: None,
                warning: None,
                model_fallback: None,
                budget_notice: None,
            })
        },
    );
    let (tab, run_id) = launch.unwrap_or_else(|| {
        let state = service.plan_store.get(&id).unwrap().control_loop;
        panic!(
            "Retry must allocate a tab, fallback {:?}, last round {:?}, next wake {:?}",
            state.fallback_reason, state.last_round, state.next_at,
        );
    });
    let running = service
        .plan_store
        .get(&id)
        .unwrap()
        .control_loop
        .running
        .unwrap();
    assert_eq!(running.tab_id.as_deref(), Some(tab.as_str()));
    assert_eq!(running.run_id.as_deref(), Some(run_id.as_str()));
    assert_eq!(cron.lock().run_receipt(&job, OLD_RUN), Some(&previous));

    let note = codeterm_plan::service_plan::curator::note::CuratorNote {
        next_secs: 2_700,
        next_move: "Fixture complete".into(),
        ..Default::default()
    };
    service
        .plan_store
        .finish_curator_round(&id, running.number, &note, retry)
        .unwrap();
    finish_with_cleanup_held(&Arc::new(service.clone()), &tab, &job, &run_id, || {
        assert!(!cron.lock().run_is_active(&job, &run_id));
        service.reconcile_curator_for_test(&id, retry);
        assert!(service.mux.read().get_tab(&tab).is_some());
        service.close_tab_guarded(None, &tab, true).unwrap();
        assert!(service.mux.read().get_tab(&tab).is_some());
    })
    .unwrap();
    assert!(service.mux.read().get_tab(&tab).is_none());
    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(state.consecutive_failures, 0);
    assert_eq!(state.fallback_reason, None);
    assert_eq!(state.next_at, Some(retry + 2_700_000));
}

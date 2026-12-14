use codeterm_types::plan::{CuratorWindow, CURATOR_MAX_DELAY_SECS, CURATOR_MIN_DELAY_SECS};

use super::*;

fn make_params(name: &str, ws: &str, schedule: &str) -> CronCreateParams {
    CronCreateParams {
        name: name.to_string(),
        workspace_id: ws.to_string(),
        team_id: None,
        detach_from_team: false,
        schedule: schedule.to_string(),
        task: "test task".to_string(),
        description: None,
        agent: Some("fixture-agent".to_string()),
        model: None,
        reasoning_effort: None,
        cwd: None,
        role: None,
        skill: None,
        creator_tab_id: None,
        report_target_tab_id: None,
        enabled: None,
        max_history: None,
        oneshot: None,
        jitter_max_ms: Some(0),
        tz: None,
        timeout_seconds: None,
        check: None,
    }
}

fn running_info(run_id: &str, started_at: u64) -> CronRunInfo {
    CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: Some(started_at),
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        run_id: run_id.to_string(),
        started_at,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: None,
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    }
}

#[test]
fn restart_reconcile_cancel_keeps_curator_and_recurring_enabled_with_future_next_run() {
    const START: u64 = 1_700_000_000_000;
    const DOWNTIME_MS: u64 = 21 * 60 * 60 * 1000;
    let dir = tempfile::tempdir().unwrap();
    let clock = crate::cron::clock::MockClock::starting_at(START);
    let mut store =
        CronStore::new_with_path_and_clock(dir.path().join("crons.json"), clock.clone());

    let mut curator_params =
        make_params("Curator restart", "workspace", &(START + 1000).to_string());
    curator_params.oneshot = Some(true);
    curator_params.role = Some("curator".into());
    let curator = store.create(curator_params).unwrap();
    store.set_protected(&curator.id, true).unwrap();
    store
        .record_run(&curator.id, running_info("curator-run", START))
        .unwrap();
    assert_eq!(store.get(&curator.id).unwrap().next_run, None);

    let recurring = store
        .create(make_params("Hourly restart", "workspace", "0 * * * *"))
        .unwrap();
    for attempt in 0..(MAX_CONSECUTIVE_FAILURES - 1) {
        let id = format!("fail-{attempt}");
        store
            .record_run(&recurring.id, running_info(&id, START))
            .unwrap();
        store
            .update_run_status(&recurring.id, &id, CronRunStatus::Failed)
            .unwrap();
    }
    store
        .record_run(&recurring.id, running_info("recurring-run", START))
        .unwrap();

    let after_restart = clock.advance_ms(DOWNTIME_MS);
    assert!(store.get(&recurring.id).unwrap().next_run.unwrap() < after_restart);

    let prepared = store.prepare_finish_run_with_summary(
        &curator.id,
        "curator-run",
        CronRunStatus::Cancelled,
        None,
        Some("Run cancelled during startup reconciliation: owner tab was not recorded."),
        Some(CronCancelReason::RestartReconcile),
    );
    assert!(store.legacy(prepared).unwrap().fresh);

    let prepared = store.prepare_finish_run_with_summary(
        &recurring.id,
        "recurring-run",
        CronRunStatus::Cancelled,
        None,
        Some("Run cancelled during startup reconciliation: owner tab was not recorded."),
        Some(CronCancelReason::RestartReconcile),
    );
    assert!(store.legacy(prepared).unwrap().fresh);

    let curator_after = store.get(&curator.id).unwrap();
    assert!(curator_after.enabled);
    assert_eq!(curator_after.consecutive_failures, 0);
    let curator_next = curator_after.next_run.expect("curator next_run re-armed");
    assert_eq!(curator_after.next_occurrence_at, Some(curator_next));
    assert_eq!(curator_after.schedule, curator_next.to_string());
    assert!(curator_next >= after_restart + CURATOR_MIN_DELAY_SECS * 1000);
    assert!(curator_next <= after_restart + CURATOR_MAX_DELAY_SECS * 1000);
    assert_eq!(
        curator_next,
        after_restart + CuratorWindow::HOST.delay(None) * 1000
    );

    let recurring_after = store.get(&recurring.id).unwrap();
    assert!(recurring_after.enabled);
    assert_eq!(
        recurring_after.consecutive_failures,
        MAX_CONSECUTIVE_FAILURES - 1
    );
    let recurring_next = recurring_after
        .next_run
        .expect("recurring next_run recomputed");
    assert!(recurring_next > after_restart);
    assert_eq!(recurring_after.next_occurrence_at, Some(recurring_next));
}

#[test]
fn refresh_past_due_recomputes_stale_enabled_schedules_from_injected_clock() {
    const START: u64 = 1_700_000_000_000;
    let dir = tempfile::tempdir().unwrap();
    let clock = crate::cron::clock::MockClock::starting_at(START);
    let mut store =
        CronStore::new_with_path_and_clock(dir.path().join("crons.json"), clock.clone());

    let recurring = store
        .create(make_params("Stale hourly", "workspace", "0 * * * *"))
        .unwrap();
    let mut curator_params = make_params("Stale curator", "workspace", &(START + 1000).to_string());
    curator_params.oneshot = Some(true);
    curator_params.role = Some("curator".into());
    let curator = store.create(curator_params).unwrap();
    store.set_protected(&curator.id, true).unwrap();
    let mut disabled_params = make_params("Disabled hourly", "workspace", "0 * * * *");
    disabled_params.enabled = Some(false);
    let disabled = store.create(disabled_params).unwrap();

    let later = clock.advance_ms(3 * 60 * 60 * 1000);

    let prepared = store.prepare_refresh_past_due(&recurring.id);
    assert!(store.legacy(prepared).unwrap());
    let prepared = store.prepare_refresh_past_due(&curator.id);
    assert!(store.legacy(prepared).unwrap());
    let prepared = store.prepare_refresh_past_due(&disabled.id);
    assert!(!store.legacy(prepared).unwrap());

    let recurring_after = store.get(&recurring.id).unwrap();
    assert!(recurring_after.enabled);
    assert!(recurring_after.next_run.is_some_and(|next| next > later));
    assert_eq!(recurring_after.next_occurrence_at, recurring_after.next_run);

    let curator_after = store.get(&curator.id).unwrap();
    assert!(curator_after.enabled);
    assert_eq!(
        curator_after.next_run,
        Some(later + CuratorWindow::HOST.delay(None) * 1000)
    );
    assert_eq!(curator_after.next_occurrence_at, curator_after.next_run);

    let disabled_after = store.get(&disabled.id).unwrap();
    assert!(!disabled_after.enabled);
    assert_eq!(disabled_after.next_run, None);
}

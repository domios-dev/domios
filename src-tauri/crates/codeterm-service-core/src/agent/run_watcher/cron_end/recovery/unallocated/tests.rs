use super::*;
use crate::cron::{
    clock::MockClock,
    store::{CronChange, CronCreateParams, CronRunInfo, CronStorageOptions, CronStore},
};
use crate::service::test_fixture::ServiceFixture;
use codeterm_cron::occurrence::{FireDecision, Occurrence};
use std::sync::Arc;

fn admitted() -> (
    ServiceFixture,
    crate::CronState,
    Arc<MockClock>,
    String,
    Occurrence,
) {
    let fixture = ServiceFixture::new(crate::multiplexer::state::MultiplexerState::new().0);
    let storage = fixture.install_seeded_storage_desk();
    let clock = MockClock::starting_at(1_800_000_000_000);
    let cron = Arc::new(parking_lot::Mutex::new(
        CronStore::open_storage(
            &storage,
            fixture.temp.path().join("cron-logs"),
            clock.clone(),
            CronStorageOptions::default(),
            "fixture".into(),
        )
        .unwrap(),
    ));
    let params: CronCreateParams = serde_json::from_value(serde_json::json!({"name":"defer", "workspace_id":"workspace", "schedule":"in 1h", "task":"opaque task", "agent":"fixture", "oneshot":true, "jitter_max_ms":0})).unwrap();
    let job = commit(&cron, |store| store.prepare_create(params.clone()))
        .unwrap()
        .value;
    let occurrence = job.occurrence().unwrap();
    clock.set_ms(occurrence.due_at);
    fixture
        .service
        .run_watcher
        .reserve_cron_slot(&fixture.service, &cron, &job.id, "run")
        .unwrap();
    let run = CronRunInfo {
        run_id: "run".into(),
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        scheduled_occurrence_at: None,
        fired_at: Some(occurrence.due_at),
        late_by_ms: None,
        started_at: occurrence.due_at,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: None,
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    };
    commit(&cron, |store| {
        let prepared = store.prepare_scheduled_run(&job.id, occurrence, run.clone())?;
        let post = prepared
            .changes
            .iter()
            .find_map(|change| match change {
                CronChange::StartRun { job, .. } => Some(job),
                _ => None,
            })
            .unwrap();
        fixture
            .service
            .run_watcher
            .journal_unallocated_cron(post, "run", occurrence)?;
        Ok(prepared)
    })
    .unwrap();
    (fixture, cron, clock, job.id, occurrence)
}

#[test]
fn unallocated_occurrence_is_restored_before_orphan_reconciliation_and_fires_once() {
    let (_fixture, cron, clock, job, occurrence) = admitted();
    assert!(!cron.lock().get(&job).unwrap().enabled);
    let restored = RunWatcherRegistry::new();
    clock.set_ms(occurrence.due_at + 3_600_000);
    restored
        .restore_unallocated_crons_before_reconcile(&cron)
        .unwrap();
    let first = cron.lock().get(&job).unwrap().clone();
    assert!(first.enabled);
    assert_eq!(first.occurrence(), Some(occurrence));
    assert_eq!(first.consecutive_failures, 0);
    let deferred = first.last_run.as_ref().unwrap();
    assert_eq!(deferred.status, CronRunStatus::Cancelled);
    assert_eq!(deferred.fired_at, None);
    assert_eq!(deferred.tab_id, None);
    restored
        .restore_unallocated_crons_before_reconcile(&cron)
        .unwrap();
    assert_eq!(cron.lock().get(&job).unwrap(), &first);
    let mut run = deferred.clone();
    run.run_id = "after-restart".into();
    run.fired_at = Some(occurrence.due_at + 3_600_000);
    run.finished_at = None;
    run.cancel_reason = None;
    run.status = CronRunStatus::Running;
    run.summary = None;
    assert!(matches!(
        commit(&cron, |store| store.prepare_scheduled_run(
            &job,
            occurrence,
            run.clone()
        ))
        .unwrap()
        .value,
        Some(FireDecision::Fire { .. })
    ));
    assert_eq!(
        commit(&cron, |store| store.prepare_scheduled_run(
            &job,
            occurrence,
            run.clone()
        ))
        .unwrap()
        .value,
        None
    );
}

#[test]
fn allocation_and_unknown_phases_never_restore_an_occurrence() {
    for phase in [Phase::Allocating, Phase::Provisional, Phase::Unknown] {
        let (fixture, cron, _clock, job, _) = admitted();
        let registry = &fixture.service.run_watcher;
        registry.claim_cron_allocation(&job, "run").unwrap();
        if phase != Phase::Allocating {
            let mut record = registry.cron_record(&job, "run").unwrap();
            record.phase = phase;
            record.unknown_at = (phase == Phase::Unknown).then_some(Phase::Planned);
            registry.replace_cron_record(record).unwrap();
        }
        assert!(!registry
            .defer_unallocated_cron_for_shutdown(&cron, &job, "run")
            .unwrap());
        RunWatcherRegistry::new()
            .restore_unallocated_crons_before_reconcile(&cron)
            .unwrap();
        assert!(!cron.lock().get(&job).unwrap().enabled);
        assert_eq!(cron.lock().get(&job).unwrap().occurrence(), None);
    }
}

#[test]
fn owner_definition_change_is_not_overwritten_by_shutdown_deferral() {
    let (fixture, cron, _clock, job, _) = admitted();
    let patch: crate::cron::store::CronUpdateParams =
        serde_json::from_value(serde_json::json!({"enabled":false,"task":"replacement task"}))
            .unwrap();
    commit(&cron, |store| store.prepare_update(&job, patch.clone())).unwrap();
    assert!(fixture
        .service
        .run_watcher
        .defer_unallocated_cron_for_shutdown(&cron, &job, "run")
        .unwrap());
    let store = cron.lock();
    let job = store.get(&job).unwrap();
    assert!(!job.enabled);
    assert_eq!(job.task, "replacement task");
    assert_eq!(job.occurrence(), None);
    assert_eq!(job.consecutive_failures, 0);
    assert_eq!(
        job.last_run.as_ref().unwrap().status,
        CronRunStatus::Cancelled
    );
}

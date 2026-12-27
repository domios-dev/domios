use super::*;
use crate::cron::{
    clock::MockClock,
    store::{CronCreateParams, CronStorageOptions, CronStore},
};
use crate::service::test_fixture::ServiceFixture;

#[test]
fn shutdown_after_record_before_allocation_defers_the_original_occurrence() {
    let fixture = ServiceFixture::new(crate::multiplexer::state::MultiplexerState::new().0);
    let service = Arc::new(fixture.service.clone());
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
    let mut shutdown = None;
    let outcome = fire_job_with_spawn(&cron, &service, &fire_spec(&job), |_| {
        assert_eq!(
            cron.lock()
                .get(&job.id)
                .unwrap()
                .last_run
                .as_ref()
                .unwrap()
                .status,
            CronRunStatus::Running
        );
        shutdown = Some(crate::crash::arm_shutdown_for_test());
        Err("Server is shutting down".into())
    });
    assert_eq!(outcome, FireStart::Deferred);
    drop(shutdown);
    let store = cron.lock();
    let restored = store.get(&job.id).unwrap();
    assert!(restored.enabled);
    assert_eq!(restored.occurrence(), Some(occurrence));
    assert_eq!(restored.consecutive_failures, 0);
    assert_eq!(restored.last_run.as_ref().unwrap().fired_at, None);
    assert_eq!(restored.last_run.as_ref().unwrap().tab_id, None);
}

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use parking_lot::Mutex;

use crate::cron::clock::MockClock;
use crate::cron::store::{commit, CronCreateParams, CronStorageOptions, CronStore};
use crate::storage::{Storage, StorageConfig};

const TEST_DEADLINE: Duration = Duration::from_secs(3);
const TEST_START: u64 = 1_700_000_000_000;

#[test]
fn deferred_prepare_cron_does_not_spin_100ms_and_still_respects_other_jobs_and_fires_once() {
    let temp = tempfile::tempdir().unwrap();
    let storage = Storage::open(temp.path().join("instance"), StorageConfig::default())
        .expect("open typed storage");
    let clock = MockClock::starting_at(TEST_START);
    let cron = Arc::new(Mutex::new(
        CronStore::open_storage(
            &storage,
            temp.path().join("crons"),
            clock.clone(),
            CronStorageOptions::default(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
        .expect("hydrate cron store"),
    ));

    let due_params: CronCreateParams = serde_json::from_value(serde_json::json!({
        "name": "Due",
        "workspace_id": "workspace",
        "schedule": "* * * * *",
        "task": "run once",
        "agent": "fixture-agent",
        "jitter_max_ms": 0
    }))
    .unwrap();
    let job = commit(&cron, |store| store.prepare_create(due_params.clone()))
        .expect("create due cron job")
        .value;
    let slot1 = job.next_run.expect("enabled job schedule");
    clock.set_ms(slot1);

    let wait = super::tick_with(
        &cron,
        |spec| super::settle_prepared_cron(&spec.job_id, Ok(None::<()>), |_| unreachable!()),
        || {},
    );
    assert_eq!(wait, super::TickWait::Until(super::FAILURE_DEADLINE_MS));

    // Advance 55s inside the 10-minute stale window and add a second job due at slot1 + 60s (5s away).
    clock.set_ms(slot1 + 55_000);
    let other_params: CronCreateParams = serde_json::from_value(serde_json::json!({
        "name": "Other",
        "workspace_id": "workspace",
        "schedule": "* * * * *",
        "task": "run later",
        "agent": "fixture-agent",
        "jitter_max_ms": 0
    }))
    .unwrap();
    let other = commit(&cron, |store| store.prepare_create(other_params.clone()))
        .expect("create second cron job")
        .value;
    let other_due = other.next_run.expect("second job schedule");
    assert_eq!(other_due, slot1 + 60_000);

    let wait_with_other = super::tick_with(
        &cron,
        |spec| super::settle_prepared_cron(&spec.job_id, Ok(None::<()>), |_| unreachable!()),
        || {},
    );
    assert_eq!(wait_with_other, super::TickWait::Until(5_000));

    // Once the deferred job actually records a fire, it runs once and waits for the 5s slot.
    let fired = AtomicUsize::new(0);
    let wait_after_fire = super::tick_with(
        &cron,
        |spec| {
            assert_eq!(spec.job_id, job.id);
            fired.fetch_add(1, Ordering::SeqCst);
            let at = cron.lock().now_ms();
            super::record_scheduled_fire(
                &cron,
                &spec.job_id,
                "deferred-now-ready",
                spec.occurrence.unwrap(),
                Some(at),
            )
        },
        || {},
    );
    assert_eq!(fired.load(Ordering::SeqCst), 1);
    assert_eq!(wait_after_fire, super::TickWait::Until(5_000));

    // A follow-up tick before slot1 + 60s must not fire the job twice.
    let second_fired = AtomicUsize::new(0);
    let wait_repeat = super::tick_with(
        &cron,
        |_| {
            second_fired.fetch_add(1, Ordering::SeqCst);
            super::FireStart::Recorded
        },
        || {},
    );
    assert_eq!(second_fired.load(Ordering::SeqCst), 0);
    assert_eq!(wait_repeat, super::TickWait::Until(5_000));

    storage.shutdown().wait(TEST_DEADLINE).unwrap();
}

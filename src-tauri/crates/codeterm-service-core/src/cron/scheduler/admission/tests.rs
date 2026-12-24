use super::*;
use crate::cron::{
    clock::MockClock,
    store::{CronCreateParams, CronStorageOptions, CronStore},
};
use crate::service::test_fixture::ServiceFixture;

#[test]
fn fenced_occurrence_settles_exact_unspawned_reservation_after_writer_releases() {
    for applied in [false, true] {
        check_fenced_occurrence(applied, false);
    }
}

#[test]
fn failed_unspawned_journal_transition_preserves_exact_pending_reservation() {
    check_fenced_occurrence(true, true);
}

fn check_fenced_occurrence(applied: bool, fail_journal_transition: bool) {
    const NOW: u64 = 1_800_000_000_000;
    const RUN: &str = "unspawned";
    let bound = Duration::from_secs(5);
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let service = Arc::new(fixture.service.clone());
    let storage = fixture.install_seeded_storage_desk();
    let clock = MockClock::starting_at(NOW);
    let cron: CronState = Arc::new(parking_lot::Mutex::new(
        CronStore::open_storage(
            &storage,
            fixture.temp.path().join("cron-logs"),
            clock.clone(),
            CronStorageOptions::default(),
            "fixture".into(),
        )
        .unwrap(),
    ));
    assert!(service.set_ext(cron.clone()).is_ok());
    let params: CronCreateParams = serde_json::from_value(serde_json::json!({
        "name": "fenced", "workspace_id": "workspace", "schedule": "in 1h",
        "task": "fixture", "agent": "fixture", "oneshot": true, "jitter_max_ms": 0
    }))
    .unwrap();
    let job = commit(&cron, |store| store.prepare_create(params.clone()))
        .unwrap()
        .value;
    let other = commit(&cron, |store| {
        let mut other = params.clone();
        other.name = "still planned".into();
        store.prepare_create(other)
    })
    .unwrap()
    .value;
    service
        .run_watcher
        .reserve_cron_slot(&service, &cron, &other.id, "still-planned")
        .unwrap();
    let occurrence = job.occurrence().unwrap();
    clock.set_ms(occurrence.due_at);
    service
        .run_watcher
        .reserve_cron_slot(&service, &cron, &job.id, RUN)
        .unwrap();
    let (settled, receipt) = std::sync::mpsc::channel();
    cron.lock().set_fence_notifier(move || {
        let _ = settled.send(());
    });
    if !applied {
        storage
            .inject_fault(crate::storage::Fault::FailNextCommit)
            .wait(bound)
            .unwrap();
    }
    let hold = storage.hold_writer().unwrap();
    hold.wait_held(bound).unwrap();
    cron.lock().set_storage_deadline(Duration::ZERO);
    let outcome = record_scheduled_fire(&cron, &job.id, RUN, occurrence, Some(occurrence.due_at));
    assert_eq!(outcome, FireStart::Fenced);
    let journal = cron
        .lock()
        .terminal_recovery_root()
        .join(".terminal-owners.json");
    let original = fail_journal_transition.then(|| {
        let original = std::fs::read(&journal).unwrap();
        std::fs::write(&journal, b"temporarily changed journal").unwrap();
        original
    });
    assert_eq!(
        settle_unspawned(&cron, &service, &job.id, RUN, outcome),
        FireStart::Fenced
    );
    assert!(service
        .run_watcher
        .reserve_cron_slot(&service, &cron, &job.id, "replacement")
        .is_err());

    if let Some(original) = original {
        assert!(service
            .run_watcher
            .reserve_cron_slot(&service, &cron, &job.id, RUN)
            .is_err());
        assert!(service
            .run_watcher
            .claim_cron_allocation(&job.id, RUN)
            .is_err());
        assert_eq!(
            std::fs::read(&journal).unwrap(),
            b"temporarily changed journal"
        );
        std::fs::write(&journal, original).unwrap();
    }
    cron.lock().set_storage_deadline(bound);
    hold.release();
    receipt.recv_timeout(bound).unwrap();
    assert_eq!(settle_pending(&cron, &service), None);
    let expected = applied.then_some(CronRunStatus::Failed);
    assert_eq!(
        cron.lock()
            .run_receipt(&job.id, RUN)
            .map(|run| run.status.clone()),
        expected,
    );
    assert!(!cron.lock().run_is_active(&job.id, RUN));
    assert!(service
        .run_watcher
        .reserve_cron_slot(&service, &cron, &other.id, "must-wait")
        .is_err());
    service
        .run_watcher
        .reserve_cron_slot(&service, &cron, &job.id, "replacement")
        .unwrap();
}

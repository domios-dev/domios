use super::*;
use crate::cron::{
    clock::MockClock,
    store::{CronCreateParams, CronStorageOptions, CronStore},
};
use crate::service::test_fixture::ServiceFixture;

#[test]
fn fenced_occurrence_settles_exact_unspawned_reservation_after_writer_releases() {
    const NOW: u64 = 1_800_000_000_000;
    const RUN: &str = "unspawned";
    let bound = Duration::from_secs(5);
    for applied in [false, true] {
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
        let outcome =
            record_scheduled_fire(&cron, &job.id, RUN, occurrence, Some(occurrence.due_at));
        assert_eq!(outcome, FireStart::Fenced);
        assert_eq!(
            settle_unspawned(&cron, &service, &job.id, RUN, outcome),
            FireStart::Fenced
        );
        assert!(service
            .run_watcher
            .reserve_cron_slot(&service, &cron, &job.id, "replacement")
            .is_err());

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
        service
            .run_watcher
            .reserve_cron_slot(&service, &cron, &job.id, "replacement")
            .unwrap();
    }
}

use super::*;

#[test]
fn maintenance_cancels_immediately_without_waiting_for_initial_delay() {
    let dir = tempfile::tempdir().unwrap();
    let ledger = Arc::new(KpiLedger::open(dir.path()).unwrap());
    let stop = Arc::new((parking_lot::Mutex::new(false), parking_lot::Condvar::new()));
    let worker_stop = Arc::clone(&stop);
    let worker_ledger = Arc::clone(&ledger);
    let started = std::time::Instant::now();
    let handle = std::thread::spawn(move || {
        run_maintenance(
            worker_ledger,
            worker_stop,
            std::time::Duration::from_secs(60),
            15,
            std::time::Duration::ZERO,
            || 1_800_000_000,
        );
    });
    *stop.0.lock() = true;
    stop.1.notify_all();
    handle.join().unwrap();
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "shutdown must interrupt initial delay immediately"
    );
    // Dead indexes were not touched because shutdown interrupted before start.
    assert_eq!(
        ledger.drop_next_dead_index().unwrap(),
        Some("idx_kpi_events_plan")
    );
}

#[test]
fn maintenance_drops_dead_indexes_and_prunes_across_batches_when_reads_are_quiet() {
    let dir = tempfile::tempdir().unwrap();
    let ledger = Arc::new(KpiLedger::open(dir.path()).unwrap());
    let now = 1_800_000_000u64;
    let old_ts = now - KpiLedger::UNREAD_COORDINATION_RETENTION_SECS - 3_600;
    let events: Vec<KpiEventInput> = (0..1_250)
        .map(|index| KpiEventInput {
            plan_id: None,
            task_id: None,
            tab_id: format!("tab-{index}"),
            role: None,
            provider: "prov-a".into(),
            model: None,
            timestamp: old_ts,
            kind: KpiEventKind::Send,
            bytes: 64,
            tokens: None,
            dedup_key: None,
            workspace_id: None,
            tab_kind: None,
            team_id: None,
            effort: None,
            quota_weekly_pct: None,
            work_unit_id: None,
            duration_ms: None,
        })
        .collect();
    ledger.insert_many(&events).unwrap();

    let stop = Arc::new((parking_lot::Mutex::new(false), parking_lot::Condvar::new()));
    run_maintenance(
        Arc::clone(&ledger),
        stop,
        std::time::Duration::ZERO,
        15,
        std::time::Duration::ZERO,
        || now,
    );

    assert_eq!(ledger.drop_next_dead_index().unwrap(), None);
    assert!(ledger.list_all().unwrap().is_empty());
}

#[test]
fn maintenance_defers_drop_index_while_usage_reads_are_active() {
    let dir = tempfile::tempdir().unwrap();
    let ledger = Arc::new(KpiLedger::open(dir.path()).unwrap());
    // Trigger a live usage read so `last_read_at` is current.
    let _ = ledger.aggregate_token_usage_by_provider_model().unwrap();
    let read_at = ledger.last_read_at();
    assert!(read_at > 0);

    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let stop = Arc::new((parking_lot::Mutex::new(false), parking_lot::Condvar::new()));
    let worker_stop = Arc::clone(&stop);
    let worker_ledger = Arc::clone(&ledger);
    let handle = std::thread::spawn(move || {
        // Clock stays 1s after the read -> never reaches 15s quiet window;
        // cancellation interrupts the wait before any DROP INDEX runs.
        run_maintenance(
            worker_ledger,
            worker_stop,
            std::time::Duration::ZERO,
            15,
            std::time::Duration::ZERO,
            move || {
                let _ = entered_tx.send(());
                read_at + 1
            },
        );
    });
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap();
    *stop.0.lock() = true;
    stop.1.notify_all();
    handle.join().unwrap();

    assert_eq!(
        ledger.drop_next_dead_index().unwrap(),
        Some("idx_kpi_events_plan"),
        "active usage reads must defer DROP INDEX"
    );
}

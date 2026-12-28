use super::*;

fn warning_events(
    events: &mut tokio::sync::broadcast::Receiver<codeterm_events::SeqEvent>,
) -> usize {
    let mut created = 0;
    while let Ok(event) = events.try_recv() {
        if matches!(event.event, codeterm_events::SystemEvent::Generic { event_type, .. } if event_type == "notification-created")
        {
            created += 1;
        }
    }
    created
}

fn failed_tick(
    handle: &Handle,
    fixture: &ServiceFixture,
    lease: &Lease,
    environment: &crate::probe::environment::Environment,
) {
    let (_, diagnostic) = with_tools(environment.clone(), || {
        tick(handle, &fixture.service, lease)
    });
    let current = handle.store.lock().get(&lease.job.id).unwrap().clone();
    assert!(!current.machine.stopped, "{diagnostic:?}");
    assert!(current.machine.held.is_none(), "{diagnostic:?}");
    assert_eq!(
        current.last_reason.as_deref(),
        Some(sources::QUERY_FAILED),
        "{diagnostic:?}"
    );
    assert_eq!(current.progress.probe_state.as_deref(), Some("error"));
    assert_eq!(
        current.progress.last_probe_at,
        Some(handle.store.lock().clock.now_ms())
    );
    assert_eq!(deliveries(handle, &lease.job.id), 0);
    assert!(journal(handle, &lease.job.id)
        .iter()
        .any(|entry| entry.marker() == JournalMarker::Run
            && entry.state == JournalState::Failed
            && entry.reason.as_deref() == Some(sources::QUERY_FAILED)));
}

#[test]
fn source_query_outage_notifies_once_retries_after_restart_and_delivers_only_final_result() {
    let root = tempfile::tempdir().unwrap();
    let environment = tools(root.path());
    let (fixture, storage, handle, lease) = fixture(document("jobs"), root.path());
    let mut events = fixture.service.events.subscribe();
    reading(
        root.path(),
        json!({"status":"in_progress","conclusion":"","jobs":[]}),
    );
    std::fs::write(root.path().join("query-fails"), "outage").unwrap();
    for now in [1000, 2000, 3000] {
        handle.store.lock().clock = MockClock::starting_at(now);
        failed_tick(&handle, &fixture, &lease, &environment);
    }
    assert_eq!(warning_events(&mut events), 1);
    let notice_store = fixture.service.notif.lock();
    let notices = notice_store.list(false);
    assert_eq!(notices.len(), 1);
    let notice_id = notices[0].id.clone();
    assert!(notices[0].body.as_deref().unwrap().contains("next tick"));
    drop(notices);
    drop(notice_store);
    drop(handle);
    close(storage);
    let (storage, handle, lease) = reload(root.path());
    assert_eq!(
        lease.job.last_reason.as_deref(),
        Some(sources::QUERY_FAILED)
    );
    assert_eq!(lease.job.progress.last_probe_at, Some(3000));
    failed_tick(&handle, &fixture, &lease, &environment);
    assert_eq!(warning_events(&mut events), 0);
    assert_eq!(fixture.service.notif.lock().list(false)[0].id, notice_id);
    std::fs::remove_file(root.path().join("query-fails")).unwrap();
    run_reading(&handle, &fixture, &lease, &environment);
    assert!(fixture.service.notif.lock().list(false).is_empty());
    assert_eq!(deliveries(&handle, &lease.job.id), 0);
    assert_eq!(
        handle
            .store
            .lock()
            .get(&lease.job.id)
            .unwrap()
            .last_reason
            .as_deref(),
        Some("pending")
    );
    std::fs::write(root.path().join("query-fails"), "second outage").unwrap();
    failed_tick(&handle, &fixture, &lease, &environment);
    assert_eq!(warning_events(&mut events), 1);
    assert_ne!(fixture.service.notif.lock().list(false)[0].id, notice_id);
    std::fs::remove_file(root.path().join("query-fails")).unwrap();
    reading(
        root.path(),
        json!({"status":"completed","conclusion":"failure","jobs":[{"name":"a","conclusion":"failure"}]}),
    );
    run_reading(&handle, &fixture, &lease, &environment);
    assert_eq!(deliveries(&handle, &lease.job.id), 1);
    assert!(
        handle
            .store
            .lock()
            .get(&lease.job.id)
            .unwrap()
            .machine
            .stopped
    );
    assert!(fixture.service.notif.lock().list(false).is_empty());
    run_reading(&handle, &fixture, &lease, &environment);
    assert_eq!(deliveries(&handle, &lease.job.id), 1);
    drop(handle);
    close(storage);
}

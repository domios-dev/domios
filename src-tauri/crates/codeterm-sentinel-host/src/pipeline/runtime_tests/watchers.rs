use super::*;

mod mixed;
mod outage;

struct OwnedStorage(Option<Storage>);

impl Drop for OwnedStorage {
    fn drop(&mut self) {
        if let Some(storage) = self.0.take() {
            if let Err(error) = storage.shutdown().wait(storage::COMMIT_DEADLINE) {
                if std::thread::panicking() {
                    eprintln!("watcher Storage shutdown during unwind: {error}");
                } else {
                    panic!("watcher Storage shutdown: {error}");
                }
            }
        }
    }
}

fn fixture(document: Value, root: &Path) -> (ServiceFixture, OwnedStorage, Handle, Lease) {
    let (fixture, storage, handle, lease) = super::fixture(document, root);
    (fixture, OwnedStorage(Some(storage)), handle, lease)
}

fn close(storage: OwnedStorage) {
    drop(storage);
}

fn document(resource: &str) -> Value {
    json!({"schema_version":2,"kind":"pipeline","name":"finite-watch","owner":"tab",
        "trigger":{"type":"schedule","every":{"lit":"10s"}},
        "steps":[{"id":"source","uses":"github","with":{"repo":{"lit":"owner/repo"},"id":{"lit":42},"resource":{"lit":resource}},
                  "routes":{"done":"@stop","failing":"@stop","failed":"@stop"}}],
        "result":{"to":"notify"}})
}

fn tools(root: &Path) -> crate::probe::environment::Environment {
    let bin = root.join("bin");
    std::fs::create_dir(&bin).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let tool = bin.join("gh");
        std::fs::write(&tool, "#!/bin/sh\necho x >> probes\nif [ -f query-fails ]; then printf '%s\\n' 'query unavailable' >&2; exit 7; fi\nwhile IFS= read -r line; do printf '%s\\n' \"$line\"; done < source.json\n").unwrap();
        std::fs::set_permissions(tool, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let inherited = std::iter::once(("PATH".into(), bin.into_os_string()))
        .chain(std::env::var_os("SystemRoot").map(|root| ("SystemRoot".into(), root)));
    crate::probe::environment::Environment::for_command(inherited, None, &[])
}

fn reading(root: &Path, value: Value) {
    std::fs::write(root.join("source.json"), format!("{value}\n")).unwrap();
}

fn with_tools<T>(
    environment: crate::probe::environment::Environment,
    run: impl FnOnce() -> T,
) -> (T, Option<String>) {
    let prelude = cfg!(windows).then(|| r#"function gh { [IO.File]::AppendAllText((Join-Path $PWD 'probes'), "x`n"); if (Test-Path query-fails) { [Console]::Error.WriteLine('query unavailable'); exit 7 }; [Console]::Out.Write([IO.File]::ReadAllText((Join-Path $PWD 'source.json'))); }"#.into());
    crate::probe_env::with_command_environment_and_prelude(environment, prelude, run)
}

fn run_reading(
    handle: &Handle,
    fixture: &ServiceFixture,
    lease: &Lease,
    environment: &crate::probe::environment::Environment,
) {
    let (_, diagnostic) = with_tools(environment.clone(), || {
        tick(handle, &fixture.service, lease);
    });
    let entries = journal(handle, &lease.job.id);
    let source = entries
        .iter()
        .find(|entry| entry.step_name == "source" && entry.state != JournalState::Running);
    assert!(
        source.is_some_and(|entry| entry.state == JournalState::Done && entry.reason.is_none()),
        "source fixture did not produce a valid reading: {diagnostic:?}; {entries:#?}"
    );
}

fn deliveries(handle: &Handle, id: &str) -> usize {
    journal(handle, id)
        .iter()
        .filter(|entry| {
            entry.marker() == JournalMarker::Result
                && entry.outcome == Some(JournalOutcome::HandlerResult)
        })
        .count()
}

fn latest_receipt(handle: &Handle, id: &str) -> codeterm_storage::BlueprintJournalEntry {
    journal(handle, id)
        .into_iter()
        .filter(|entry| {
            entry.marker() == JournalMarker::Result
                && entry.outcome == Some(JournalOutcome::HandlerResult)
        })
        .max_by_key(|entry| entry.entry_id)
        .expect("confirmed result receipt")
}

fn reload(root: &Path) -> (OwnedStorage, Handle, Lease) {
    let storage = Storage::open(&root.join("storage"), StorageConfig::default()).unwrap();
    let store = Store::with_storage(&storage, MockClock::starting_at(1_000_000));
    let job = store.jobs[0].clone();
    let handle = crate::scheduler::fixture_handle_without_app(store);
    let lease = Lease {
        job,
        cancelled: Default::default(),
        event: None,
    };
    (OwnedStorage(Some(storage)), handle, lease)
}

#[test]
fn blueprint_watcher_pending_final_once_stopped_after_ticks_and_restart() {
    for conclusion in ["success", "failure"] {
        let root = tempfile::tempdir().unwrap();
        let environment = tools(root.path());
        let (fixture, storage, handle, lease) = fixture(document("jobs"), root.path());
        reading(
            root.path(),
            json!({"status":"in_progress","conclusion":"","jobs":[]}),
        );
        run_reading(&handle, &fixture, &lease, &environment);
        assert_eq!(deliveries(&handle, &lease.job.id), 0);
        assert!(journal(&handle, &lease.job.id)
            .iter()
            .any(|entry| entry.reason.as_deref() == Some("skip:source_pending")));
        reading(
            root.path(),
            json!({"status":"completed","conclusion":conclusion,"jobs":[]}),
        );
        run_reading(&handle, &fixture, &lease, &environment);
        assert_eq!(deliveries(&handle, &lease.job.id), 1);
        let current = handle.store.lock().get(&lease.job.id).unwrap().clone();
        assert!(current.machine.stopped);
        assert_eq!(current.last_reason.as_deref(), Some("source_finished"));
        run_reading(&handle, &fixture, &lease, &environment);
        drop(handle);
        close(storage);
        let (storage, handle, restored) = reload(root.path());
        assert!(restored.job.machine.stopped);
        run_reading(&handle, &fixture, &restored, &environment);
        assert_eq!(deliveries(&handle, &restored.job.id), 1);
        assert_eq!(
            std::fs::read_to_string(root.path().join("probes"))
                .unwrap()
                .lines()
                .count(),
            2
        );
        drop(handle);
        close(storage);
    }
}

#[test]
fn blueprint_watcher_same_failure_once_new_job_again_across_retention_and_restart() {
    let root = tempfile::tempdir().unwrap();
    let environment = tools(root.path());
    let (fixture, storage, handle, lease) = fixture(document("run"), root.path());
    reading(
        root.path(),
        json!({"status":"in_progress","conclusion":"","jobs":[{"name":"a","conclusion":"failure"}]}),
    );
    run_reading(&handle, &fixture, &lease, &environment);
    assert_eq!(deliveries(&handle, &lease.job.id), 1);
    let first_receipt = latest_receipt(&handle, &lease.job.id);
    run_reading(&handle, &fixture, &lease, &environment);
    for index in 0..34 {
        assert!(write_journal(
            &handle,
            &lease.job,
            BlueprintJournalWrite::CloseRun {
                run_id: format!("quiet-tick-{index}"),
                state: JournalState::Skipped,
                outcome: "skipped".into(),
                at_ms: 2000 + index,
                reason: Some("skip:source_unchanged".into()),
            }
        ));
    }
    assert_eq!(deliveries(&handle, &lease.job.id), 1);
    drop(handle);
    close(storage);
    let (storage, handle, restored) = reload(root.path());
    run_reading(&handle, &fixture, &restored, &environment);
    assert_eq!(deliveries(&handle, &restored.job.id), 1);
    assert_eq!(
        latest_receipt(&handle, &restored.job.id).entry_id,
        first_receipt.entry_id
    );
    reading(
        root.path(),
        json!({"status":"in_progress","conclusion":"","jobs":[{"name":"a","conclusion":"failure"},{"name":"b","conclusion":"timed_out"}]}),
    );
    run_reading(&handle, &fixture, &restored, &environment);
    let changed_receipt = latest_receipt(&handle, &restored.job.id);
    assert!(changed_receipt.entry_id > first_receipt.entry_id);
    assert_ne!(changed_receipt.run_id, first_receipt.run_id);
    assert_ne!(changed_receipt.body_ref, first_receipt.body_ref);
    assert!(journal(&handle, &restored.job.id)
        .iter()
        .any(|entry| entry.run_id == changed_receipt.run_id
            && entry.step_name == "source"
            && entry.evidence["ports"]["outputs"]["out"]["preview"]
                .as_str()
                .is_some_and(|preview| preview.contains("\"name\":\"b\""))));
    run_reading(&handle, &fixture, &restored, &environment);
    assert_eq!(
        latest_receipt(&handle, &restored.job.id).entry_id,
        changed_receipt.entry_id
    );
    assert!(
        !handle
            .store
            .lock()
            .get(&restored.job.id)
            .unwrap()
            .machine
            .stopped
    );
    drop(handle);
    close(storage);
}

#[test]
fn blueprint_watcher_repeating_command_and_runner_source_deliver_identical_results() {
    for recurring_source in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let environment = tools(root.path());
        let mut doc = document("run");
        doc["steps"][0] = if recurring_source {
            json!({"id":"source","uses":"github","with":{"repo":{"lit":"owner/repo"},"resource":{"lit":"runners"}},"routes":{"offline":"@stop"}})
        } else {
            json!({"id":"source","run":{"lit":"echo identical"}})
        };
        reading(root.path(), json!({"runners":[]}));
        let (fixture, storage, handle, lease) = fixture(doc, root.path());
        for _ in 0..3 {
            run_reading(&handle, &fixture, &lease, &environment);
        }
        assert_eq!(deliveries(&handle, &lease.job.id), 3);
        assert!(
            !handle
                .store
                .lock()
                .get(&lease.job.id)
                .unwrap()
                .machine
                .stopped
        );
        drop(handle);
        close(storage);
    }
}

#[test]
fn blueprint_watcher_recorded_final_recovers_stop_without_redelivery_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let environment = tools(root.path());
    let (fixture, storage, handle, lease) = fixture(document("pr_checks"), root.path());
    reading(
        root.path(),
        json!({"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}]}),
    );
    let (completion, _) =
        run_recorded_with_environment(&handle, &fixture, &lease, environment.clone());
    assert_eq!(completion.reason.as_str(), "source_finished");
    assert!(
        !handle
            .store
            .lock()
            .get(&lease.job.id)
            .unwrap()
            .machine
            .stopped
    );
    drop(handle);
    close(storage);
    let (storage, handle, restored) = reload(root.path());
    run_reading(&handle, &fixture, &restored, &environment);
    assert!(
        handle
            .store
            .lock()
            .get(&restored.job.id)
            .unwrap()
            .machine
            .stopped
    );
    assert_eq!(deliveries(&handle, &restored.job.id), 1);
    assert_eq!(
        std::fs::read_to_string(root.path().join("probes"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    drop(handle);
    close(storage);
}

#[test]
fn blueprint_watcher_failed_delivery_keeps_watching_until_a_result_is_confirmed() {
    let root = tempfile::tempdir().unwrap();
    let environment = tools(root.path());
    let mut doc = document("run");
    doc["result"]["to"] = json!("tab:missing");
    let (fixture, storage, handle, lease) = fixture(doc, root.path());
    reading(
        root.path(),
        json!({"status":"completed","conclusion":"success","jobs":[]}),
    );
    run_reading(&handle, &fixture, &lease, &environment);
    assert!(
        !handle
            .store
            .lock()
            .get(&lease.job.id)
            .unwrap()
            .machine
            .stopped
    );
    assert_eq!(deliveries(&handle, &lease.job.id), 0);
    assert!(journal(&handle, &lease.job.id)
        .iter()
        .any(|entry| entry.reason.as_deref() == Some("result_target_unresolved")));
    drop(handle);
    close(storage);
}

fn run_recorded_with_environment(
    handle: &Handle,
    fixture: &ServiceFixture,
    lease: &Lease,
    environment: crate::probe::environment::Environment,
) -> (RunCompletion, String) {
    with_tools(environment, || {
        run_recorded(handle, &fixture.service, lease, "crash-before-stop")
    })
    .0
}

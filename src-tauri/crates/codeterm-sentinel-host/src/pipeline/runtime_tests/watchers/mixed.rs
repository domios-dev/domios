use super::*;

fn mixed_document() -> Value {
    let mut document = document("jobs");
    document["steps"][0]["routes"]["done"] = json!("@next");
    document["steps"][0]["routes"]["failing"] = json!("@next");
    #[cfg(windows)]
    let command = "[Console]::Out.Write([IO.File]::ReadAllText('probe.txt'))";
    #[cfg(unix)]
    let command = "while IFS= read -r line; do printf '%s\\n' \"$line\"; done < probe.txt";
    document["steps"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"probe","run":{"lit":command}}));
    document
}

#[test]
fn finite_reading_with_independent_command_reports_each_tick_and_after_restart() {
    for (status, jobs) in [
        ("completed", json!([])),
        ("in_progress", json!([{"name":"a","conclusion":"failure"}])),
    ] {
        let root = tempfile::tempdir().unwrap();
        let environment = tools(root.path());
        let (fixture, storage, handle, lease) = fixture(mixed_document(), root.path());
        assert!(!watcher::eligible(&lease.job));
        reading(
            root.path(),
            json!({"status":status,"conclusion":"failure","jobs":jobs}),
        );
        for value in ["first", "second", "second"] {
            std::fs::write(root.path().join("probe.txt"), format!("{value}\n")).unwrap();
            run_reading(&handle, &fixture, &lease, &environment);
        }
        assert_eq!(deliveries(&handle, &lease.job.id), 3);
        let entries = journal(&handle, &lease.job.id);
        assert!(entries.iter().any(|entry| entry.step_name == "probe"
            && entry.evidence["ports"]["outputs"]["out"]["preview"]
                .as_str()
                .is_some_and(|value| value.contains("second"))));
        assert!(entries
            .iter()
            .filter(|entry| entry.marker() == JournalMarker::Result)
            .all(|entry| !entry.evidence.contains_key("source_lifecycle")));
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
        let (storage, handle, lease) = reload(root.path());
        run_reading(&handle, &fixture, &lease, &environment);
        assert_eq!(deliveries(&handle, &lease.job.id), 4);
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
fn unexecuted_independent_probe_disqualifies_finite_completion() {
    let root = tempfile::tempdir().unwrap();
    let environment = tools(root.path());
    let mut document = mixed_document();
    document["steps"][0]["routes"]["done"] = json!("@stop");
    let (fixture, storage, handle, lease) = fixture(document, root.path());
    assert!(!watcher::eligible(&lease.job));
    reading(
        root.path(),
        json!({"status":"completed","conclusion":"success","jobs":[]}),
    );
    for _ in 0..2 {
        run_reading(&handle, &fixture, &lease, &environment);
    }
    assert_eq!(deliveries(&handle, &lease.job.id), 2);
    assert!(
        !handle
            .store
            .lock()
            .get(&lease.job.id)
            .unwrap()
            .machine
            .stopped
    );
    assert!(!journal(&handle, &lease.job.id)
        .iter()
        .any(|entry| entry.step_name == "probe"));
    drop(handle);
    close(storage);
}

#[test]
fn bundled_github_recipe_still_delivers_final_once_and_stops() {
    let path = codeterm_service_core::test_support::fixture_manifest_dir()
        .join("../../../resources/blueprints/github.yaml");
    let source = std::fs::read_to_string(&path).unwrap();
    let document =
        codeterm_blueprint_types::blueprint_document::parse(path.to_str().unwrap(), &source)
            .unwrap()
            .document;
    let mut document = document
        .bind(&[
            "repo=owner/repo".into(),
            "id=42".into(),
            "resource=jobs".into(),
        ])
        .unwrap();
    document["owner"] = json!("tab");
    document["result"]["to"] = json!("notify");
    let root = tempfile::tempdir().unwrap();
    let environment = tools(root.path());
    let (fixture, storage, handle, lease) = fixture(document, root.path());
    assert!(watcher::eligible(&lease.job));
    reading(
        root.path(),
        json!({"status":"completed","conclusion":"success","jobs":[]}),
    );
    for _ in 0..2 {
        with_tools(environment.clone(), || {
            tick(&handle, &fixture.service, &lease)
        });
    }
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
    assert_eq!(
        handle
            .store
            .lock()
            .get(&lease.job.id)
            .unwrap()
            .last_reason
            .as_deref(),
        Some("source_finished")
    );
    drop(handle);
    close(storage);
}

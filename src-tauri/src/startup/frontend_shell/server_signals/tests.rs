use super::*;

fn root() -> PathBuf {
    std::env::temp_dir().join("opaque-root-41")
}

#[test]
fn only_events_on_the_named_files_wake_the_wait() {
    let targets = vec![
        root().join("data").join("opaque-marker-1"),
        root().join("resources").join("opaque-helper-2"),
    ];
    assert!(touches_target(
        &[root().join("data").join("opaque-marker-1")],
        &targets
    ));
    assert!(touches_target(
        &[
            root().join("data").join("opaque-log-3"),
            root().join("resources").join("opaque-helper-2"),
        ],
        &targets
    ));
    assert!(!touches_target(
        &[root().join("data").join("opaque-log-3")],
        &targets
    ));
    assert!(!touches_target(&[], &targets));
}

#[test]
fn each_parent_directory_is_watched_once() {
    let targets = vec![
        root().join("resources").join("opaque-helper-2"),
        root().join("resources").join("opaque-manifest-4"),
        root().join("data").join("opaque-marker-1"),
    ];
    assert_eq!(
        watch_directories(&targets),
        vec![root().join("resources"), root().join("data")]
    );
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn case_insensitive_file_systems_match_event_paths_by_case() {
    let targets = vec![root().join("Data").join("Opaque-Marker-1")];
    assert!(touches_target(
        &[root().join("data").join("opaque-marker-1")],
        &targets
    ));
}

#[tokio::test]
async fn a_change_to_a_named_file_wakes_the_wait_once_per_burst() {
    let directory = tempfile::tempdir().unwrap();
    let target = directory.path().join("opaque-marker-1");
    let mut signals = ServerSignals::watch(vec![target.clone()]).unwrap();
    std::fs::write(&target, b"1").unwrap();
    std::fs::write(&target, b"2").unwrap();
    std::fs::remove_file(&target).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), signals.next())
        .await
        .expect("file event wakes the wait")
        .expect("watcher stays alive");
}

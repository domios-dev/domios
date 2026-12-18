use super::*;

fn attempt(data: &Path) {
    begin(
        data,
        &InstallAttempt {
            before_build: "old".into(),
            installer: "setup.exe".into(),
        },
    )
    .unwrap();
}

#[test]
fn an_unchanged_build_reports_the_reason_and_keeps_the_installer_for_retry() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path());
    std::fs::write(exit_code_path(dir.path()), "2\r\n").unwrap();

    let result = settle(dir.path(), "old", Some("x.exe (PID 7) holds a file"))
        .unwrap()
        .unwrap();

    assert!(!result.installed);
    assert_eq!(result.reason.as_deref(), Some("x.exe (PID 7) holds a file"));
    assert_eq!(result.installer, Some("setup.exe".into()));
    assert_eq!(read_result(dir.path()).unwrap(), Some(result));
    assert_eq!(settle(dir.path(), "old", None).unwrap(), None);
}

#[test]
fn only_a_changed_build_counts_as_installed() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path());
    std::fs::write(exit_code_path(dir.path()), "2").unwrap();

    let result = settle(dir.path(), "new", None).unwrap().unwrap();

    assert!(result.installed);
    assert_eq!(result.reason, None);
    assert_eq!(result.installer, None);
}

#[test]
fn a_missing_refusal_falls_back_to_the_exit_code() {
    for (exit_code, expected) in [
        (Some(2), "exit code 2"),
        (Some(0), "the same"),
        (None, "did not report"),
    ] {
        assert!(local_failure_reason(Some(" "), exit_code).contains(expected));
    }
}

use super::*;

const STARTED: u64 = 1_000;

fn attempt(data: &Path, failure: Option<&str>) {
    begin(
        data,
        &InstallAttempt {
            before_build: "old".into(),
            installer: "setup.exe".into(),
            started_at_ms: STARTED,
            failure: failure.map(str::to_owned),
        },
    )
    .unwrap();
}

fn exited(data: &Path, code: &str) {
    std::fs::write(exit_code_path(data), code).unwrap();
}

#[test]
fn an_unchanged_build_reports_the_reason_and_keeps_the_installer_for_retry() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path(), None);
    exited(dir.path(), "2\r\n");

    let result = settle(
        dir.path(),
        "old",
        Some("x.exe (PID 7) holds a file"),
        STARTED,
    )
    .unwrap()
    .unwrap();

    assert!(!result.installed && !result.same_build);
    assert_eq!(
        result.notice().as_deref(),
        Some("x.exe (PID 7) holds a file")
    );
    assert_eq!(result.installer, Some("setup.exe".into()));
    assert_eq!(read_result(dir.path()).unwrap(), Some(result));
    assert_eq!(settle(dir.path(), "old", None, STARTED).unwrap(), None);
}

#[test]
fn an_installer_still_running_is_left_for_a_later_start() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path(), None);
    let late = STARTED + ATTEMPT_AGE_LIMIT_MS;

    assert_eq!(settle(dir.path(), "old", None, late - 1).unwrap(), None);
    assert!(attempt_path(dir.path()).exists());

    let result = settle(dir.path(), "old", None, late).unwrap().unwrap();
    assert!(result.reason.unwrap().contains("did not report"));
}

#[test]
fn a_successful_installer_over_its_own_build_offers_no_retry() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path(), None);
    exited(dir.path(), "0");

    let result = settle(dir.path(), "old", None, STARTED).unwrap().unwrap();

    assert!(result.same_build && !result.installed);
    assert_eq!(result.installer, None);
    assert!(result.notice().unwrap().contains(SAME_BUILD_KIND));
}

#[test]
fn a_known_launch_failure_is_reported_without_an_exit_code() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path(), Some("opaque launch failure"));

    let result = settle(dir.path(), "old", Some("stale refusal"), STARTED)
        .unwrap()
        .unwrap();

    assert_eq!(result.reason.as_deref(), Some("opaque launch failure"));
    assert_eq!(result.installer, Some("setup.exe".into()));
}

#[test]
fn only_a_changed_build_counts_as_installed() {
    let dir = tempfile::tempdir().unwrap();
    attempt(dir.path(), None);

    let result = settle(dir.path(), "new", None, STARTED).unwrap().unwrap();

    assert!(result.installed);
    assert_eq!(result.reason, None);
    assert_eq!(result.installer, None);
}

#[test]
fn a_new_attempt_and_an_abandoned_one_leave_nothing_behind() {
    let dir = tempfile::tempdir().unwrap();
    let old = InstallResult::judge("old".into(), "old", Some("setup.exe".into()), String::new);
    write_result(dir.path(), &old).unwrap();

    attempt(dir.path(), None);
    assert_eq!(read_result(dir.path()).unwrap(), None);
    abandon(dir.path()).unwrap();
    assert_eq!(settle(dir.path(), "old", None, u64::MAX).unwrap(), None);
}

#[test]
fn callers_see_only_the_running_build_and_never_the_installer_path() {
    let result = InstallResult::judge("old".into(), "old", Some("setup.exe".into()), String::new);

    assert_eq!(result.clone().report_for("old").unwrap().installer, None);
    assert_eq!(result.report_for("later"), None);
}

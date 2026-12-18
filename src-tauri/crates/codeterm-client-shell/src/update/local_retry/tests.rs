use super::*;

fn result(after_build: &str, installer: Option<&str>) -> InstallResult {
    InstallResult::judge(
        "old".into(),
        after_build,
        installer.map(PathBuf::from),
        || "opaque reason".into(),
    )
}

#[test]
fn only_the_failed_local_install_of_the_running_build_is_rerun() {
    assert_eq!(
        installer_to_retry(Some(result("old", Some("setup.exe"))), "old"),
        Some("setup.exe".into())
    );
    for (outcome, running) in [
        (None, "old"),
        (Some(result("old", None)), "old"),
        (Some(result("new", Some("setup.exe"))), "new"),
        (Some(result("old", Some("setup.exe"))), "later"),
    ] {
        assert_eq!(installer_to_retry(outcome, running), None);
    }
}

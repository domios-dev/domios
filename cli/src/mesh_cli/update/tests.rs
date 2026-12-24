use super::*;

#[test]
fn legacy_peer_http_200_updating_triggers_status_observation_and_catches_attachment_error() {
    let legacy_install = serde_json::json!({
        "status": "updating",
        "message": "Checking for the latest version. App will restart if an update is available."
    });
    assert_eq!(
        classify_mesh_install_response(&legacy_install, Some("1.23.3")),
        MeshInstallOutcome::ObserveStatus {
            after_phase: "checking".into()
        }
    );

    let failed_status = serde_json::json!({
        "phase": "error",
        "last_error": "the server attachment is unavailable",
        "current_version": "1.23.0"
    });
    let outcome = classify_mesh_status_response(&failed_status, Some("1.23.3"));
    match outcome {
        MeshInstallOutcome::Failed(failure) => {
            assert_eq!(
                failure.code,
                InstallFailureCode::ServerAttachmentUnavailable
            );
            assert!(failure.recovery.contains("Relaunch"));
        }
        other => panic!("expected Failed, got {other:?}"),
    }
}

#[test]
fn confirmed_relaunching_handoff_is_a_started_handoff_never_a_verified_success() {
    let handoff = serde_json::json!({
        "status": "updating",
        "handoff": "relaunching",
        "message": "opaque hand-off text"
    });
    assert_eq!(
        classify_mesh_install_response(&handoff, Some("1.23.3")),
        MeshInstallOutcome::HandoffStarted {
            target_version: Some("1.23.3".into()),
            message: "opaque hand-off text".into(),
        }
    );
    let applying = serde_json::json!({ "phase": "applying" });
    assert!(matches!(
        classify_mesh_status_response(&applying, Some("1.23.3")),
        MeshInstallOutcome::HandoffStarted { .. }
    ));
}

#[test]
fn a_started_handoff_reports_one_successful_json_document_and_exit_zero() {
    let check = serde_json::json!({ "current_version": "1.23.0", "latest_version": "1.23.3" });
    let reply = serde_json::json!({ "status": "updating", "handoff": "relaunching" });
    let outcome = MeshInstallOutcome::HandoffStarted {
        target_version: Some("1.23.3".into()),
        message: "opaque hand-off text".into(),
    };
    let (report, exit) = mesh_install_report("peer-a", &check, Some(&reply), &outcome);
    assert_eq!(exit, 0);
    assert_eq!(report["ok"], true);
    assert_eq!(report["status"], "relaunching");
    assert_eq!(report["verified"], false);
    assert_eq!(report["target_version"], "1.23.3");
    assert_eq!(report["peer"], "peer-a");
    assert_eq!(report["check"], check);
    assert_eq!(report["reply"], reply);
}

#[test]
fn a_peer_report_names_the_installed_builds_its_status_shows() {
    let before = serde_json::json!({ "current_build": "old" });
    let after = serde_json::json!({
        "current_build": "new",
        "last_install": { "before_build": "old", "after_build": "new", "installed": true }
    });
    let mut report = serde_json::json!({});
    super::add_install_builds(&mut report, Some(&before), Some(&after));
    assert_eq!(report["installed_build_before"], "old");
    assert_eq!(report["installed_build_after"], "new");
    assert_eq!(report["last_install"], after["last_install"]);

    let mut unobserved = serde_json::json!({});
    super::add_install_builds(&mut unobserved, Some(&after), Some(&after));
    assert!(unobserved.get("last_install").is_none());
    super::add_install_builds(&mut unobserved, Some(&before), None);
    assert_eq!(unobserved["installed_build_after"], serde_json::Value::Null);
}

#[test]
fn an_unverifiable_peer_ending_still_reports_failure_and_exit_two() {
    let outcome = MeshInstallOutcome::RestartingUnverified {
        target_version: Some("1.23.3".into()),
        message: "opaque ending".into(),
    };
    let (report, exit) = mesh_install_report("peer-a", &serde_json::json!({}), None, &outcome);
    assert_eq!(exit, 2);
    assert_eq!(report["ok"], false);
    assert_eq!(report["status"], "unverified");
    let (up_to_date, exit) = mesh_install_report(
        "peer-a",
        &serde_json::json!({}),
        None,
        &MeshInstallOutcome::UpToDate,
    );
    assert_eq!(
        (up_to_date["ok"].clone(), exit),
        (serde_json::json!(true), 0)
    );
}

#[test]
fn verified_peer_status_and_up_to_date_report_clean_outcomes() {
    assert_eq!(
        classify_mesh_install_response(&serde_json::json!({"status": "up_to_date"}), None),
        MeshInstallOutcome::UpToDate
    );
    let verified = serde_json::json!({
        "phase": "success",
        "current_version": "1.23.3",
        "native_update": {
            "phase": {
                "phase": "verified",
                "payload": { "version": "1.23.3" }
            }
        }
    });
    assert_eq!(
        classify_mesh_status_response(&verified, Some("1.23.3")),
        MeshInstallOutcome::Verified {
            version: "1.23.3".into()
        }
    );
    let unverified_success = serde_json::json!({
        "phase": "success",
        "current_version": "1.23.0"
    });
    assert!(matches!(
        classify_mesh_status_response(&unverified_success, Some("1.23.3")),
        MeshInstallOutcome::RestartingUnverified { .. }
    ));
}

#[test]
fn a_plain_peer_install_applies_unless_a_package_manager_owns_it() {
    let native = serde_json::json!({"update_available": true, "update_command": null});
    assert_eq!(mesh_install_step(&native, false), MeshInstallStep::Install);
    let managed = serde_json::json!({"update_available": true, "update_command": "opaque upgrade"});
    assert_eq!(
        mesh_install_step(&managed, false),
        MeshInstallStep::RunCommand("opaque upgrade".into())
    );
    let current = serde_json::json!({"update_available": false});
    assert_eq!(
        mesh_install_step(&current, false),
        MeshInstallStep::UpToDate
    );
    assert_eq!(mesh_install_step(&current, true), MeshInstallStep::Install);
}

#[test]
fn peer_idle_without_no_update_receipt_is_a_failure() {
    let idle = serde_json::json!({ "phase": "idle", "current_version": "1.23.0" });
    assert!(matches!(
        classify_mesh_status_response(&idle, Some("1.23.3")),
        MeshInstallOutcome::Failed(_)
    ));
    let no_update = serde_json::json!({
        "phase": "idle",
        "current_version": "1.23.3",
        "native_update": { "phase": { "phase": "no_update" } }
    });
    assert_eq!(
        classify_mesh_status_response(&no_update, Some("1.23.3")),
        MeshInstallOutcome::UpToDate
    );
}

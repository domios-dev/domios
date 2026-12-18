//! Two-step `update install` over mesh: force-check, trigger install,
//! and report the peer's real outcome instead of assuming HTTP 200 succeeded.

use codeterm_types::native_update::apply::{
    InstallFailureCode, InstallHandoffFailure, VERSION_CHECK_COMMAND,
};

use crate::UpdateAction;

use super::relay::{mesh_relay_invoke_result, MeshSpawnFailure};

const MAX_LEGACY_STATUS_STEPS: usize = 4;

fn peer_recovery() -> String {
    format!("Run `{VERSION_CHECK_COMMAND} --mesh <peer>` and relaunch the peer app if the new version is not running.")
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MeshInstallStep {
    UpToDate,
    /// A package manager owns this install; the peer's updater cannot replace it.
    RunCommand(String),
    Install,
}

pub(crate) fn mesh_install_step(
    check: &serde_json::Value,
    has_manifest_override: bool,
) -> MeshInstallStep {
    // The check reads the default manifest, so it cannot veto an explicit override.
    if has_manifest_override {
        return MeshInstallStep::Install;
    }
    if check["update_available"].as_bool() != Some(true) {
        return MeshInstallStep::UpToDate;
    }
    match check["update_command"].as_str() {
        Some(command) => MeshInstallStep::RunCommand(command.to_owned()),
        None => MeshInstallStep::Install,
    }
}

/// Resolve update subcommands and top-level update options to a concrete UpdateAction.
pub(crate) fn resolve_update_action(
    action: Option<&UpdateAction>,
    manifest_url: Option<String>,
    after_update: Option<String>,
) -> UpdateAction {
    match action {
        Some(UpdateAction::Check { force }) => UpdateAction::Check { force: *force },
        Some(UpdateAction::Install {
            auto,
            manifest_url: action_manifest_url,
            from_file,
            continue_prompt,
            continue_tab,
            no_continue,
            after_update: action_after_update,
        }) => UpdateAction::Install {
            auto: *auto,
            manifest_url: action_manifest_url.clone().or(manifest_url),
            from_file: from_file.clone(),
            continue_prompt: continue_prompt.clone(),
            continue_tab: continue_tab.clone(),
            no_continue: *no_continue,
            after_update: action_after_update.clone().or(after_update),
        },
        None => UpdateAction::Check { force: false },
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MeshInstallOutcome {
    UpToDate,
    Verified {
        version: String,
    },
    ObserveStatus {
        after_phase: String,
    },
    /// The peer started its installer; the replacement verifies itself after the restart.
    HandoffStarted {
        target_version: Option<String>,
        message: String,
    },
    /// The peer ended without a hand-off or a verified replacement this command can name.
    RestartingUnverified {
        target_version: Option<String>,
        message: String,
    },
    Failed(InstallHandoffFailure),
}

fn verified_peer_version(body: &serde_json::Value) -> Option<String> {
    let phase = &body["native_update"]["phase"];
    let version = phase["payload"]["version"].as_str()?;
    (phase["phase"] == "verified" && body["current_version"].as_str() == Some(version))
        .then(|| version.to_owned())
}

pub(crate) fn classify_mesh_install_response(
    body: &serde_json::Value,
    target_version: Option<&str>,
) -> MeshInstallOutcome {
    let status = body.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let phase = body.get("phase").and_then(|v| v.as_str()).unwrap_or("");
    if body.get("ok").and_then(|v| v.as_bool()) == Some(false)
        || phase == "error"
        || matches!(
            status,
            "error" | "failed" | "blocked" | "elevation_required"
        )
    {
        if let Ok(existing) = serde_json::from_value::<InstallHandoffFailure>(body.clone()) {
            return MeshInstallOutcome::Failed(existing);
        }
        let raw = body
            .get("message")
            .and_then(|v| v.as_str())
            .or_else(|| body.get("last_error").and_then(|v| v.as_str()))
            .or_else(|| body.get("error").and_then(|v| v.as_str()))
            .unwrap_or(status);
        return MeshInstallOutcome::Failed(InstallHandoffFailure::classify(raw));
    }
    match status {
        "up_to_date" | "no_update" => MeshInstallOutcome::UpToDate,
        "already_in_flight" => MeshInstallOutcome::ObserveStatus {
            after_phase: String::new(),
        },
        "updating" | "scheduled" => {
            if body.get("handoff").and_then(|v| v.as_str()) == Some("relaunching") {
                MeshInstallOutcome::HandoffStarted {
                    target_version: target_version.map(str::to_owned),
                    message: body
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or(
                            "Installer handoff started; replacement version is not yet verified.",
                        )
                        .to_owned(),
                }
            } else {
                // Legacy peer returned 200 before executing; observe status to catch immediate failures.
                MeshInstallOutcome::ObserveStatus {
                    after_phase: "checking".into(),
                }
            }
        }
        other => MeshInstallOutcome::Failed(InstallHandoffFailure {
            code: InstallFailureCode::InstallHandoffFailed,
            message: format!("Peer returned unexpected install status: '{other}'."),
            recovery: peer_recovery(),
            detail: None,
        }),
    }
}

pub(crate) fn classify_mesh_status_response(
    body: &serde_json::Value,
    target_version: Option<&str>,
) -> MeshInstallOutcome {
    let phase = body.get("phase").and_then(|v| v.as_str()).unwrap_or("idle");
    match phase {
        "error" => {
            let raw = body
                .get("last_error")
                .and_then(|v| v.as_str())
                .unwrap_or("update failed");
            MeshInstallOutcome::Failed(InstallHandoffFailure::classify(raw))
        }
        "success" => match verified_peer_version(body) {
            Some(version) => MeshInstallOutcome::Verified { version },
            None => MeshInstallOutcome::RestartingUnverified {
                target_version: target_version.map(str::to_owned),
                message: "Peer reported success without a verified replacement-version receipt."
                    .into(),
            },
        },
        "idle" => {
            if body["native_update"]["phase"]["phase"] == "no_update" {
                MeshInstallOutcome::UpToDate
            } else {
                MeshInstallOutcome::Failed(InstallHandoffFailure {
                    code: InstallFailureCode::InstallHandoffFailed,
                    message:
                        "Peer updater became idle without installing or verifying the new version."
                            .into(),
                    recovery: peer_recovery(),
                    detail: None,
                })
            }
        }
        "checking" | "downloading" => MeshInstallOutcome::ObserveStatus {
            after_phase: phase.to_owned(),
        },
        "applying" => MeshInstallOutcome::HandoffStarted {
            target_version: target_version.map(str::to_owned),
            message: "Installer handoff started; replacement version is not yet verified.".into(),
        },
        other => MeshInstallOutcome::Failed(InstallHandoffFailure {
            code: InstallFailureCode::InstallHandoffFailed,
            message: format!("Peer reported unexpected update phase: '{other}'."),
            recovery: peer_recovery(),
            detail: None,
        }),
    }
}

fn observe_peer_outcome(
    target: &str,
    initial_after_phase: String,
    target_version: Option<&str>,
) -> MeshInstallOutcome {
    let mut after_phase = initial_after_phase;
    for step in 0..MAX_LEGACY_STATUS_STEPS {
        let path = if step == 0 && after_phase.is_empty() {
            "/api/update/status".to_owned()
        } else {
            format!(
                "/api/update/wait?after_phase={}",
                urlencoding::encode(&after_phase)
            )
        };
        let status_body = match mesh_relay_invoke_result(target, "GET", &path, None) {
            Ok(body) => body,
            Err(_) => {
                return MeshInstallOutcome::RestartingUnverified {
                    target_version: target_version.map(str::to_owned),
                    message:
                        "Peer connection ended before the replacement version could be verified."
                            .into(),
                };
            }
        };
        match classify_mesh_status_response(&status_body, target_version) {
            MeshInstallOutcome::ObserveStatus {
                after_phase: next_phase,
            } => {
                after_phase = next_phase;
            }
            outcome => return outcome,
        }
    }
    MeshInstallOutcome::RestartingUnverified {
        target_version: target_version.map(str::to_owned),
        message: "Peer update is still in progress; replacement version is not yet verified."
            .into(),
    }
}

pub(crate) fn run_update_apply_via_mesh(
    target: &str,
    manifest_url: Option<&str>,
    after_update: Option<&str>,
    json_mode: bool,
) {
    let info = match mesh_relay_invoke_result(target, "GET", "/api/update/check?force=true", None) {
        Ok(value) => value,
        Err(error) => error.print_and_exit(json_mode),
    };
    let current = info
        .get("current_version")
        .and_then(|v| v.as_str())
        .unwrap_or("?");
    let latest = info
        .get("latest_version")
        .and_then(|v| v.as_str())
        .unwrap_or("?");
    let available = info
        .get("update_available")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if !json_mode {
        println!(
            "[{}] checking…  current v{}, latest v{} — {}",
            target,
            current,
            latest,
            if available {
                "update available"
            } else {
                "up to date"
            }
        );
    }

    match mesh_install_step(&info, manifest_url.is_some()) {
        MeshInstallStep::UpToDate => {
            if json_mode {
                let (report, _) =
                    mesh_install_report(target, &info, None, &MeshInstallOutcome::UpToDate);
                print_report(&report);
            }
            return;
        }
        MeshInstallStep::RunCommand(command) => {
            if json_mode {
                print_report(&serde_json::json!({
                    "ok": true,
                    "step": "install",
                    "peer": target,
                    "status": "command",
                    "command": command,
                    "check": info,
                }));
            } else {
                println!("[{target}] a package manager owns this install; run on that machine: {command}");
            }
            return;
        }
        MeshInstallStep::Install => {}
    }

    let mut install_path = String::from("/api/update/install?method=auto");
    if let Some(m) = manifest_url {
        install_path.push_str(&format!("&manifest_url={}", urlencoding::encode(m)));
    }
    if let Some(t) = after_update {
        install_path.push_str(&format!("&after_update={}", urlencoding::encode(t)));
    }
    let status = || mesh_relay_invoke_result(target, "GET", "/api/update/status", None).ok();
    let before = status();
    if let (false, Some(build)) = (json_mode, current_build(before.as_ref())) {
        println!("[{target}] installed build before: {build}");
    }
    let inner = match mesh_relay_invoke_result(target, "POST", &install_path, None) {
        Ok(value) => value,
        Err(error) => error.print_and_exit(json_mode),
    };
    let target_version = (latest != "?").then_some(latest);
    let outcome = match classify_mesh_install_response(&inner, target_version) {
        MeshInstallOutcome::ObserveStatus { after_phase } => {
            observe_peer_outcome(target, after_phase, target_version)
        }
        other => other,
    };
    // A replacement that has not been observed has no build to report yet.
    let after = matches!(
        outcome,
        MeshInstallOutcome::Verified { .. } | MeshInstallOutcome::Failed(_)
    )
    .then(status)
    .flatten();
    if let MeshInstallOutcome::Failed(failure) = &outcome {
        let mut message = format!("{}: {}", failure.code.as_str(), failure.message);
        if let (Some(before), Some(after)) = (
            current_build(before.as_ref()),
            current_build(after.as_ref()),
        ) {
            message.push_str(&format!(
                " (installed build before {before}, after {after})"
            ));
        }
        MeshSpawnFailure::refused_before_send(
            target,
            failure.code.as_str(),
            message,
            failure.recovery.clone(),
        )
        .print_and_exit(json_mode);
    }
    let (mut report, exit) = mesh_install_report(target, &info, Some(&inner), &outcome);
    add_install_builds(&mut report, before.as_ref(), after.as_ref());
    if json_mode {
        print_report(&report);
    } else {
        print_human_outcome(target, &report);
    }
    if exit != 0 {
        std::process::exit(exit);
    }
}

fn current_build(status: Option<&serde_json::Value>) -> Option<&str> {
    status?["current_build"].as_str()
}

/// What the peer's own status says about its installed build; the exit code is never the proof.
pub(crate) fn add_install_builds(
    report: &mut serde_json::Value,
    before: Option<&serde_json::Value>,
    after: Option<&serde_json::Value>,
) {
    let before = current_build(before);
    report["installed_build_before"] = serde_json::json!(before);
    let running = current_build(after);
    report["installed_build_after"] = serde_json::json!(running);
    // A record from an earlier attempt starts or ends at another build.
    if let Some(last) = after.map(|status| &status["last_install"]).filter(|last| {
        before.is_some()
            && last["before_build"].as_str() == before
            && last["after_build"].as_str() == running
    }) {
        report["last_install"] = last.clone();
    }
}

fn print_report(report: &serde_json::Value) {
    println!("{}", crate::cmd::output::encode(report).unwrap_or_default());
}

fn print_human_outcome(target: &str, report: &serde_json::Value) {
    let text = |key: &str| report[key].as_str().unwrap_or_default().to_owned();
    match report["status"].as_str() {
        Some("up_to_date") => println!("[{target}] already up to date"),
        Some("verified") => println!(
            "[{target}] update verified: v{} is running",
            text("version")
        ),
        Some("relaunching") => println!("[{target}] {}\nhint: {}", text("message"), text("hint")),
        _ => eprintln!("[{target}] {}\nhint: {}", text("message"), text("hint")),
    }
}

/// One document and exit code per peer install: a started installer hand-off is a success the replacement verifies.
pub(crate) fn mesh_install_report(
    target: &str,
    check: &serde_json::Value,
    reply: Option<&serde_json::Value>,
    outcome: &MeshInstallOutcome,
) -> (serde_json::Value, i32) {
    let hint = format!(
        "Run `{VERSION_CHECK_COMMAND} --mesh {target}` after restart to verify the new version."
    );
    let (mut report, exit) = match outcome {
        MeshInstallOutcome::UpToDate => {
            (serde_json::json!({ "ok": true, "status": "up_to_date" }), 0)
        }
        MeshInstallOutcome::Verified { version } => (
            serde_json::json!({ "ok": true, "status": "verified", "verified": true, "version": version }),
            0,
        ),
        MeshInstallOutcome::HandoffStarted {
            target_version,
            message,
        } => (
            serde_json::json!({
                "ok": true, "status": "relaunching", "verified": false,
                "target_version": target_version, "message": message, "hint": hint,
            }),
            0,
        ),
        MeshInstallOutcome::RestartingUnverified {
            target_version,
            message,
        } => (
            serde_json::json!({
                "ok": false, "status": "unverified", "verified": false,
                "target_version": target_version, "message": message, "hint": hint,
            }),
            2,
        ),
        MeshInstallOutcome::Failed(failure) => (
            serde_json::json!({
                "ok": false, "status": "failed", "code": failure.code.as_str(),
                "message": failure.message, "hint": failure.recovery,
            }),
            1,
        ),
        MeshInstallOutcome::ObserveStatus { .. } => (
            serde_json::json!({
                "ok": false, "status": "unverified", "verified": false,
                "message": "Peer update outcome was not observed.", "hint": hint,
            }),
            2,
        ),
    };
    let object = report.as_object_mut().expect("report is an object");
    object.insert("step".into(), "install".into());
    object.insert("peer".into(), target.into());
    object.insert("check".into(), check.clone());
    if let Some(reply) = reply {
        object.insert("reply".into(), reply.clone());
    }
    (report, exit)
}

#[cfg(test)]
mod tests;

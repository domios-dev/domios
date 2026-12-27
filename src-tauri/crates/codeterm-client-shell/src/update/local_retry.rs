//! "Try again" after a local installer failed runs that installer, under the same admission as an update.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use codeterm_update::contracts::{InstallResponse, InstallStatus};
use codeterm_update::install_result::{self, InstallAttempt, InstallResult};
use codeterm_update::{UpdatePhase, UpdateStateHandle};

use crate::app_runtime::AppHandle;
use crate::application_host::ServerStop;

fn installer_to_retry(result: Option<InstallResult>, running_build: &str) -> Option<PathBuf> {
    result
        .filter(|result| !result.installed && result.after_build == running_build)
        .and_then(|result| result.installer)
}

fn response(status: InstallStatus) -> serde_json::Value {
    serde_json::json!(InstallResponse {
        status,
        ..Default::default()
    })
}

/// `None` when the last failure was not a local installer that is still on disk.
pub(crate) async fn rerun(
    app: &AppHandle,
    state: &UpdateStateHandle,
    stop: &dyn ServerStop,
) -> Result<Option<serde_json::Value>, String> {
    let installer = tokio::task::spawn_blocking(|| {
        let result = install_result::read_result(&codeterm_paths::data_dir())?;
        // A macOS `.app` installer is a directory.
        Ok::<_, String>(
            installer_to_retry(result, codeterm_build_info::sha()).filter(|path| path.exists()),
        )
    })
    .await
    .map_err(|error| format!("install retry task failed: {error}"))??;
    let Some(installer) = installer else {
        return Ok(None);
    };
    let Some(_lease) = codeterm_update::single_flight::global().try_acquire() else {
        return Ok(Some(response(InstallStatus::AlreadyInFlight)));
    };
    // Nothing is stopped unless the command that runs the installer is there.
    let cli = installed_cli()?;
    codeterm_update::apply::begin_apply(state);
    let stopped = AtomicBool::new(false);
    if let Err(cause) = admit_then_launch(app, state, stop, &stopped, cli, installer.clone()).await
    {
        if stopped.load(Ordering::SeqCst) {
            log::error!("[updater] installer retry failed after the server stopped: {cause}");
            keep_failure(installer, cause.clone()).await;
            super::restart::restart_from_async(app).await?;
        }
        state.lock().set_error(cause.clone());
        return Err(cause);
    }
    Ok(Some(response(InstallStatus::Updating)))
}

/// Holders, blocking tabs and saved shell commands are settled before the server stops.
async fn admit_then_launch(
    app: &AppHandle,
    state: &UpdateStateHandle,
    stop: &dyn ServerStop,
    stopped: &AtomicBool,
    cli: PathBuf,
    installer: PathBuf,
) -> Result<(), String> {
    super::restart::preflight_relaunch(app)?;
    stop.ensure_attached().await?;
    let server = stop.install_identity()?;
    let holders = super::install_holders::preflight(server, stop, None).await?;
    state.lock().set_phase(UpdatePhase::Applying);
    let leftovers = super::apply::stop_pair_server(stop, stopped, holders).await?;
    if !leftovers.is_empty() {
        log::warn!(
            "[updater] retry server stop reported cleanup leftovers: {}",
            leftovers.join("; ")
        );
    }
    tokio::task::spawn_blocking(move || launch(&cli, &installer))
        .await
        .map_err(|error| format!("install retry task failed: {error}"))?
        .map_err(|error| {
            if leftovers.is_empty() {
                error
            } else {
                format!(
                    "{error} (server cleanup leftovers: {})",
                    leftovers.join("; ")
                )
            }
        })
}

/// The relaunched app reads this; otherwise a failed retry would come back silently.
async fn keep_failure(installer: PathBuf, cause: String) {
    let kept = tokio::task::spawn_blocking(move || {
        install_result::begin(
            &codeterm_paths::data_dir(),
            &InstallAttempt {
                before_build: codeterm_build_info::sha().to_owned(),
                installer,
                started_at_ms: install_result::now_ms(),
                failure: Some(cause),
            },
        )
    })
    .await;
    if !matches!(kept, Ok(Ok(()))) {
        log::error!("[updater] could not keep the retry failure: {kept:?}");
    }
}

/// The installed CLI lives outside the install folder, so the installer never has to replace it.
fn installed_cli() -> Result<PathBuf, String> {
    let name = if cfg!(windows) {
        "domios.exe"
    } else {
        "domios"
    };
    let path = codeterm_paths::data_dir().join("bin").join(name);
    if path.is_file() {
        Ok(path)
    } else {
        Err("The installed domios command is missing. Restart Domios, then try again.".into())
    }
}

/// The server is already stopped: naming this build lets the command run without it.
fn launch(cli: &Path, installer: &Path) -> Result<(), String> {
    let mut command = std::process::Command::new(cli);
    codeterm_util::process_util::no_window_std(&mut command);
    let output = command
        .env("CODETERM_INSTALL_BEFORE_BUILD", codeterm_build_info::sha())
        .args(["update", "install", "--no-continue", "--from-file"])
        .arg(installer)
        .output()
        .map_err(|error| format!("Could not start the installer: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "Could not start the installer: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(test)]
mod tests;

//! "Try again" after a local installer failed runs that installer, not the release channel.
use std::path::{Path, PathBuf};

use codeterm_update::contracts::{InstallResponse, InstallStatus};
use codeterm_update::install_result::{self, InstallResult};
use codeterm_update::{UpdatePhase, UpdateStateHandle};

fn installer_to_retry(result: Option<InstallResult>, running_build: &str) -> Option<PathBuf> {
    result
        .filter(|result| !result.installed && result.after_build == running_build)
        .and_then(|result| result.installer)
}

/// `None` when the last failure was not a local installer that is still on disk.
pub(crate) async fn rerun(state: &UpdateStateHandle) -> Result<Option<serde_json::Value>, String> {
    let installer = tokio::task::spawn_blocking(|| {
        let result = install_result::read_result(&codeterm_paths::data_dir())?;
        Ok::<_, String>(
            installer_to_retry(result, codeterm_build_info::sha()).filter(|path| path.is_file()),
        )
    })
    .await
    .map_err(|error| format!("install retry task failed: {error}"))??;
    let Some(installer) = installer else {
        return Ok(None);
    };
    state.lock().set_phase(UpdatePhase::Applying);
    let outcome = tokio::task::spawn_blocking(move || launch(&installer))
        .await
        .map_err(|error| format!("install retry task failed: {error}"))
        .and_then(|outcome| outcome);
    if let Err(error) = outcome {
        state.lock().set_error(error.clone());
        return Err(error);
    }
    Ok(Some(serde_json::json!(InstallResponse {
        status: InstallStatus::Updating,
        ..Default::default()
    })))
}

/// The installed CLI lives outside the install folder, so the installer never has to replace it.
fn launch(installer: &Path) -> Result<(), String> {
    let name = if cfg!(windows) {
        "domios.exe"
    } else {
        "domios"
    };
    let mut command = std::process::Command::new(codeterm_paths::data_dir().join("bin").join(name));
    codeterm_util::process_util::no_window_std(&mut command);
    let output = command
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

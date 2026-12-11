use super::{
    AppHandle, ClientStartupFailure, NativeClientInitializationGate, NativeClientInstallInputs,
    TransientStart,
};
use std::path::PathBuf;
use tauri::Manager;

fn update_marker() -> PathBuf {
    codeterm_paths::data_dir_path()
        .join(codeterm_types::server_bootstrap::SERVER_UPDATE_PENDING_FILE)
}

fn helper_path(inputs: &NativeClientInstallInputs) -> PathBuf {
    inputs
        .trusted_resource_root
        .join(&inputs.manifest.server_executable)
}

fn manifest_path(inputs: &NativeClientInstallInputs) -> PathBuf {
    inputs.trusted_resource_root.join("server-component.json")
}

pub(super) async fn pending() -> bool {
    tokio::fs::try_exists(update_marker())
        .await
        .unwrap_or(false)
}

/// A swap that was pending, or a helper that is gone, makes any failure of this attempt transient.
pub(super) async fn classify(
    error: ClientStartupFailure,
    inputs: &NativeClientInstallInputs,
    updating: bool,
) -> ClientStartupFailure {
    if updating || pending().await {
        return error.with_transient(TransientStart::ServerUpdating);
    }
    if !tokio::fs::try_exists(helper_path(inputs))
        .await
        .unwrap_or(false)
    {
        return error.with_transient(TransientStart::HelperMissing);
    }
    error
}

/// Files whose change can end a transient start failure: the swap marker, the installed executables and their inventory.
pub(crate) fn recovery_signal_paths(app: &AppHandle) -> Vec<PathBuf> {
    let mut paths = vec![update_marker()];
    if let Some(gate) = app.try_state::<NativeClientInitializationGate>() {
        paths.push(helper_path(&gate.inputs));
        paths.push(manifest_path(&gate.inputs));
    } else if let Ok(resources) = app.path().resource_dir() {
        paths.push(resources.join("server-component.json"));
    }
    if let Ok(client) = std::env::current_exe() {
        paths.push(client);
    }
    paths
}

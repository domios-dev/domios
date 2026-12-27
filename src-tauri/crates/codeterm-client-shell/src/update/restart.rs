use crate::app_runtime::AppHandle;
use tauri::Manager;

pub(crate) async fn restart_from_async(app: &AppHandle) -> Result<(), String> {
    let handle = app.clone();
    tokio::task::spawn_blocking(move || restart(&handle))
        .await
        .map_err(|error| format!("application restart task failed: {error}"))?
}

/// Proves the client can relaunch itself before stopping the server for an update.
pub(crate) fn preflight_relaunch(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let executable =
        tauri::process::current_binary(&app.env()).map_err(|error| error.to_string())?;
    if app
        .try_state::<codeterm_paths::relaunch_env::ApplicationRelaunchEnv>()
        .is_none()
    {
        return Err("application relaunch environment is unavailable".into());
    }
    Ok(executable)
}

pub(crate) fn restart(app: &AppHandle) -> Result<(), String> {
    let executable = preflight_relaunch(app)?;
    let mut command = relaunch_command(&executable);
    command.args(std::env::args_os().skip(1));
    app.try_state::<codeterm_paths::relaunch_env::ApplicationRelaunchEnv>()
        .ok_or("application relaunch environment is unavailable")?
        .apply(&mut command);
    codeterm_util::process_util::no_window_std(&mut command);
    schedule_cleanup(app)?
        .recv_timeout(std::time::Duration::from_secs(30))
        .map_err(|error| format!("application cleanup was interrupted: {error}"))?;
    command
        .spawn()
        .map_err(|error| format!("failed to relaunch application: {error}"))?;
    std::process::exit(0)
}

pub(crate) fn schedule_cleanup(app: &AppHandle) -> Result<std::sync::mpsc::Receiver<()>, String> {
    let handle = app.clone();
    schedule_cleanup_with(
        |cleanup| {
            app.run_on_main_thread(cleanup)
                .map_err(|error| error.to_string())
        },
        move || {
            #[cfg(target_os = "macos")]
            release_single_instance(&handle);
            handle.cleanup_before_exit();
        },
    )
}

fn schedule_cleanup_with(
    dispatch: impl FnOnce(Box<dyn FnOnce() + Send>) -> Result<(), String>,
    cleanup: impl FnOnce() + Send + 'static,
) -> Result<std::sync::mpsc::Receiver<()>, String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    dispatch(Box::new(move || {
        cleanup();
        let _ = sender.send(());
    }))
    .map_err(|error| format!("failed to schedule application cleanup: {error}"))?;
    Ok(receiver)
}

#[cfg(target_os = "macos")]
fn release_single_instance(app: &AppHandle) {
    tauri_plugin_single_instance::destroy(app);
}

fn relaunch_command(executable: &std::path::Path) -> std::process::Command {
    let mut command = std::process::Command::new(executable);
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    command
}

#[cfg(test)]
mod tests;

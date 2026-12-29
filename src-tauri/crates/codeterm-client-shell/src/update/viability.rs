//! Pre-teardown viability probe. Proves an update can reach install BEFORE any
//! destructive PTY teardown, so a doomed update aborts while panes are alive.

use std::path::{Path, PathBuf};

use codeterm_types::native_update::apply::MAC_APPLICATIONS_REFUSAL;

fn target_write_error(os: &str, dir: &Path, reason: String) -> String {
    log::warn!(
        "[updater] install target not writable: {}: {reason}",
        dir.display()
    );
    if os == "macos" && dir == Path::new("/Applications") {
        MAC_APPLICATIONS_REFUSAL.into()
    } else {
        reason
    }
}

/// Real probe for the plugin (in-place) install path: verified payload present
/// and signature-checked, staging dir writable with extraction headroom, real
/// macOS/Linux install target writable with room, and relaunch binary + env
/// resolvable. All checks are non-destructive — nothing here kills a pane or
/// stops the server.
///
/// On Windows we probe only the staging temp dir, NOT `Program Files`, because
/// NSIS may elevate to write a privileged target. On macOS (`.app` folder) and
/// Linux (`$APPIMAGE` folder), the updater replaces files in-place without
/// elevation, so we probe that target directory too.
pub fn plugin_install_viability(
    verified_len: usize,
    relaunch_ready: Result<PathBuf, String>,
    payload_verified: Result<(), String>,
) -> Result<(), String> {
    let staging_dir = std::env::temp_dir();
    let stageable = probe_writable(&staging_dir);
    let staging_free = codeterm_util::fs_space::available_bytes(&staging_dir)
        .map_err(|e| format!("{}: {e}", staging_dir.display()));
    let appimage_env = std::env::var_os("APPIMAGE").map(PathBuf::from);
    let target_check = relaunch_ready.as_ref().ok().and_then(|binary| {
        install_target_dir_for_platform(std::env::consts::OS, binary, appimage_env.as_deref()).map(
            |dir| {
                let writable = probe_writable(&dir)
                    .map_err(|reason| target_write_error(std::env::consts::OS, &dir, reason));
                let free = codeterm_util::fs_space::available_bytes(&dir)
                    .map_err(|e| format!("{}: {e}", dir.display()));
                (writable, free)
            },
        )
    });
    evaluate_viability(
        verified_len,
        payload_verified,
        relaunch_ready,
        stageable,
        staging_free,
        target_check,
    )
}

/// Extraction headroom: compressed archives expand on disk during install.
pub(crate) fn required_staging_bytes(verified_len: usize) -> u64 {
    (verified_len as u64).saturating_mul(2)
}

/// Resolves the non-elevated in-place install folder for macOS/Linux; `None` on Windows.
pub(crate) fn install_target_dir_for_platform(
    os: &str,
    relaunch_binary: &Path,
    appimage_env: Option<&Path>,
) -> Option<PathBuf> {
    match os {
        "macos" => {
            let bundle = relaunch_binary.ancestors().find(|ancestor| {
                ancestor
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
            });
            bundle
                .and_then(Path::parent)
                .or_else(|| relaunch_binary.parent())
                .filter(|dir| !dir.as_os_str().is_empty())
                .map(Path::to_path_buf)
        }
        "linux" => appimage_env
            .and_then(Path::parent)
            .filter(|dir| !dir.as_os_str().is_empty())
            .map(Path::to_path_buf),
        _ => None,
    }
}

/// Pure decision seam: given the collected inputs, decide whether teardown may
/// proceed. Split out so the ordering/abort logic is unit-testable without a
/// filesystem or a running app.
pub(crate) fn evaluate_viability(
    verified_len: usize,
    payload_verified: Result<(), String>,
    relaunch_path: Result<PathBuf, String>,
    staging_writable: Result<(), String>,
    staging_free_bytes: Result<u64, String>,
    install_target: Option<(Result<(), String>, Result<u64, String>)>,
) -> Result<(), String> {
    if verified_len == 0 {
        return Err("viability: verified installer payload is empty".to_string());
    }
    payload_verified
        .map_err(|e| format!("viability: installer payload verification failed: {e}"))?;
    relaunch_path.map_err(|e| format!("viability: relaunch path unresolved: {e}"))?;
    staging_writable.map_err(|e| format!("viability: staging dir not writable: {e}"))?;
    let required = required_staging_bytes(verified_len);
    let available = staging_free_bytes
        .map_err(|e| format!("viability: staging dir free space check failed: {e}"))?;
    if available < required {
        return Err(format!(
            "viability: insufficient space in staging dir: need {required} bytes, {available} available"
        ));
    }
    if let Some((target_writable, target_free_bytes)) = install_target {
        target_writable.map_err(|e| {
            if e == MAC_APPLICATIONS_REFUSAL {
                e
            } else {
                format!("viability: install target not writable: {e}")
            }
        })?;
        let target_available = target_free_bytes
            .map_err(|e| format!("viability: install target free space check failed: {e}"))?;
        if target_available < required {
            return Err(format!(
                "viability: insufficient space in install target: need {required} bytes, {target_available} available"
            ));
        }
    }
    Ok(())
}

fn probe_writable(dir: &Path) -> Result<(), String> {
    let probe = dir.join(format!(".codeterm-update-viability-{}", std::process::id()));
    std::fs::write(&probe, b"ok").map_err(|e| format!("{}: {e}", dir.display()))?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

#[cfg(test)]
mod tests;

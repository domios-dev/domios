//! Pre-teardown viability probe. Proves an update can reach install BEFORE any
//! destructive PTY teardown, so a doomed update aborts while panes are alive.

use std::path::{Path, PathBuf};

/// Real probe for the plugin (in-place) install path: verified payload present
/// and signature-checked, staging dir writable with room for the payload, and
/// relaunch binary + environment resolvable. All checks are non-destructive —
/// nothing here kills a pane or stops the server.
///
/// We probe the staging temp dir, NOT the final install target: the installer
/// (NSIS) may elevate to write a privileged target, so a non-elevated write to
/// `Program Files` would be a false negative and abort a viable update.
pub fn plugin_install_viability(
    verified_len: usize,
    relaunch_ready: Result<PathBuf, String>,
    payload_verified: Result<(), String>,
) -> Result<(), String> {
    let staging_dir = std::env::temp_dir();
    let stageable = probe_writable(&staging_dir);
    let staging_free = codeterm_util::fs_space::available_bytes(&staging_dir)
        .map_err(|e| format!("{}: {e}", staging_dir.display()));
    evaluate_viability(
        verified_len,
        payload_verified,
        relaunch_ready,
        stageable,
        staging_free,
    )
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
) -> Result<(), String> {
    if verified_len == 0 {
        return Err("viability: verified installer payload is empty".to_string());
    }
    payload_verified
        .map_err(|e| format!("viability: installer payload verification failed: {e}"))?;
    relaunch_path.map_err(|e| format!("viability: relaunch path unresolved: {e}"))?;
    staging_writable.map_err(|e| format!("viability: staging dir not writable: {e}"))?;
    let available = staging_free_bytes
        .map_err(|e| format!("viability: staging dir free space check failed: {e}"))?;
    let required = verified_len as u64;
    if available < required {
        return Err(format!(
            "viability: insufficient space in staging dir: need {required} bytes, {available} available"
        ));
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
mod tests {
    use super::*;

    #[test]
    fn empty_payload_is_never_viable() {
        let err =
            evaluate_viability(0, Ok(()), Ok(PathBuf::from("/x")), Ok(()), Ok(1024)).unwrap_err();
        assert!(err.contains("payload is empty"));
    }

    #[test]
    fn unverified_payload_aborts_before_teardown() {
        let err = evaluate_viability(
            10,
            Err("signature mismatch".to_string()),
            Ok(PathBuf::from("/x/codeterm")),
            Ok(()),
            Ok(1024),
        )
        .unwrap_err();
        assert!(err.contains("installer payload verification failed"));
        assert!(err.contains("signature mismatch"));
    }

    #[test]
    fn unresolved_relaunch_path_aborts_before_teardown() {
        let err = evaluate_viability(
            10,
            Ok(()),
            Err("no current exe".to_string()),
            Ok(()),
            Ok(1024),
        )
        .unwrap_err();
        assert!(err.contains("relaunch path unresolved"));
        assert!(err.contains("no current exe"));
    }

    #[test]
    fn unwritable_staging_dir_aborts_before_teardown() {
        let err = evaluate_viability(
            10,
            Ok(()),
            Ok(PathBuf::from("/x/codeterm")),
            Err("Permission denied".to_string()),
            Ok(1024),
        )
        .unwrap_err();
        assert!(err.contains("staging dir not writable"));
        assert!(err.contains("Permission denied"));
    }

    #[test]
    fn insufficient_staging_space_aborts_before_teardown() {
        let err = evaluate_viability(
            1024,
            Ok(()),
            Ok(PathBuf::from("/x/codeterm")),
            Ok(()),
            Ok(512),
        )
        .unwrap_err();
        assert!(err.contains("insufficient space in staging dir"));
        assert!(err.contains("1024"));
        assert!(err.contains("512"));
    }

    #[test]
    fn all_inputs_ok_is_viable() {
        assert!(evaluate_viability(
            10,
            Ok(()),
            Ok(PathBuf::from("/x/codeterm")),
            Ok(()),
            Ok(1024),
        )
        .is_ok());
    }
}

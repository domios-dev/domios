//! Whether chats start with the access mode of the person's own agent settings.
//!
//! Only somebody who had never used Domios when its first settings file was written gets that.
//! The note says so explicitly: without it, everybody keeps the access they have had.

use std::path::Path;

const NOTE: &str = "access-from-agent-settings";
/// What earlier use leaves behind even when the settings file was deleted.
const EARLIER_USE: [&str; 4] = ["general", "closed_history.db", "crons.json", "plans.db"];
const CHATS: &str = "sessions";

/// Called while the very first settings file is created.
pub(super) fn note_new_user(data_root: &Path) {
    if used_before(data_root) {
        return;
    }
    let note = data_root.join(NOTE);
    if let Err(error) = codeterm_util::atomic_write::write_atomic(&note, b"1\n") {
        log::warn!("[config] new user not noted, access stays as before: {error}");
    }
}

fn used_before(data_root: &Path) -> bool {
    let present = |name: &str| data_root.join(name).symlink_metadata().is_ok();
    let chats = match std::fs::read_dir(data_root.join(CHATS)) {
        Ok(mut entries) => entries.next().is_some(),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    };
    chats || EARLIER_USE.into_iter().any(present)
}

pub fn from_agent_settings(data_root: &Path) -> bool {
    data_root.join(NOTE).is_file()
}

/// For a machine that is set up from somebody's existing Domios: its owner is not new.
pub fn keep_domios_access(data_root: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(data_root.join(NOTE)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests;

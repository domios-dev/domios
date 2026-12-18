//! Recording files live in the private data directory and are named `.partial` until kept, so
//! anything a failure or a crash left behind is recognisable and removed.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use codeterm_util::attachments::CHAT_UPLOAD_CACHE_BYTES;

const MARKER: &str = "-recording-";
const PARTIAL: &str = ".partial";

/// The one folder inside the private data directory that chat previews serve.
fn directory() -> PathBuf {
    codeterm_paths::data_dir().join("uploads")
}

pub(super) fn partial_path(extension: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let prefix = uuid::Uuid::new_v4().simple().to_string();
    directory().join(format!(
        "{}{MARKER}{stamp}{PARTIAL}.{extension}",
        &prefix[..8]
    ))
}

fn restrict(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        // The per-user profile already keeps other accounts out.
        let _ = (path, mode);
        Ok(())
    }
}

fn recordings() -> impl Iterator<Item = std::fs::DirEntry> {
    std::fs::read_dir(directory())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().contains(MARKER))
}

/// Call only while holding the recording slot: every other partial file is then an orphan.
pub(super) fn prepare() -> Result<(), String> {
    let dir = directory();
    std::fs::create_dir_all(&dir)
        .and_then(|()| restrict(&dir, 0o700))
        .map_err(|err| format!("Could not create the recordings folder: {err}"))?;
    for entry in recordings() {
        if entry.file_name().to_string_lossy().contains(PARTIAL) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

/// Drops a partial file and the converted copy a backend may have started beside it.
pub(super) fn remove(partial: &Path) {
    let _ = std::fs::remove_file(partial);
    let _ = std::fs::remove_file(partial.with_extension("mp4"));
}

/// Gives a finished recording its final name and keeps recordings within the chat cache budget.
pub(super) fn keep(produced: &Path) -> Result<PathBuf, String> {
    if !std::fs::metadata(produced).is_ok_and(|meta| meta.len() > 0) {
        return Err("The recorder produced no video.".into());
    }
    let name = produced
        .file_name()
        .map(|name| name.to_string_lossy().replace(PARTIAL, ""))
        .ok_or_else(|| "The recorder produced no video.".to_string())?;
    let kept = produced.with_file_name(name);
    std::fs::rename(produced, &kept)
        .and_then(|()| restrict(&kept, 0o600))
        .map_err(|err| format!("Could not save the recording: {err}"))?;
    prune(&kept);
    Ok(kept)
}

/// Removes the oldest recordings only: the folder also holds uploads that are not ours.
fn prune(retained: &Path) {
    let mut files: Vec<(SystemTime, u64, PathBuf)> = recordings()
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            Some((meta.modified().ok()?, meta.len(), entry.path()))
        })
        .collect();
    files.sort_by_key(|(modified, _, _)| *modified);
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    for (_, size, path) in files {
        if total <= CHAT_UPLOAD_CACHE_BYTES {
            break;
        }
        if path != retained && std::fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

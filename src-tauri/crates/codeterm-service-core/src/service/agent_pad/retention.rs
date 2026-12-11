//! Bounded lifetime of closed-tab AgentPads. Decisions are pure; the sweep only applies them.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use super::{pad_gate, revoke_unlocked, validate_tab_id};

const CLOSED_MARKER: &str = ".domios-closed";
/// A file of this name at a pad's top level keeps the whole pad.
const PIN_MARKER: &str = ".domios-pin";
const CLOSED_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const MEDIA_RETENTION_MS: u64 = 24 * 60 * 60 * 1000;
const LARGE_MEDIA_BYTES: u64 = 4 * 1024 * 1024;
const MAX_REFERRING_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MEDIA_EXTENSIONS: &[&str] = &[
    "7z", "apk", "avi", "bin", "bmp", "db", "dll", "dmg", "exe", "gif", "gz", "jpeg", "jpg", "mkv",
    "mov", "mp3", "mp4", "msi", "pak", "pdb", "png", "tar", "tiff", "wav", "webm", "webp", "zip",
];

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct PadFacts {
    pub live: bool,
    pub pinned: bool,
    pub referenced: bool,
    pub closed_for_ms: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PadDecision {
    Keep,
    AgeMedia,
    Delete,
}

pub(crate) fn decide(facts: PadFacts) -> PadDecision {
    if facts.live || facts.pinned || facts.referenced {
        return PadDecision::Keep;
    }
    match facts.closed_for_ms {
        Some(age) if age >= CLOSED_RETENTION_MS => PadDecision::Delete,
        Some(age) if age >= MEDIA_RETENTION_MS => PadDecision::AgeMedia,
        _ => PadDecision::Keep,
    }
}

pub(crate) fn is_large_media(path: &Path, bytes: u64) -> bool {
    bytes >= LARGE_MEDIA_BYTES
        && path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                MEDIA_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
            })
}

pub(super) fn is_closed(pad: &Path) -> bool {
    pad.join(CLOSED_MARKER).exists()
}

pub(super) fn revive(pad: &Path) -> Result<(), String> {
    match fs::remove_file(pad.join(CLOSED_MARKER)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("reopen closed AgentPad: {error}"))
        }
        _ => Ok(()),
    }
}

/// Starts the retention clock; an already closed pad keeps its first close time.
pub(super) fn mark_closed(root: &Path, tab_id: &str, now_ms: u64) -> Result<(), String> {
    validate_tab_id(tab_id)?;
    let gate = pad_gate(root, tab_id);
    let _guard = gate.lock();
    let pad = root.join(tab_id);
    if !pad.is_dir() || closed_at(&pad).is_some() {
        return Ok(());
    }
    fs::write(pad.join(CLOSED_MARKER), now_ms.to_string())
        .map_err(|error| format!("mark AgentPad closed: {error}"))
}

fn closed_at(pad: &Path) -> Option<u64> {
    let mut text = String::new();
    fs::File::open(pad.join(CLOSED_MARKER))
        .ok()?
        .take(32)
        .read_to_string(&mut text)
        .ok()?;
    text.trim().parse().ok()
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// Collects the candidate pad ids that follow an `agent-pads` path segment, in any escaping.
pub(crate) fn mentioned_pads(
    bytes: &[u8],
    candidates: &HashSet<String>,
    found: &mut HashSet<String>,
) {
    const NEEDLE: &[u8] = b"agent-pads";
    let mut from = 0;
    while let Some(at) = bytes[from..]
        .windows(NEEDLE.len())
        .position(|window| window == NEEDLE)
    {
        from += at + NEEDLE.len();
        let rest = &bytes[from..];
        let start = rest
            .iter()
            .position(|byte| !matches!(byte, b'/' | b'\\'))
            .unwrap_or(rest.len());
        if start == 0 {
            continue;
        }
        let id: Vec<u8> = rest[start..]
            .iter()
            .copied()
            .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            .collect();
        if let Ok(id) = std::str::from_utf8(&id) {
            if candidates.contains(id) {
                found.insert(id.to_string());
            }
        }
    }
}

fn scan_file(
    path: &Path,
    candidates: &HashSet<String>,
    found: &mut HashSet<String>,
) -> Result<(), String> {
    const OVERLAP: usize = 256;
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("scan {}: {error}", path.display())),
    };
    let mut buffer = vec![0; 64 * 1024];
    let mut kept = 0;
    loop {
        let read = file
            .read(&mut buffer[kept..])
            .map_err(|error| format!("scan {}: {error}", path.display()))?;
        if read == 0 {
            return Ok(());
        }
        let filled = kept + read;
        mentioned_pads(&buffer[..filled], candidates, found);
        kept = filled.min(OVERLAP);
        buffer.copy_within(filled - kept..filled, 0);
    }
}

/// Regular files below `directory`; symlinks and junctions are never followed.
fn walk(
    directory: &Path,
    visit: &mut impl FnMut(PathBuf, u64) -> Result<(), String>,
) -> Result<(), String> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("read {}: {error}", directory.display())),
    };
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        if kind.is_dir() {
            walk(&entry.path(), visit)?;
        } else if kind.is_file() {
            let bytes = entry.metadata().map_err(|error| error.to_string())?.len();
            visit(entry.path(), bytes)?;
        }
    }
    Ok(())
}

fn age_media(pad: &Path) -> Result<(), String> {
    walk(pad, &mut |path, bytes| {
        if is_large_media(&path, bytes) {
            if let Err(error) = fs::remove_file(&path) {
                log::warn!("[agent-pad] aged media kept {}: {error}", path.display());
            }
        }
        Ok(())
    })
}

static SWEEPING: AtomicBool = AtomicBool::new(false);

impl crate::service::ServiceContext {
    /// Closes the pad's tab lifetime: files stay at their paths until retention ends.
    pub fn retire_agent_pad(&self, tab_id: &str) -> Result<(), String> {
        let root = self.agent_pad_data_dir.join("runtime").join("agent-pads");
        mark_closed(&root, tab_id, now_ms())?;
        if let Some(service) = self.weak_self().upgrade() {
            crate::async_runtime::spawn_blocking(move || service.sweep_agent_pads());
        }
        Ok(())
    }

    /// Blocking. Concurrent requests coalesce into the running sweep.
    pub fn sweep_agent_pads(&self) {
        if SWEEPING.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Err(error) = self.sweep_agent_pads_at(now_ms()) {
            log::warn!("[agent-pad] retention sweep held every pad: {error}");
        }
        SWEEPING.store(false, Ordering::Release);
    }

    pub(super) fn sweep_agent_pads_at(&self, now_ms: u64) -> Result<(), String> {
        let root = self.agent_pad_data_dir.join("runtime").join("agent-pads");
        let entries = match fs::read_dir(&root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        };
        let mut candidates = HashSet::new();
        let mut open_pads = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            if id.starts_with('.') || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            if !is_closed(&entry.path()) {
                open_pads.push(entry.path());
            } else if decide(self.pad_facts(&root, &id, now_ms, false)) != PadDecision::Keep {
                candidates.insert(id);
            }
        }
        // Reference scanning reads transcripts, so it runs only when something is due.
        if candidates.is_empty() {
            return Ok(());
        }
        let referenced = self.referenced_pads(&open_pads, &candidates)?;
        for id in candidates {
            let gate = pad_gate(&root, &id);
            let _guard = gate.lock();
            let pad = root.join(&id);
            let result = match decide(self.pad_facts(&root, &id, now_ms, referenced.contains(&id)))
            {
                PadDecision::Keep => Ok(()),
                PadDecision::AgeMedia => age_media(&pad),
                PadDecision::Delete => revoke_unlocked(&root, &id),
            };
            if let Err(error) = result {
                log::warn!("[agent-pad] retention of {id} failed: {error}");
            }
        }
        Ok(())
    }

    fn pad_facts(&self, root: &Path, id: &str, now_ms: u64, referenced: bool) -> PadFacts {
        let pad = root.join(id);
        PadFacts {
            live: self.mux.read().get_tab(id).is_some(),
            pinned: pad.join(PIN_MARKER).exists(),
            referenced,
            closed_for_ms: closed_at(&pad).map(|closed| now_ms.saturating_sub(closed)),
        }
    }

    /// Pads named by an open chat's own transcript, a canvas board, or an open pad's documents.
    fn referenced_pads(
        &self,
        open_pads: &[PathBuf],
        candidates: &HashSet<String>,
    ) -> Result<HashSet<String>, String> {
        let sessions: Vec<_> = self
            .mux
            .read()
            .all_tabs()
            .filter_map(|tab| {
                Some((
                    tab.agent_type.clone()?,
                    tab.agent_session_id.clone()?,
                    tab.cwd.clone().unwrap_or_default(),
                ))
            })
            .collect();
        let mut found = HashSet::new();
        for (provider, session, cwd) in sessions {
            let transcript = self
                .agent_registry
                .with_provider(&provider, |provider| {
                    provider.session_jsonl_path(&cwd, &session)
                })
                .flatten();
            if let Some(path) = transcript {
                scan_file(&path, candidates, &mut found)?;
            }
        }
        let boards = crate::service::workspace_apps::canvas_boards::storage::canvas_data_root(
            &self.agent_pad_data_dir,
        );
        for directory in std::iter::once(&boards).chain(open_pads) {
            walk(directory, &mut |path, bytes| {
                let document = path
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| matches!(extension, "md" | "html"))
                    || path.to_string_lossy().ends_with(".canvas.json");
                if document && bytes <= MAX_REFERRING_FILE_BYTES {
                    scan_file(&path, candidates, &mut found)?;
                }
                Ok(())
            })?;
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests;

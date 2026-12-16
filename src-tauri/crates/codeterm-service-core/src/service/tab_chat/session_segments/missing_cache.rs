use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};

use parking_lot::Mutex;

use crate::{
    multiplexer::types::{ContextEpochArchive, ContextEpochTransport},
    service::{tab_chat::chatbackend_history, ServiceContext},
};

const MAX_ENTRIES: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct MissingKey {
    provider: String,
    cwd: String,
    session_id: String,
    chat_backend: bool,
    account_scope: String,
    visit_id: Option<String>,
}

impl MissingKey {
    pub(super) fn of(archive: &ContextEpochArchive) -> Self {
        Self {
            provider: archive.provider.clone(),
            cwd: archive.cwd.clone(),
            session_id: archive.session_id.clone(),
            chat_backend: matches!(archive.transport, ContextEpochTransport::ChatBackend),
            account_scope: codeterm_plugin::provider_account::cache_key(&archive.provider),
            visit_id: archive.visit.as_ref().map(|visit| visit.id.clone()),
        }
    }
}

#[derive(Clone)]
struct Entry {
    /// Every concrete file path that could satisfy this archived read; all must stay absent.
    paths: Vec<PathBuf>,
    error: String,
}

#[derive(Default)]
struct State {
    entries: HashMap<MissingKey, Entry>,
    order: VecDeque<MissingKey>,
    warned: HashSet<MissingKey>,
    warned_order: VecDeque<MissingKey>,
}

#[derive(Default)]
pub(super) struct MissingArchiveCache {
    state: Mutex<State>,
    #[cfg(test)]
    warnings_logged: AtomicUsize,
}

impl MissingArchiveCache {
    pub(super) fn lookup(&self, key: &MissingKey) -> Option<String> {
        // Clone paths and drop the lock before any filesystem `try_exists()` probe.
        let entry = self.state.lock().entries.get(key).cloned()?;
        if entry
            .paths
            .iter()
            .all(|path| matches!(path.try_exists(), Ok(false)))
        {
            return Some(entry.error);
        }
        let mut state = self.state.lock();
        state.entries.remove(key);
        state.order.retain(|existing| existing != key);
        state.warned.remove(key);
        state.warned_order.retain(|existing| existing != key);
        None
    }

    pub(super) fn clear_warned(&self, key: &MissingKey) {
        let mut state = self.state.lock();
        if state.warned.remove(key) {
            state.warned_order.retain(|existing| existing != key);
        }
    }

    /// Caches an archive only when every concrete file path that could satisfy it is known
    /// and absent; returns `true` when the caller should log a warning (at most once per key).
    pub(super) fn record_unavailable(
        &self,
        svc: &ServiceContext,
        archive: &ContextEpochArchive,
        key: MissingKey,
        error: &str,
    ) -> bool {
        // Probe candidate paths before locking `self.state`.
        let absent_paths = all_absent_paths(svc, archive);
        let mut state = self.state.lock();
        if let Some(paths) = absent_paths {
            if let Some(existing) = state.entries.get_mut(&key) {
                existing.paths = paths;
                existing.error = error.to_owned();
            } else {
                while state.entries.len() >= MAX_ENTRIES {
                    let Some(oldest) = state.order.pop_front() else {
                        break;
                    };
                    state.entries.remove(&oldest);
                }
                state.entries.insert(
                    key.clone(),
                    Entry {
                        paths,
                        error: error.to_owned(),
                    },
                );
                state.order.push_back(key.clone());
            }
        }
        if state.warned.contains(&key) {
            return false;
        }
        while state.warned.len() >= MAX_ENTRIES {
            let Some(oldest) = state.warned_order.pop_front() else {
                break;
            };
            state.warned.remove(&oldest);
        }
        state.warned.insert(key.clone());
        state.warned_order.push_back(key);
        true
    }

    pub(super) fn note_warning(&self) {
        #[cfg(test)]
        self.warnings_logged.fetch_add(1, Ordering::Relaxed);
    }

    #[cfg(test)]
    pub(super) fn warnings_logged(&self) -> usize {
        self.warnings_logged.load(Ordering::Relaxed)
    }
}

/// Returns every concrete file path that could satisfy `archive` if and only if the set is
/// complete and every path is currently absent on disk.
fn all_absent_paths(svc: &ServiceContext, archive: &ContextEpochArchive) -> Option<Vec<PathBuf>> {
    let mut paths = Vec::new();
    match archive.transport {
        ContextEpochTransport::AgentProvider => {
            let (structured, resolved) =
                svc.agent_registry
                    .with_provider(&archive.provider, |provider| {
                        (
                            provider.uses_structured_chat(),
                            provider.session_file_path_checked(&archive.cwd, &archive.session_id),
                        )
                    })?;
            if structured {
                return None;
            }
            let path = resolved.ok().flatten()?;
            paths.push(path);
        }
        ContextEpochTransport::ChatBackend => {
            if archive.visit.is_none() && svc.chatbackend_registry.get(&archive.provider).is_some()
            {
                return None;
            }
            let resolved = svc
                .agent_registry
                .with_provider(&archive.provider, |provider| {
                    provider
                        .agent_runtime()
                        .is_some_and(|cap| cap.stored_history)
                        .then(|| {
                            provider.session_file_path_checked(&archive.cwd, &archive.session_id)
                        })
                })
                .flatten()?;
            let path = resolved.ok().flatten()?;
            paths.push(path);
            paths.push(chatbackend_history::archive_rotated_path(
                &archive.provider,
                &archive.session_id,
            ));
            paths.push(chatbackend_history::runtime_path(
                &archive.provider,
                &archive.session_id,
            ));
            paths.push(chatbackend_history::archive_path(
                &archive.provider,
                &archive.session_id,
            ));
            paths.push(chatbackend_history::runtime_fallback_path(
                &archive.provider,
                &archive.session_id,
            ));
            paths.push(chatbackend_history::session_path(
                &archive.provider,
                &archive.session_id,
            ));
        }
    }
    if paths.is_empty()
        || !paths
            .iter()
            .all(|path| matches!(path.try_exists(), Ok(false)))
    {
        return None;
    }
    Some(paths)
}

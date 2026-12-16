use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};

use parking_lot::Mutex;

use crate::{
    multiplexer::types::{ContextEpochArchive, ContextEpochTransport},
    service::{tab_chat::runtime_stored::StoredHistoryFailure, ServiceContext},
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

#[derive(Clone, Debug)]
enum Probe {
    AbsentFile(PathBuf),
    AbsentPath,
}

impl Probe {
    fn still_missing(&self) -> bool {
        match self {
            Self::AbsentFile(path) => matches!(path.try_exists(), Ok(false)),
            Self::AbsentPath => true,
        }
    }
}

struct Entry {
    probe: Probe,
    error: String,
}

#[derive(Default)]
struct State {
    entries: HashMap<MissingKey, Entry>,
    order: VecDeque<MissingKey>,
}

#[derive(Default)]
pub(super) struct MissingArchiveCache {
    state: Mutex<State>,
    #[cfg(test)]
    warnings_logged: AtomicUsize,
}

impl MissingArchiveCache {
    pub(super) fn lookup(&self, key: &MissingKey) -> Option<String> {
        let mut state = self.state.lock();
        let still_missing = state
            .entries
            .get(key)
            .map(|entry| entry.probe.still_missing())?;
        if still_missing {
            return state.entries.get(key).map(|entry| entry.error.clone());
        }
        state.entries.remove(key);
        state.order.retain(|existing| existing != key);
        None
    }

    /// Caches permanently missing archives and returns `true` when the caller should log a warning.
    pub(super) fn record_if_missing(
        &self,
        svc: &ServiceContext,
        archive: &ContextEpochArchive,
        key: MissingKey,
        error: &str,
    ) -> bool {
        let Some(probe) = missing_probe(svc, archive, error) else {
            return true;
        };
        let mut state = self.state.lock();
        if let Some(existing) = state.entries.get_mut(&key) {
            existing.probe = probe;
            existing.error = error.to_owned();
            return false;
        }
        while state.entries.len() >= MAX_ENTRIES {
            let Some(oldest) = state.order.pop_front() else {
                break;
            };
            state.entries.remove(&oldest);
        }
        state.entries.insert(
            key.clone(),
            Entry {
                probe,
                error: error.to_owned(),
            },
        );
        state.order.push_back(key);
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

fn missing_probe(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
    error: &str,
) -> Option<Probe> {
    let resolved = svc
        .agent_registry
        .with_provider(&archive.provider, |provider| {
            provider.session_file_path_checked(&archive.cwd, &archive.session_id)
        })
        .and_then(Result::ok)
        .flatten();
    if let Some(path) = resolved {
        return matches!(path.try_exists(), Ok(false)).then_some(Probe::AbsentFile(path));
    }
    (StoredHistoryFailure::from_error(error) == Some(StoredHistoryFailure::Missing))
        .then_some(Probe::AbsentPath)
}

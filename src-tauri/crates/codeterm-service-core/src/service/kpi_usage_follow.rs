//! Follows a bound usage source after the turn-settled signal.
//!
//! A session-file turn boundary is the KPI boundary for providers that declare one.
//! Providers with neither hooks nor that boundary are read again when the source grows
//! and once more to EOF when the tab closes or its session changes.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use codeterm_plugin::provider::SessionFileTurnBoundary;
#[cfg(not(test))]
use notify::Watcher;

use super::ServiceContext;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum UsageFollowKind {
    /// Hook providers: the transcript is already written when the turn settles.
    SettleOnly,
    /// The session file's declared completion event is the turn boundary.
    CompletionEvent,
    /// No hooks and no session-file completion: settle, then growth and close.
    Growth,
}

impl ServiceContext {
    pub(crate) fn usage_follow_kind(&self, tab_id: &str) -> UsageFollowKind {
        let provider_id = self
            .mux
            .read()
            .get_tab(tab_id)
            .and_then(|tab| tab.agent_type.clone());
        let Some(provider_id) = provider_id else {
            return UsageFollowKind::SettleOnly;
        };
        self.agent_registry
            .with_provider(&provider_id, |provider| {
                if provider.session_file_turn_boundary().is_some() {
                    UsageFollowKind::CompletionEvent
                } else if provider.has_hooks() {
                    UsageFollowKind::SettleOnly
                } else {
                    UsageFollowKind::Growth
                }
            })
            .unwrap_or(UsageFollowKind::SettleOnly)
    }

    /// Reads every source currently bound to the tab through EOF.
    pub(crate) fn read_bound_usage_to_eof(&self, tab_id: &str) {
        match self.usage_follow_kind(tab_id) {
            UsageFollowKind::SettleOnly => {}
            UsageFollowKind::CompletionEvent | UsageFollowKind::Growth => {
                self.request_kpi_usage_ingest(tab_id);
            }
        }
    }

    /// Applies bytes appended after the settle signal. Completion providers ingest only
    /// when those bytes contain the declared turn event for the tab's session.
    pub(crate) fn observe_bound_source_growth(&self, tab_id: &str, appended: &[u8]) {
        if appended.is_empty() {
            return;
        }
        match self.usage_follow_kind(tab_id) {
            UsageFollowKind::SettleOnly => {}
            UsageFollowKind::Growth => self.request_kpi_usage_ingest(tab_id),
            UsageFollowKind::CompletionEvent => {
                let Some(boundary) = self.session_file_turn_boundary(tab_id) else {
                    return;
                };
                let Some(session_id) = self
                    .mux
                    .read()
                    .get_tab(tab_id)
                    .and_then(|tab| tab.agent_session_id.clone())
                else {
                    return;
                };
                if boundary.matches_append(&session_id, appended) {
                    self.request_kpi_usage_ingest(tab_id);
                }
            }
        }
    }

    /// One filesystem follow per tab and session. A second settle for the same session
    /// keeps the existing follow. A session change replaces it. Dropping the entry drops
    /// the watcher, which ends the follow thread.
    pub(crate) fn arm_usage_follow(&self, tab_id: &str) {
        if self.usage_follow_kind(tab_id) == UsageFollowKind::SettleOnly {
            return;
        }
        let Some(session_id) = self
            .mux
            .read()
            .get_tab(tab_id)
            .and_then(|tab| tab.agent_session_id.clone())
        else {
            return;
        };
        let paths = self.follow_paths(tab_id);
        if paths.is_empty() {
            return;
        }
        let book = self.usage_follows();
        let Ok(mut book) = book.lock() else {
            return;
        };
        book.arm(tab_id, &session_id, || start_follow(self, tab_id, &paths));
    }

    /// Stops the tab's follow after its sources have been read to EOF.
    pub(crate) fn disarm_usage_follow(&self, tab_id: &str) {
        if let Ok(mut book) = self.usage_follows().lock() {
            book.remove(tab_id);
        }
    }

    fn usage_follows(&self) -> &Mutex<UsageFollows> {
        self.extensions
            .get_or_init(|| Mutex::new(UsageFollows::default()))
    }

    fn session_file_turn_boundary(&self, tab_id: &str) -> Option<SessionFileTurnBoundary> {
        let provider_id = self
            .mux
            .read()
            .get_tab(tab_id)
            .and_then(|tab| tab.agent_type.clone())?;
        self.agent_registry
            .with_provider(&provider_id, |provider| {
                provider.session_file_turn_boundary()
            })
            .flatten()
    }

    fn follow_paths(&self, tab_id: &str) -> Vec<PathBuf> {
        let (provider_id, cwd, session_id) = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return Vec::new();
            };
            (
                tab.agent_type.clone(),
                tab.cwd.clone().unwrap_or_default(),
                tab.agent_session_id.clone(),
            )
        };
        let Some(provider_id) = provider_id else {
            return Vec::new();
        };
        let Some(session_id) = session_id else {
            return Vec::new();
        };
        self.agent_registry
            .with_provider(&provider_id, |provider| {
                let mut paths = provider
                    .usage_sources(&cwd, &session_id)
                    .into_iter()
                    .map(|source| source.path)
                    .collect::<Vec<_>>();
                if let Some(path) = provider.session_file_path(&cwd, &session_id) {
                    if !paths.iter().any(|existing| existing == &path) {
                        paths.push(path);
                    }
                }
                paths
            })
            .unwrap_or_default()
    }
}

/// Per-tab follow. Replacing or removing an entry drops its watcher.
#[derive(Default)]
pub(crate) struct UsageFollows {
    by_tab: HashMap<String, FollowEntry>,
}

struct FollowEntry {
    session_id: String,
    #[cfg(not(test))]
    _watch: Option<FollowWatch>,
}

#[cfg(not(test))]
struct FollowWatch {
    _watcher: notify::RecommendedWatcher,
}

impl UsageFollows {
    /// Starts a follow unless the tab already follows this session; `true` when this
    /// call created or replaced the tab's follow.
    pub(crate) fn arm(
        &mut self,
        tab_id: &str,
        session_id: &str,
        start: impl FnOnce() -> FollowWatchSlot,
    ) -> bool {
        let same = self
            .by_tab
            .get(tab_id)
            .is_some_and(|entry| entry.session_id == session_id);
        if same {
            return false;
        }
        let watch = start();
        #[cfg(test)]
        let _ = watch;
        self.by_tab.insert(
            tab_id.to_string(),
            FollowEntry {
                session_id: session_id.to_string(),
                #[cfg(not(test))]
                _watch: watch.0,
            },
        );
        true
    }

    pub(crate) fn remove(&mut self, tab_id: &str) {
        self.by_tab.remove(tab_id);
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.by_tab.len()
    }
}

/// Owns the watcher outside tests. Empty in tests, where no filesystem watch is started.
pub(crate) struct FollowWatchSlot(#[cfg(not(test))] Option<FollowWatch>);

fn start_follow(service: &ServiceContext, tab_id: &str, paths: &[PathBuf]) -> FollowWatchSlot {
    #[cfg(test)]
    {
        let _ = (service, tab_id, paths);
        FollowWatchSlot()
    }
    #[cfg(not(test))]
    {
        match spawn_follow(service.clone(), tab_id.to_string(), paths.to_vec()) {
            Ok(watch) => FollowWatchSlot(Some(watch)),
            Err(error) => {
                log::debug!("[kpi] usage follow for {tab_id} not started: {error}");
                FollowWatchSlot(None)
            }
        }
    }
}

#[cfg(not(test))]
fn spawn_follow(
    service: ServiceContext,
    tab_id: String,
    paths: Vec<PathBuf>,
) -> Result<FollowWatch, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let watched = paths.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else {
            return;
        };
        if event_hits(&event, &watched) {
            let _ = tx.send(());
        }
    })
    .map_err(|error| error.to_string())?;
    let mut parents = Vec::new();
    for path in &paths {
        if let Some(parent) = path.parent() {
            if parent.is_dir() && !parents.iter().any(|seen: &PathBuf| seen == parent) {
                parents.push(parent.to_path_buf());
            }
        }
    }
    for parent in &parents {
        watcher
            .watch(parent, notify::RecursiveMode::NonRecursive)
            .map_err(|error| error.to_string())?;
    }
    std::thread::Builder::new()
        .name("kpi-usage-follow".into())
        .spawn(move || {
            let mut offsets: HashMap<PathBuf, u64> = paths
                .iter()
                .filter_map(|path| {
                    std::fs::metadata(path)
                        .ok()
                        .map(|meta| (path.clone(), meta.len()))
                })
                .collect();
            while rx.recv().is_ok() {
                for path in &paths {
                    let Some(appended) = read_growth(path, &mut offsets) else {
                        continue;
                    };
                    service.observe_bound_source_growth(&tab_id, &appended);
                }
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(FollowWatch { _watcher: watcher })
}

#[cfg(not(test))]
fn event_hits(event: &notify::Event, targets: &[PathBuf]) -> bool {
    event.paths.iter().any(|changed| {
        targets.iter().any(|target| {
            changed == target
                || (changed.file_name() == target.file_name()
                    && changed.parent() == target.parent())
        })
    })
}

#[cfg_attr(test, allow(dead_code))]
fn read_growth(path: &Path, offsets: &mut HashMap<PathBuf, u64>) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = offsets.get(path).copied().unwrap_or(0);
    if len < start {
        offsets.insert(path.to_path_buf(), len);
        return None;
    }
    if len == start {
        return None;
    }
    let mut file = file;
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(len - start).read_to_end(&mut bytes).ok()?;
    offsets.insert(path.to_path_buf(), start + bytes.len() as u64);
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_append_matches_only_the_declared_session_event() {
        let boundary = SessionFileTurnBoundary {
            event_pointer: "/sessionUpdate".into(),
            event_value: "turn_completed".into(),
            session_pointer: "/sessionId".into(),
        };
        let line = br#"{"sessionUpdate":"turn_completed","sessionId":"sess-1","usage":{"input_tokens":1}}"#;
        assert!(boundary.matches_append("sess-1", line));
        assert!(!boundary.matches_append("other", line));
        assert!(!boundary.matches_append(
            "sess-1",
            br#"{"sessionUpdate":"stop","sessionId":"sess-1"}"#
        ));
    }

    #[test]
    fn second_settle_for_the_same_session_does_not_create_a_second_follow() {
        let mut follows = UsageFollows::default();
        let mut starts = 0;
        let mut start = || {
            starts += 1;
            FollowWatchSlot()
        };
        assert!(follows.arm("tab", "sess-1", &mut start));
        assert!(!follows.arm("tab", "sess-1", &mut start));
        assert!(follows.arm("tab", "sess-2", &mut start));
        assert_eq!(starts, 2);
        assert_eq!(follows.len(), 1);
        follows.remove("tab");
        assert_eq!(follows.len(), 0);
    }
}

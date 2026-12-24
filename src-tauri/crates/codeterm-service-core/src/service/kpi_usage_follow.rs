//! Follows bound usage sources after the turn-settled signal.
//!
//! A session-file turn boundary is the KPI boundary for providers that declare one.
//! Providers with neither hooks nor that boundary are read again when the source grows
//! and once more to EOF when the tab closes or its session changes.
//!
//! All followed tabs share a single filesystem watcher and a single background worker
//! thread, and each growth pass reads in bounded chunks.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::Mutex;

use codeterm_plugin::provider::SessionFileTurnBoundary;
use notify::Watcher;

use super::ServiceContext;

const MAX_GROWTH_READ_BYTES: usize = 256 * 1024;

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

    /// Registers the tab's session paths with the shared follow worker. A second settle
    /// for the same session keeps the existing entry; a session change replaces its paths.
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
        book.arm(tab_id, &session_id, paths, || start_shared_worker(self));
    }

    /// Stops following this tab's sources after they have been read to EOF.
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

enum FollowCmd {
    Arm { tab_id: String, paths: Vec<PathBuf> },
    Disarm { tab_id: String },
    Event(Vec<PathBuf>),
    Shutdown,
}

pub(crate) struct FollowWorker {
    tx: Option<Sender<FollowCmd>>,
}

impl FollowWorker {
    #[cfg(test)]
    fn noop() -> Self {
        Self { tx: None }
    }

    fn with_sender(tx: Sender<FollowCmd>) -> Self {
        Self { tx: Some(tx) }
    }

    fn send(&self, cmd: FollowCmd) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(cmd);
        }
    }
}

impl Drop for FollowWorker {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(FollowCmd::Shutdown);
        }
    }
}

/// Shared follow registry across all tabs: at most one watcher and worker thread.
#[derive(Default)]
pub(crate) struct UsageFollows {
    by_tab: HashMap<String, String>,
    worker: Option<FollowWorker>,
}

impl UsageFollows {
    /// Registers or replaces one tab's followed paths; starts the single shared worker once.
    pub(crate) fn arm(
        &mut self,
        tab_id: &str,
        session_id: &str,
        paths: Vec<PathBuf>,
        start_worker: impl FnOnce() -> Option<FollowWorker>,
    ) -> bool {
        if self.worker.is_some()
            && self
                .by_tab
                .get(tab_id)
                .is_some_and(|existing| existing == session_id)
        {
            return false;
        }
        if self.worker.is_none() {
            self.worker = start_worker();
        }
        let Some(worker) = &self.worker else {
            return false;
        };
        self.by_tab
            .insert(tab_id.to_string(), session_id.to_string());
        worker.send(FollowCmd::Arm {
            tab_id: tab_id.to_string(),
            paths,
        });
        true
    }

    /// Disarms one tab and tears down the shared worker when no tabs remain followed.
    pub(crate) fn remove(&mut self, tab_id: &str) {
        if self.by_tab.remove(tab_id).is_some() {
            if self.by_tab.is_empty() {
                self.worker = None;
            } else if let Some(worker) = &self.worker {
                worker.send(FollowCmd::Disarm {
                    tab_id: tab_id.to_string(),
                });
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.by_tab.len()
    }

    #[cfg(test)]
    pub(crate) fn has_worker(&self) -> bool {
        self.worker.is_some()
    }
}

trait DirWatcher: Send + 'static {
    fn watch(&mut self, path: &Path) -> Result<(), String>;
    fn unwatch(&mut self, path: &Path);
}

struct NotifyDirWatcher(notify::RecommendedWatcher);

impl DirWatcher for NotifyDirWatcher {
    fn watch(&mut self, path: &Path) -> Result<(), String> {
        self.0
            .watch(path, notify::RecursiveMode::NonRecursive)
            .map_err(|error| error.to_string())
    }

    fn unwatch(&mut self, path: &Path) {
        let _ = self.0.unwatch(path);
    }
}

fn start_shared_worker(service: &ServiceContext) -> Option<FollowWorker> {
    #[cfg(test)]
    {
        let _ = service;
        Some(FollowWorker::noop())
    }
    #[cfg(not(test))]
    {
        let weak = service.weak_self();
        if weak.strong_count() == 0 {
            return None;
        }
        match spawn_shared_worker(weak) {
            Ok(worker) => Some(worker),
            Err(error) => {
                log::debug!("[kpi] shared usage follow worker not started: {error}");
                None
            }
        }
    }
}

fn unique_existing_parents(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut parents = Vec::new();
    for path in paths {
        if let Some(parent) = path.parent() {
            if parent.is_dir() && !parents.iter().any(|seen: &PathBuf| seen == parent) {
                parents.push(parent.to_path_buf());
            }
        }
    }
    parents
}

fn spawn_shared_worker_with_notify<F>(
    on_growth: F,
) -> Result<(FollowWorker, std::thread::JoinHandle<()>), String>
where
    F: FnMut(&str, &[u8]) -> bool + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel::<FollowCmd>();
    let event_tx = tx.clone();
    let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else {
            return;
        };
        if !event.paths.is_empty() {
            let _ = event_tx.send(FollowCmd::Event(event.paths));
        }
    })
    .map_err(|error| error.to_string())?;
    spawn_worker_with_watcher(NotifyDirWatcher(watcher), tx, rx, on_growth)
}

#[cfg(not(test))]
fn spawn_shared_worker(service: std::sync::Weak<ServiceContext>) -> Result<FollowWorker, String> {
    let (worker, _handle) = spawn_shared_worker_with_notify(move |tab_id, chunk| {
        let Some(svc) = service.upgrade() else {
            return false;
        };
        svc.observe_bound_source_growth(tab_id, chunk);
        true
    })?;
    Ok(worker)
}

fn spawn_worker_with_watcher<W, F>(
    mut watcher: W,
    tx: Sender<FollowCmd>,
    rx: Receiver<FollowCmd>,
    mut on_growth: F,
) -> Result<(FollowWorker, std::thread::JoinHandle<()>), String>
where
    W: DirWatcher,
    F: FnMut(&str, &[u8]) -> bool + Send + 'static,
{
    let handle = std::thread::Builder::new()
        .name("kpi-usage-follow".into())
        .spawn(move || {
            let mut tabs: HashMap<String, Vec<PathBuf>> = HashMap::new();
            let mut tab_parents: HashMap<String, Vec<PathBuf>> = HashMap::new();
            let mut parent_refs: HashMap<PathBuf, usize> = HashMap::new();
            let mut offsets: HashMap<(String, PathBuf), u64> = HashMap::new();

            let disarm_tab = |tab_id: &str,
                              tabs: &mut HashMap<String, Vec<PathBuf>>,
                              tab_parents: &mut HashMap<String, Vec<PathBuf>>,
                              parent_refs: &mut HashMap<PathBuf, usize>,
                              offsets: &mut HashMap<(String, PathBuf), u64>,
                              watcher: &mut W| {
                if let Some(old_paths) = tabs.remove(tab_id) {
                    for path in old_paths {
                        offsets.remove(&(tab_id.to_string(), path));
                    }
                }
                if let Some(old_parents) = tab_parents.remove(tab_id) {
                    for parent in old_parents {
                        if let Some(count) = parent_refs.get_mut(&parent) {
                            *count = count.saturating_sub(1);
                            if *count == 0 {
                                parent_refs.remove(&parent);
                                watcher.unwatch(&parent);
                            }
                        }
                    }
                }
            };

            while let Ok(cmd) = rx.recv() {
                match cmd {
                    FollowCmd::Arm { tab_id, paths } => {
                        disarm_tab(
                            &tab_id,
                            &mut tabs,
                            &mut tab_parents,
                            &mut parent_refs,
                            &mut offsets,
                            &mut watcher,
                        );
                        let parents = unique_existing_parents(&paths);
                        let mut watched_parents = Vec::new();
                        for parent in parents {
                            if let Some(count) = parent_refs.get_mut(&parent) {
                                *count += 1;
                                watched_parents.push(parent);
                            } else if watcher.watch(&parent).is_ok() {
                                parent_refs.insert(parent.clone(), 1);
                                watched_parents.push(parent);
                            }
                        }
                        for path in &paths {
                            let len = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
                            offsets.insert((tab_id.clone(), path.clone()), len);
                        }
                        tabs.insert(tab_id.clone(), paths);
                        tab_parents.insert(tab_id, watched_parents);
                    }
                    FollowCmd::Disarm { tab_id } => {
                        disarm_tab(
                            &tab_id,
                            &mut tabs,
                            &mut tab_parents,
                            &mut parent_refs,
                            &mut offsets,
                            &mut watcher,
                        );
                    }
                    FollowCmd::Event(changed) => {
                        let mut hits = Vec::new();
                        for (tab_id, paths) in &tabs {
                            for target in paths {
                                if paths_hit(&changed, target) {
                                    hits.push((tab_id.clone(), target.clone()));
                                }
                            }
                        }
                        let mut alive = true;
                        for (tab_id, path) in hits {
                            let key = (tab_id.clone(), path.clone());
                            let offset = offsets.entry(key).or_insert(0);
                            read_growth_chunks(&path, offset, MAX_GROWTH_READ_BYTES, |chunk| {
                                if alive && !on_growth(&tab_id, chunk) {
                                    alive = false;
                                }
                            });
                            if !alive {
                                break;
                            }
                        }
                        if !alive {
                            break;
                        }
                    }
                    FollowCmd::Shutdown => break,
                }
            }
            drop(watcher);
        })
        .map_err(|error| error.to_string())?;
    Ok((FollowWorker::with_sender(tx), handle))
}

fn paths_hit(changed_paths: &[PathBuf], target: &Path) -> bool {
    changed_paths.iter().any(|changed| {
        changed == target
            || (changed.file_name() == target.file_name() && changed.parent() == target.parent())
    })
}

/// Reads newly appended bytes in bounded chunks (`<= max_chunk`), keeping line boundaries
/// intact whenever a newline falls inside the chunk. On truncation or rotation (`len < offset`),
/// resets to byte 0 and reads `0..len`.
fn read_growth_chunks(
    path: &Path,
    offset: &mut u64,
    max_chunk: usize,
    mut on_chunk: impl FnMut(&[u8]),
) {
    if max_chunk == 0 {
        return;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return;
    };
    let Ok(len) = file.metadata().map(|meta| meta.len()) else {
        return;
    };
    if len < *offset {
        *offset = 0;
    }
    if len == *offset {
        return;
    }
    if file.seek(SeekFrom::Start(*offset)).is_err() {
        return;
    }
    let mut buf = vec![0u8; max_chunk];
    while *offset < len {
        let to_read = (len - *offset).min(max_chunk as u64) as usize;
        let Ok(n) = file.read(&mut buf[..to_read]) else {
            return;
        };
        if n == 0 {
            return;
        }
        let remaining = *offset + (n as u64) < len;
        let take = if remaining {
            buf[..n]
                .iter()
                .rposition(|byte| *byte == b'\n')
                .map_or(n, |nl| nl + 1)
        } else {
            n
        };
        *offset += take as u64;
        on_chunk(&buf[..take]);
        if take < n && file.seek(SeekFrom::Start(*offset)).is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests;

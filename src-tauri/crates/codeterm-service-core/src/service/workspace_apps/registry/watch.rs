use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use codeterm_util::watch_plan::{covering_set_excluding, PathCase, MAX_WATCHES};
use notify::event::{AccessKind, AccessMode, ModifyKind};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use serde_json::json;

use super::{RegistryInner, WorkspaceAppsRegistry};
use crate::multiplexer::commands::MuxState;
use crate::ports::host::UiEvents;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{WorkspaceAppError, WorkspaceAppSource};
use crate::service::ServiceContext;

pub(super) trait PathWatcher: Send {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()>;
    fn unwatch(&mut self, path: &Path) -> notify::Result<()>;
}

impl PathWatcher for RecommendedWatcher {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
        Watcher::watch(self, path, mode)
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        Watcher::unwatch(self, path)
    }
}

struct NoopWatcher;

impl PathWatcher for NoopWatcher {
    fn watch(&mut self, _path: &Path, _mode: RecursiveMode) -> notify::Result<()> {
        Ok(())
    }

    fn unwatch(&mut self, _path: &Path) -> notify::Result<()> {
        Ok(())
    }
}

pub(super) fn watch_root_for_source(source: &WorkspaceAppSource) -> Option<PathBuf> {
    match source {
        WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
        WorkspaceAppSource::Url {
            watch_path: Some(path),
            ..
        } => Some(PathBuf::from(path)),
        WorkspaceAppSource::Url {
            watch_path: None, ..
        }
        | WorkspaceAppSource::Backend
        | WorkspaceAppSource::Builtin { .. }
        | WorkspaceAppSource::Core { .. }
        | WorkspaceAppSource::Surface { .. } => None,
    }
}

pub(crate) fn resolve_watch_path_dir(
    raw: &str,
    fallback_base: Option<&Path>,
) -> Result<PathBuf, WorkspaceAppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::BadRequest(
            "App watch_path must be a non-empty directory path".into(),
        ));
    }
    let candidate = Path::new(trimmed);
    let resolved = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        if candidate
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(WorkspaceAppError::BadRequest(
                "Relative watch_path must not contain '..' path traversal".into(),
            ));
        }
        let base = fallback_base.ok_or_else(|| {
            WorkspaceAppError::BadRequest(
                "Relative watch_path requires a workspace or tab working directory".into(),
            )
        })?;
        base.join(candidate)
    };
    if !resolved.is_dir() {
        return Err(WorkspaceAppError::BadRequest(
            "App watch_path does not exist or is not a directory".into(),
        ));
    }
    resolved
        .canonicalize()
        .map_err(|e| WorkspaceAppError::BadRequest(format!("App watch_path is unreadable: {e}")))
}

fn is_ignored_name(name: &OsStr) -> bool {
    let lossy = name.to_string_lossy();
    lossy.starts_with('.') || lossy.eq_ignore_ascii_case("node_modules")
}

pub(super) fn is_ignored_relative_path(root: &Path, path: &Path, case: PathCase) -> bool {
    if !case.within(path, root) {
        return true;
    }
    let root_len = root.components().count();
    let mut rel = path.components().skip(root_len);
    let Some(first) = rel.next() else {
        return false;
    };
    let next = rel.next();
    if next.is_none() {
        if let Component::Normal(name) = first {
            if name.eq_ignore_ascii_case(store::MANIFEST_FILE) {
                return true;
            }
        }
    }
    std::iter::once(first)
        .chain(next)
        .chain(rel)
        .any(|component| match component {
            Component::Normal(name) => is_ignored_name(name),
            _ => false,
        })
}

fn is_read_only_access(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Access(_))
        && !matches!(
            kind,
            EventKind::Access(AccessKind::Close(AccessMode::Write))
        )
}

fn is_structural_change(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
    )
}

fn is_already_released(error: &notify::Error) -> bool {
    match &error.kind {
        notify::ErrorKind::WatchNotFound | notify::ErrorKind::PathNotFound => true,
        notify::ErrorKind::Io(io) => matches!(
            io.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidInput
        ),
        _ => false,
    }
}

fn unwatch_idempotent(watcher: &mut dyn PathWatcher, path: &Path) -> notify::Result<()> {
    match watcher.unwatch(path) {
        Ok(()) => Ok(()),
        Err(error) if is_already_released(&error) => Ok(()),
        Err(error) => Err(error),
    }
}

fn canonical_root(root: &Path) -> std::io::Result<PathBuf> {
    let absolute = std::path::absolute(root)?;
    for ancestor in absolute.ancestors() {
        match ancestor.canonicalize() {
            Ok(canonical) => {
                let suffix = absolute
                    .strip_prefix(ancestor)
                    .map_err(std::io::Error::other)?;
                return Ok(canonical.join(suffix));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "App watch root has no existing ancestor",
    ))
}

#[derive(Clone, Debug)]
struct RegisteredWatch {
    root: PathBuf,
    generation: u64,
}

#[derive(Clone)]
pub(super) struct WatchEventState {
    apps: Arc<Mutex<HashMap<String, RegisteredWatch>>>,
    dirty_apps: Arc<Mutex<HashMap<String, u64>>>,
    needs_replan: Arc<AtomicBool>,
    sender: SyncSender<()>,
}

impl WatchEventState {
    pub(super) fn publish(&self, event: notify::Result<Event>) {
        self.publish_with_case(event, PathCase::native());
    }

    pub(super) fn publish_with_case(&self, event: notify::Result<Event>, case: PathCase) {
        let mut matched: Vec<(String, u64)> = Vec::new();
        let mut replan = false;
        match event {
            Ok(ev) => {
                if is_read_only_access(&ev.kind) {
                    return;
                }
                let apps = self.apps.lock();
                if ev.paths.is_empty() {
                    matched.extend(apps.iter().map(|(id, reg)| (id.clone(), reg.generation)));
                    replan = true;
                } else {
                    for (app_id, reg) in apps.iter() {
                        let hits = ev
                            .paths
                            .iter()
                            .any(|path| !is_ignored_relative_path(&reg.root, path, case));
                        if hits {
                            matched.push((app_id.clone(), reg.generation));
                        }
                    }
                    if !matched.is_empty() && is_structural_change(&ev.kind) {
                        replan = true;
                    }
                }
            }
            Err(error) => {
                log::debug!("[workspace-apps] filesystem watcher event error: {error}");
                let apps = self.apps.lock();
                matched.extend(apps.iter().map(|(id, reg)| (id.clone(), reg.generation)));
                replan = true;
            }
        }
        if matched.is_empty() {
            return;
        }
        {
            let mut dirty = self.dirty_apps.lock();
            for (app_id, generation) in matched {
                dirty
                    .entry(app_id)
                    .and_modify(|current| *current = (*current).max(generation))
                    .or_insert(generation);
            }
        }
        if replan {
            self.needs_replan.store(true, Ordering::Release);
        }
        let _ = self.sender.try_send(());
    }

    pub(super) fn drain_dirty(&self) -> Vec<(String, u64)> {
        let mut dirty = self.dirty_apps.lock();
        let mut items: Vec<(String, u64)> = dirty.drain().collect();
        items.sort_by(|a, b| a.0.cmp(&b.0));
        items
    }
}

struct WatchCore {
    watcher: Box<dyn PathWatcher>,
    watched: HashMap<PathBuf, RecursiveMode>,
    state: WatchEventState,
}

impl WatchCore {
    fn reconcile_watches(&mut self) -> notify::Result<()> {
        let roots: Vec<PathBuf> = self
            .state
            .apps
            .lock()
            .values()
            .map(|reg| reg.root.clone())
            .collect();
        let desired = desired_watches(&roots)?;
        for (path, mode) in &self.watched {
            if desired.get(path) != Some(mode) {
                let _ = unwatch_idempotent(self.watcher.as_mut(), path);
            }
        }
        self.watched
            .retain(|path, mode| desired.get(path) == Some(mode));
        for (path, mode) in desired {
            if self.watched.get(&path) != Some(&mode) {
                match self.watcher.watch(&path, mode) {
                    Ok(()) => {
                        self.watched.insert(path, mode);
                    }
                    Err(_) if path.try_exists().is_ok_and(|exists| !exists) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(())
    }

    fn unwatch_all(&mut self) {
        let paths: Vec<PathBuf> = self.watched.drain().map(|(path, _)| path).collect();
        for path in paths {
            let _ = unwatch_idempotent(self.watcher.as_mut(), &path);
        }
        self.watcher = Box::new(NoopWatcher);
    }
}

fn desired_watches(roots: &[PathBuf]) -> notify::Result<HashMap<PathBuf, RecursiveMode>> {
    let mut desired = HashMap::new();
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        let plan = covering_set_excluding(root, false, is_ignored_name)
            .map_err(|error| notify::Error::generic(&error))?;
        for watch in plan {
            let mode = if watch.recursive {
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            };
            desired
                .entry(watch.path)
                .and_modify(|existing: &mut RecursiveMode| {
                    if mode == RecursiveMode::Recursive {
                        *existing = RecursiveMode::Recursive;
                    }
                })
                .or_insert(mode);
        }
    }
    if desired.len() > MAX_WATCHES {
        return Err(notify::Error::generic(&format!(
            "workspace app watch limit exceeded: {} directories (max {MAX_WATCHES})",
            desired.len()
        )));
    }
    Ok(desired)
}

pub(super) struct AppWatchManager {
    core: Arc<Mutex<WatchCore>>,
    state: WatchEventState,
    stopped: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl AppWatchManager {
    fn start_live(
        inner: Arc<Mutex<RegistryInner>>,
        mux: MuxState,
        ui: Arc<dyn UiEvents>,
    ) -> notify::Result<Self> {
        let (sender, receiver) = mpsc::sync_channel(1);
        let state = WatchEventState {
            apps: Arc::new(Mutex::new(HashMap::new())),
            dirty_apps: Arc::new(Mutex::new(HashMap::new())),
            needs_replan: Arc::new(AtomicBool::new(false)),
            sender,
        };
        let callback = state.clone();
        let watcher = RecommendedWatcher::new(
            move |event| callback.publish(event),
            Config::default().with_follow_symlinks(false),
        )?;
        Ok(Self::from_parts(
            Box::new(watcher),
            state,
            receiver,
            Arc::new(move |app_id, generation| {
                refresh_content_revision(&inner, &mux, &ui, app_id, generation);
            }),
        ))
    }

    pub(super) fn from_parts(
        watcher: Box<dyn PathWatcher>,
        state: WatchEventState,
        receiver: Receiver<()>,
        on_refresh: Arc<dyn Fn(&str, u64) + Send + Sync>,
    ) -> Self {
        let core = Arc::new(Mutex::new(WatchCore {
            watcher,
            watched: HashMap::new(),
            state: state.clone(),
        }));
        let stopped = Arc::new(AtomicBool::new(false));
        let worker_core = Arc::clone(&core);
        let worker_state = state.clone();
        let worker_stopped = Arc::clone(&stopped);
        let handle = thread::Builder::new()
            .name("workspace-apps-watch".to_string())
            .spawn(move || {
                while receiver.recv().is_ok() {
                    if worker_stopped.load(Ordering::Acquire) {
                        break;
                    }
                    if worker_state.needs_replan.swap(false, Ordering::AcqRel) {
                        let replan_result = worker_core.lock().reconcile_watches();
                        if let Err(err) = replan_result {
                            log::debug!("[workspace-apps] file watch replan failed: {err}");
                        }
                    }
                    let dirty = worker_state.drain_dirty();
                    for (app_id, generation) in dirty {
                        if worker_stopped.load(Ordering::Acquire) {
                            break;
                        }
                        on_refresh(&app_id, generation);
                    }
                }
            })
            .ok();
        Self {
            core,
            state,
            stopped,
            worker: handle,
        }
    }

    pub(super) fn register(
        &self,
        app_id: &str,
        root: &Path,
        generation: u64,
    ) -> notify::Result<()> {
        let canonical = canonical_root(root).map_err(notify::Error::io)?;
        if !canonical.is_dir() {
            return Err(notify::Error::path_not_found());
        }
        let mut core = self.core.lock();
        let previous = {
            let mut apps = self.state.apps.lock();
            if apps
                .get(app_id)
                .is_some_and(|existing| existing.generation > generation)
            {
                return Ok(());
            }
            apps.insert(
                app_id.to_string(),
                RegisteredWatch {
                    root: canonical,
                    generation,
                },
            )
        };
        self.state.dirty_apps.lock().remove(app_id);
        if let Err(err) = core.reconcile_watches() {
            let mut apps = self.state.apps.lock();
            match previous {
                Some(prev) => {
                    apps.insert(app_id.to_string(), prev);
                }
                None => {
                    apps.remove(app_id);
                }
            }
            drop(apps);
            let _ = core.reconcile_watches();
            return Err(err);
        }
        Ok(())
    }

    pub(super) fn unregister(&self, app_id: &str) {
        let mut core = self.core.lock();
        let removed = self.state.apps.lock().remove(app_id).is_some();
        self.state.dirty_apps.lock().remove(app_id);
        if !removed {
            return;
        }
        if let Err(err) = core.reconcile_watches() {
            log::debug!("[workspace-apps] file watch cleanup failed for '{app_id}': {err}");
        }
    }

    pub(super) fn unregister_under(&self, dir: &Path) {
        let Ok(canonical_dir) = canonical_root(dir) else {
            return;
        };
        let case = PathCase::native();
        let mut core = self.core.lock();
        let removed_ids: Vec<String> = {
            let mut apps = self.state.apps.lock();
            let matching: Vec<String> = apps
                .iter()
                .filter(|(_, reg)| case.within(&reg.root, &canonical_dir))
                .map(|(id, _)| id.clone())
                .collect();
            for id in &matching {
                apps.remove(id);
            }
            matching
        };
        if !removed_ids.is_empty() {
            let mut dirty = self.state.dirty_apps.lock();
            for id in &removed_ids {
                dirty.remove(id);
            }
            drop(dirty);
            let _ = core.reconcile_watches();
        }
    }
}

impl Drop for AppWatchManager {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        {
            let mut core = self.core.lock();
            self.state.apps.lock().clear();
            self.state.dirty_apps.lock().clear();
            core.unwatch_all();
        }
        let _ = self.state.sender.try_send(());
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

pub(super) fn refresh_content_revision(
    inner: &Arc<Mutex<RegistryInner>>,
    mux: &MuxState,
    ui: &Arc<dyn UiEvents>,
    app_id: &str,
    expected_generation: u64,
) -> bool {
    let mut updated = {
        let mut guard = inner.lock();
        let Some(entry) = guard.active.get_mut(app_id) else {
            return false;
        };
        if entry.watch_generation != expected_generation {
            return false;
        }
        entry.instance.revision = entry.instance.revision.saturating_add(1);
        entry.instance.clone()
    };
    if let Some(title) = updated
        .controller_tab_id
        .as_deref()
        .and_then(|tab_id| mux.read().get_tab(tab_id).map(|tab| tab.title.clone()))
    {
        updated.controller_tab_title = Some(title);
    }
    ui.emit(
        "workspace-app-updated",
        json!({
            "app_id": updated.app_id,
            "slug": updated.slug,
            "workspace_id": updated.workspace_id,
            "revision": updated.revision,
            "instance": updated,
        }),
    );
    ui.emit(
        "workspace-apps-changed",
        json!({ "workspace_id": updated.workspace_id }),
    );
    true
}

impl WorkspaceAppsRegistry {
    pub(crate) fn sync_app_watch(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        source: &WorkspaceAppSource,
    ) {
        let Some(root) = watch_root_for_source(source) else {
            self.unregister_app_watch(app_id);
            return;
        };
        let generation = {
            let guard = self.inner.lock();
            let Some(entry) = guard.active.get(app_id) else {
                return;
            };
            entry.watch_generation
        };
        let mut slot = self.watchers.lock();
        if slot.is_none() {
            match AppWatchManager::start_live(
                Arc::clone(&self.inner),
                Arc::clone(&svc.mux),
                Arc::clone(&svc.ui),
            ) {
                Ok(manager) => *slot = Some(manager),
                Err(err) => {
                    log::debug!(
                        "[workspace-apps] file watch unavailable for '{app_id}' ({}): {err}",
                        root.display()
                    );
                    return;
                }
            }
        }
        let Some(manager) = slot.as_ref() else {
            return;
        };
        if let Err(err) = manager.register(app_id, &root, generation) {
            log::debug!(
                "[workspace-apps] file watch skipped for '{app_id}' ({}): {err}",
                root.display()
            );
        }
    }

    pub(crate) fn unregister_app_watch(&self, app_id: &str) {
        let slot = self.watchers.lock();
        if let Some(manager) = slot.as_ref() {
            manager.unregister(app_id);
        }
    }

    pub(crate) fn unregister_watches_under(&self, dir: &Path) {
        let slot = self.watchers.lock();
        if let Some(manager) = slot.as_ref() {
            manager.unregister_under(dir);
        }
    }

    #[cfg(test)]
    pub(super) fn install_test_watcher(
        &self,
        svc: &ServiceContext,
        watcher: Box<dyn PathWatcher>,
    ) -> (WatchEventState, Receiver<()>) {
        let (sender, receiver) = mpsc::sync_channel(1);
        let (gate_tx, gate_rx) = mpsc::sync_channel(1);
        let state = WatchEventState {
            apps: Arc::new(Mutex::new(HashMap::new())),
            dirty_apps: Arc::new(Mutex::new(HashMap::new())),
            needs_replan: Arc::new(AtomicBool::new(false)),
            sender,
        };
        let inner = Arc::clone(&self.inner);
        let mux = Arc::clone(&svc.mux);
        let ui = Arc::clone(&svc.ui);
        let manager = AppWatchManager::from_parts(
            watcher,
            state.clone(),
            gate_rx,
            Arc::new(move |app_id, generation| {
                refresh_content_revision(&inner, &mux, &ui, app_id, generation);
            }),
        );
        *self.watchers.lock() = Some(manager);
        drop(gate_tx);
        (state, receiver)
    }

    #[cfg(test)]
    pub(super) fn install_live_test_watcher(
        &self,
        svc: &ServiceContext,
        watcher: Box<dyn PathWatcher>,
    ) -> (WatchEventState, Receiver<String>) {
        let (sender, receiver) = mpsc::sync_channel(1);
        let (done_tx, done_rx) = mpsc::channel();
        let state = WatchEventState {
            apps: Arc::new(Mutex::new(HashMap::new())),
            dirty_apps: Arc::new(Mutex::new(HashMap::new())),
            needs_replan: Arc::new(AtomicBool::new(false)),
            sender,
        };
        let inner = Arc::clone(&self.inner);
        let mux = Arc::clone(&svc.mux);
        let ui = Arc::clone(&svc.ui);
        let manager = AppWatchManager::from_parts(
            watcher,
            state.clone(),
            receiver,
            Arc::new(move |app_id, generation| {
                if refresh_content_revision(&inner, &mux, &ui, app_id, generation) {
                    let _ = done_tx.send(app_id.to_string());
                }
            }),
        );
        *self.watchers.lock() = Some(manager);
        (state, done_rx)
    }
}

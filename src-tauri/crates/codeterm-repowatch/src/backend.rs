use notify::{
    Config as NotifyConfig, Event, EventHandler, RecommendedWatcher, RecursiveMode, Watcher,
    WatcherKind,
};
#[cfg(not(target_os = "macos"))]
use notify_debouncer_mini::{new_debouncer_opt, Config as DebouncerConfig, DebounceEventResult};
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Coalescing window for a burst an event already started. Elapsed time only
/// delays delivery; it never discovers a change, and absence is never evidence.
pub const DEBOUNCE: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchSpec {
    pub path: PathBuf,
    pub recursive: bool,
    /// Absent in a fresh repository; its parent's non-recursive watch covers it.
    pub optional: bool,
    pub partitioned: bool,
}

impl WatchSpec {
    pub fn worktree(path: PathBuf) -> Self {
        Self {
            partitioned: true,
            ..Self::shallow(path)
        }
    }

    pub fn recursive(path: PathBuf) -> Self {
        Self {
            path,
            recursive: true,
            optional: false,
            partitioned: false,
        }
    }

    pub fn shallow(path: PathBuf) -> Self {
        Self {
            path,
            recursive: false,
            optional: false,
            partitioned: false,
        }
    }

    pub fn optional_recursive(path: PathBuf) -> Self {
        Self {
            path,
            recursive: true,
            optional: true,
            partitioned: false,
        }
    }
}

/// What a live watch reports. `Rescan` and `Failed` both mean the watch can no
/// longer be trusted, so both must reach the UI rather than the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchSignal {
    Batch(Vec<PathBuf>),
    CoverageChanged,
    Rescan,
    Failed(String),
}

pub type BatchHandler = Box<dyn FnMut(WatchSignal) + Send + 'static>;
pub type RescanSink = Arc<dyn Fn() + Send + Sync>;

/// A live OS watch. Dropping it releases every backend handle it owns.
pub trait ActiveWatch: Send {
    fn update(&mut self, specs: &[WatchSpec]) -> Result<(), String>;
}

/// The construction seam. A test injects a backend that refuses or one that
/// hands back its handler, which is the only deterministic way to drive both.
pub trait WatchBackend: Send + Sync {
    fn build(
        &self,
        specs: &[WatchSpec],
        handler: BatchHandler,
    ) -> Result<Box<dyn ActiveWatch>, String>;
}

/// `notify` flags an event when events may have been missed. The debouncer
/// destroys that flag, so it is intercepted upstream of it.
pub fn is_rescan(event: &notify::Result<Event>) -> bool {
    matches!(event, Ok(e) if e.need_rescan())
}

pub fn is_observation_only(event: &notify::Result<Event>) -> bool {
    matches!(event, Ok(e) if matches!(e.kind, notify::EventKind::Access(_)))
}

/// Sits between the backend and the debouncer, lifting the rescan flag out
/// before the zero-path event is dropped, then forwarding untouched.
pub struct RescanRelay<F: EventHandler> {
    inner: F,
    sink: Option<RescanSink>,
    changes: Option<Arc<parking_lot::Mutex<crate::coverage::PendingChanges>>>,
}

impl<F: EventHandler> RescanRelay<F> {
    pub fn new(inner: F, sink: Option<RescanSink>) -> Self {
        Self {
            inner,
            sink,
            changes: None,
        }
    }
}

impl<F: EventHandler> EventHandler for RescanRelay<F> {
    fn handle_event(&mut self, event: notify::Result<Event>) {
        if let Ok(event) = &event {
            if let Some(changes) = &self.changes {
                changes.lock().record(event);
            }
        }
        if is_rescan(&event) {
            if let Some(sink) = &self.sink {
                sink();
            }
        }
        if is_observation_only(&event) {
            return;
        }
        self.inner.handle_event(event);
    }
}

thread_local! {
    /// Read by `RescanWatcher::new`, which the debouncer calls synchronously on
    /// this same thread while `build` is still on the stack.
    pub(super) static RESCAN_SINK: RefCell<Option<RescanSink>> = const { RefCell::new(None) };
    pub(super) static COVERAGE_CHANGES: RefCell<Option<Arc<parking_lot::Mutex<crate::coverage::PendingChanges>>>> = const { RefCell::new(None) };
}

pub(super) struct RescanWatcher {
    inner: RecommendedWatcher,
}

impl Watcher for RescanWatcher {
    fn new<F: EventHandler>(event_handler: F, config: NotifyConfig) -> notify::Result<Self> {
        let sink = RESCAN_SINK.with(|slot| slot.borrow_mut().take());
        let mut relay = RescanRelay::new(event_handler, sink);
        relay.changes = COVERAGE_CHANGES.with(|slot| slot.borrow_mut().take());
        let inner = RecommendedWatcher::new(relay, admission_config(config))?;
        Ok(Self { inner })
    }

    fn watch(&mut self, path: &Path, recursive_mode: RecursiveMode) -> notify::Result<()> {
        if path
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.file_type().is_symlink())
        {
            return Err(notify::Error::generic("watch admission refused a symlink")
                .add_path(path.to_path_buf()));
        }
        self.inner.watch(path, recursive_mode)
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        self.inner.unwatch(path)
    }

    fn configure(&mut self, option: NotifyConfig) -> notify::Result<bool> {
        self.inner.configure(option)
    }

    fn kind() -> WatcherKind {
        RecommendedWatcher::kind()
    }
}

pub(crate) fn admission_config(config: NotifyConfig) -> NotifyConfig {
    config.with_follow_symlinks(false)
}

pub struct NotifyBackend;

#[cfg(not(target_os = "macos"))]
enum Command {
    Set(Vec<WatchSpec>, std::sync::mpsc::Sender<Result<(), String>>),
    Signal(WatchSignal),
    Batch(Vec<PathBuf>, Vec<crate::coverage::Change>),
    Stop,
}

#[cfg(not(target_os = "macos"))]
fn coalesce_queued_batches(
    incoming: &std::sync::mpsc::Receiver<Command>,
    mut paths: Vec<PathBuf>,
    mut changes: Vec<crate::coverage::Change>,
) -> (Vec<PathBuf>, Vec<crate::coverage::Change>, Option<Command>) {
    let mut coalesced = false;
    let deferred = loop {
        match incoming.try_recv() {
            Ok(Command::Batch(more_paths, more_changes)) => {
                paths.extend(more_paths);
                crate::coverage::merge_changes(&mut changes, more_changes);
                coalesced = true;
            }
            Ok(other) => break Some(other),
            Err(_) => break None,
        }
    };
    if coalesced {
        paths.sort();
        paths.dedup();
    }
    (paths, changes, deferred)
}

#[cfg(not(target_os = "macos"))]
struct NotifyWatch {
    commands: std::sync::mpsc::Sender<Command>,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[cfg(not(target_os = "macos"))]
impl ActiveWatch for NotifyWatch {
    fn update(&mut self, specs: &[WatchSpec]) -> Result<(), String> {
        let (reply, result) = std::sync::mpsc::channel();
        self.commands
            .send(Command::Set(specs.to_vec(), reply))
            .map_err(|e| e.to_string())?;
        result.recv().map_err(|e| e.to_string())?
    }
}

#[cfg(not(target_os = "macos"))]
impl Drop for NotifyWatch {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl WatchBackend for NotifyBackend {
    fn build(
        &self,
        specs: &[WatchSpec],
        handler: BatchHandler,
    ) -> Result<Box<dyn ActiveWatch>, String> {
        #[cfg(target_os = "macos")]
        {
            return crate::macos_backend::build(specs, handler);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut handler = handler;
            let (dispatch, signals) = std::sync::mpsc::channel();
            std::thread::Builder::new()
                .name("repository-watch-dispatch".into())
                .spawn(move || {
                    let _ =
                        codeterm_util::thread_priority::lower_current("repository-watch-dispatch");
                    while let Ok(signal) = signals.recv() {
                        handler(signal);
                    }
                })
                .map_err(|error| error.to_string())?;
            let (commands, incoming) = std::sync::mpsc::channel();
            let events = commands.clone();
            let (ready, started) = std::sync::mpsc::channel();
            let initial = specs.to_vec();
            let thread = std::thread::Builder::new()
                .name("repository-watch-set".into())
                .spawn(move || {
                    let _ = codeterm_util::thread_priority::lower_current("repository-watch-set");
                    let on_rescan = events.clone();
                    let changes = Arc::new(parking_lot::Mutex::new(
                        crate::coverage::PendingChanges::default(),
                    ));
                    COVERAGE_CHANGES.with(|slot| *slot.borrow_mut() = Some(changes.clone()));
                    RESCAN_SINK.with(|slot| {
                        *slot.borrow_mut() = Some(Arc::new(move || {
                            let _ = on_rescan.send(Command::Signal(WatchSignal::Rescan));
                        }))
                    });
                    let built = new_debouncer_opt::<_, RescanWatcher>(
                        DebouncerConfig::default().with_timeout(DEBOUNCE),
                        move |result: DebounceEventResult| {
                            let command = match result {
                                Ok(events) => {
                                    let mut paths: Vec<_> =
                                        events.into_iter().map(|e| e.path).collect();
                                    paths.sort();
                                    paths.dedup();
                                    let changed = changes.lock().take(&paths);
                                    Command::Batch(paths, changed)
                                }
                                Err(error) => {
                                    changes.lock().clear();
                                    Command::Signal(WatchSignal::Failed(error.to_string()))
                                }
                            };
                            let _ = events.send(command);
                        },
                    );
                    RESCAN_SINK.with(|slot| *slot.borrow_mut() = None);
                    COVERAGE_CHANGES.with(|slot| *slot.borrow_mut() = None);
                    let mut debouncer = match built {
                        Ok(value) => value,
                        Err(error) => {
                            let _ = ready.send(Err(error.to_string()));
                            return;
                        }
                    };
                    let mut active = std::collections::BTreeMap::new();
                    let mut specs = initial;
                    let mut coverage = crate::coverage::Coverage::default();
                    let result = coverage.reconcile(debouncer.watcher(), &mut active, &specs, &[]);
                    let failed = result.is_err();
                    if ready.send(result.map(|_| ())).is_err() || failed {
                        return;
                    }
                    let mut next_command = None;
                    while let Some(command) = next_command.take().or_else(|| incoming.recv().ok()) {
                        match command {
                            Command::Stop => break,
                            Command::Set(updated, reply) => {
                                coverage.invalidate();
                                let result = coverage.reconcile(
                                    debouncer.watcher(),
                                    &mut active,
                                    &updated,
                                    &[],
                                );
                                if result.is_ok() {
                                    specs = updated;
                                }
                                if matches!(result, Ok(true)) {
                                    let _ = dispatch.send(WatchSignal::CoverageChanged);
                                }
                                if let Err(error) = &result {
                                    let _ = dispatch.send(WatchSignal::Failed(error.clone()));
                                }
                                let _ = reply.send(result.map(|_| ()));
                            }
                            Command::Batch(paths, changes) => {
                                let (paths, changes, deferred) =
                                    coalesce_queued_batches(&incoming, paths, changes);
                                next_command = deferred;
                                match coverage.reconcile(
                                    debouncer.watcher(),
                                    &mut active,
                                    &specs,
                                    &changes,
                                ) {
                                    Ok(true) => {
                                        let _ = dispatch.send(WatchSignal::CoverageChanged);
                                    }
                                    Ok(false) => {}
                                    Err(error) => {
                                        let _ = dispatch.send(WatchSignal::Failed(error));
                                    }
                                }
                                let _ = dispatch.send(WatchSignal::Batch(paths));
                            }
                            Command::Signal(signal) => {
                                if coverage.invalidate_on_signal(&signal) {
                                    match coverage.reconcile(
                                        debouncer.watcher(),
                                        &mut active,
                                        &specs,
                                        &[],
                                    ) {
                                        Ok(true) => {
                                            let _ = dispatch.send(WatchSignal::CoverageChanged);
                                        }
                                        Ok(false) => {}
                                        Err(error) => {
                                            let _ = dispatch.send(WatchSignal::Failed(error));
                                        }
                                    }
                                }
                                let _ = dispatch.send(signal);
                            }
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
            let watch = NotifyWatch {
                commands,
                thread: Some(thread),
            };
            started.recv().map_err(|e| e.to_string())??;
            Ok(Box::new(watch))
        }
    }
}

#[cfg(test)]
pub(crate) fn refresh_coverage(
    watcher: &mut (impl Watcher + ?Sized),
    active: &mut std::collections::BTreeMap<PathBuf, bool>,
    specs: &[WatchSpec],
    paths: &[PathBuf],
    replaced: bool,
) -> Vec<WatchSignal> {
    if !replaced && !super::subscriptions::topology_changed(specs, active, paths) {
        return Vec::new();
    }
    let result = (|| {
        let mut changed = super::subscriptions::reconcile(watcher, active, specs)?;
        if replaced {
            let before = active.len();
            super::subscriptions::invalidate(watcher, active, paths)?;
            changed |= before != active.len();
            changed |= super::subscriptions::reconcile(watcher, active, specs)?;
        }
        Ok::<_, String>(changed)
    })();
    match result {
        Ok(true) => vec![WatchSignal::CoverageChanged],
        Ok(false) => Vec::new(),
        Err(error) => vec![WatchSignal::Failed(error)],
    }
}

#[cfg(all(test, not(target_os = "macos")))]
#[test]
fn coalesce_queued_batches_merges_burst_and_preserves_following_command() {
    let (tx, rx) = std::sync::mpsc::channel();
    tx.send(Command::Batch(
        vec![PathBuf::from("b.rs"), PathBuf::from("a.rs")],
        vec![crate::coverage::Change {
            path: PathBuf::from("b.rs"),
            directory: Some(false),
            replaced: false,
            created: false,
        }],
    ))
    .unwrap();
    tx.send(Command::Batch(
        vec![PathBuf::from("a.rs"), PathBuf::from("c.rs")],
        vec![crate::coverage::Change {
            path: PathBuf::from("b.rs"),
            directory: Some(true),
            replaced: true,
            created: false,
        }],
    ))
    .unwrap();
    tx.send(Command::Stop).unwrap();

    let (paths, changes, deferred) = coalesce_queued_batches(
        &rx,
        vec![PathBuf::from("a.rs")],
        vec![crate::coverage::Change {
            path: PathBuf::from("a.rs"),
            directory: Some(false),
            replaced: false,
            created: false,
        }],
    );
    assert_eq!(
        paths,
        vec![
            PathBuf::from("a.rs"),
            PathBuf::from("b.rs"),
            PathBuf::from("c.rs")
        ]
    );
    assert_eq!(changes.len(), 2);
    let b = changes
        .iter()
        .find(|c| c.path == PathBuf::from("b.rs"))
        .unwrap();
    assert_eq!(b.directory, Some(true));
    assert!(b.replaced);
    assert!(matches!(deferred, Some(Command::Stop)));
}

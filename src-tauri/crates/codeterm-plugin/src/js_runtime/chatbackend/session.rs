//! Per-session runtime of a JS chatBackend: an optional dedicated VM, plus the
//! wake handle that host jobs signal when they make progress for that session.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::Notify;

use super::super::vm::PluginVm;

pub(super) struct SessionRuntime {
    /// `None` when the backend runs every session on its plugin VM.
    pub(super) vm: Option<Arc<PluginVm>>,
    pub(super) wake: Arc<Notify>,
    pub(super) workspace_roots: Arc<WorkspaceRoots>,
}

/// Canonical sandbox roots of a session's cwd and pad, resolved through the
/// filesystem once; every later call only re-grants them.
#[derive(Default)]
pub(super) struct WorkspaceRoots {
    resolved: parking_lot::Mutex<HashMap<PathBuf, PathBuf>>,
}

impl WorkspaceRoots {
    /// The root for `source`; an unresolved source (missing directory) is retried next call.
    pub(super) fn root(
        &self,
        source: &Path,
        resolve: impl FnOnce(&Path) -> Option<PathBuf>,
    ) -> Option<PathBuf> {
        if let Some(root) = self.resolved.lock().get(source) {
            return Some(root.clone());
        }
        let root = resolve(source)?;
        self.resolved
            .lock()
            .insert(source.to_path_buf(), root.clone());
        Some(root)
    }
}

/// A dedicated session VM: the sandbox plugin id its host jobs carry and its runtime identity.
#[derive(Clone)]
pub(in crate::js_runtime) struct SessionOwner {
    plugin_id: String,
    vm: String,
}

impl SessionOwner {
    pub(in crate::js_runtime) fn new(plugin_id: &str, vm: &str) -> Self {
        Self {
            plugin_id: plugin_id.to_owned(),
            vm: vm.to_owned(),
        }
    }
}

#[derive(Clone)]
struct Scope {
    owner: Option<SessionOwner>,
    wake: Arc<Notify>,
}

thread_local! {
    static CURRENT: RefCell<Option<Scope>> = const { RefCell::new(None) };
}

/// Marks the session call running on this thread; host jobs it starts capture it.
pub(in crate::js_runtime) struct ScopeGuard {
    previous: Option<Scope>,
}

pub(in crate::js_runtime) fn enter(owner: Option<SessionOwner>, wake: Arc<Notify>) -> ScopeGuard {
    let scope = Scope { owner, wake };
    ScopeGuard {
        previous: CURRENT.with(|current| current.replace(Some(scope))),
    }
}

impl Drop for ScopeGuard {
    fn drop(&mut self) {
        CURRENT.with(|current| *current.borrow_mut() = self.previous.take());
    }
}

/// Wake handle of the session whose call runs on this thread.
pub(in crate::js_runtime) fn current_wake() -> Option<Arc<Notify>> {
    CURRENT.with(|current| current.borrow().as_ref().map(|scope| scope.wake.clone()))
}

/// The dedicated session VM that owns a stream or fetch `plugin_id` starts on this thread, so
/// closing that session ends its requests; another plugin's nested request keeps its own VM.
pub(in crate::js_runtime) fn current_session_owner(plugin_id: &str) -> Option<String> {
    CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .and_then(|scope| scope.owner.as_ref())
            .filter(|owner| owner.plugin_id == plugin_id)
            .map(|owner| owner.vm.clone())
    })
}

/// The session call running on this thread, carried to the worker that serves its host I/O.
pub(in crate::js_runtime) struct Captured(Scope);

pub(in crate::js_runtime) fn capture() -> Option<Captured> {
    CURRENT.with(|current| current.borrow().clone().map(Captured))
}

impl Captured {
    pub(in crate::js_runtime) fn enter(self) -> ScopeGuard {
        enter(self.0.owner, self.0.wake)
    }
}

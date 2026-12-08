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

#[derive(Clone)]
struct Scope {
    stream_owner: Option<String>,
    wake: Arc<Notify>,
}

thread_local! {
    static CURRENT: RefCell<Option<Scope>> = const { RefCell::new(None) };
}

/// Marks the session call running on this thread; host jobs it starts capture it.
pub(in crate::js_runtime) struct ScopeGuard {
    previous: Option<Scope>,
}

pub(in crate::js_runtime) fn enter(stream_owner: Option<String>, wake: Arc<Notify>) -> ScopeGuard {
    let scope = Scope { stream_owner, wake };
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

/// The dedicated session VM a stream or fetch started on this thread belongs to,
/// so closing that session ends its requests and no other session's.
pub(in crate::js_runtime) fn current_session_owner() -> Option<String> {
    CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .and_then(|scope| scope.stream_owner.clone())
    })
}

/// The session call running on this thread, carried to the worker that serves its host I/O.
pub(in crate::js_runtime) struct Captured(Scope);

pub(in crate::js_runtime) fn capture() -> Option<Captured> {
    CURRENT.with(|current| current.borrow().clone().map(Captured))
}

impl Captured {
    pub(in crate::js_runtime) fn enter(self) -> ScopeGuard {
        enter(self.0.stream_owner, self.0.wake)
    }
}

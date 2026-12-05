use std::cell::RefCell;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Condvar, Mutex};

#[derive(Default)]
struct ProcessState {
    cancelled: bool,
    exited: bool,
    target: Option<super::child::Target>,
}

#[derive(Default)]
pub(super) struct Process {
    state: Mutex<ProcessState>,
    changed: Condvar,
}

impl Process {
    #[cfg(test)]
    pub(super) fn cancel(&self) {
        if let Some(target) = self.mark_cancelled() {
            target.terminate();
        }
    }

    pub(super) fn mark_cancelled(&self) -> Option<super::child::Target> {
        let mut state = self.state.lock();
        state.cancelled = true;
        state.target.clone()
    }

    pub(super) fn is_cancelled(&self) -> bool {
        self.state.lock().cancelled
    }

    fn wait_exited(&self, timeout: Duration) -> bool {
        let mut state = self.state.lock();
        if !state.exited {
            self.changed
                .wait_while_for(&mut state, |s| !s.exited, timeout);
        }
        state.exited
    }

    pub(super) fn close_tree(&self, grace: Duration, force: Duration) -> bool {
        let target = self.mark_cancelled();
        let Some(target) = target else {
            return false;
        };
        let exited = self.state.lock().exited;
        match super::child::plan_termination(cfg!(unix), exited, target.is_tree_active()) {
            super::child::TerminationStep::ReapOnly => {}
            super::child::TerminationStep::GracefulThenForce => {
                if target.signal_graceful() && self.wait_exited(grace) {
                    target.terminate_forced_and_wait(force);
                    return true;
                }
                target.terminate_forced_and_wait(force);
                let _ = self.wait_exited(force);
            }
            super::child::TerminationStep::ForceOnly => {
                target.terminate_forced_and_wait(force);
                let _ = self.wait_exited(force);
            }
        }
        true
    }

    fn register(&self, target: super::child::Target) {
        let cancelled = {
            let mut state = self.state.lock();
            state.target = Some(target.clone());
            state.cancelled
        };
        if cancelled {
            target.terminate();
        }
    }

    fn mark_exited(&self) {
        let mut state = self.state.lock();
        state.target = None;
        state.exited = true;
        self.changed.notify_all();
    }
}

thread_local! {
    static CURRENT: RefCell<Option<Arc<Process>>> = const { RefCell::new(None) };
}

pub(super) fn current() -> Option<Arc<Process>> {
    CURRENT.with(|current| current.borrow().clone())
}

pub(super) fn is_cancelled() -> bool {
    CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .is_some_and(|process| process.is_cancelled())
    })
}

pub(super) struct Scope {
    previous: Option<Arc<Process>>,
    active: Arc<Process>,
}

impl Scope {
    pub(super) fn new(process: Arc<Process>) -> Self {
        let previous = CURRENT.with(|current| current.replace(Some(process.clone())));
        Self {
            previous,
            active: process,
        }
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        self.active.mark_exited();
        CURRENT.with(|current| current.replace(self.previous.take()));
    }
}

pub(super) struct ChildRegistration(Option<Arc<Process>>);

pub(super) fn spawned(target: super::child::Target) -> ChildRegistration {
    let process = CURRENT.with(|current| current.borrow().clone());
    if let Some(process) = &process {
        process.register(target);
    }
    ChildRegistration(process)
}

impl Drop for ChildRegistration {
    fn drop(&mut self) {
        if let Some(process) = &self.0 {
            process.mark_exited();
        }
    }
}

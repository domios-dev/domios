//! Who owns the one recording and what each racing event may do to it. No windows, no files.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};

/// A running backend. Neither call blocks.
pub(crate) trait Recorder: Send {
    /// Asks it to finish its file; safe to repeat.
    fn stop(&mut self);
    /// Ends it now; the file is lost.
    fn kill(&mut self);
}

/// Opens once; anyone may wait for it, with a bound.
#[derive(Default)]
pub(crate) struct Latch {
    open: Mutex<bool>,
    changed: Condvar,
}

impl Latch {
    pub(crate) fn open(&self) {
        *self.open.lock() = true;
        self.changed.notify_all();
    }

    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) fn is_open(&self) -> bool {
        *self.open.lock()
    }

    /// Whether it opened within `bound`.
    pub(crate) fn wait(&self, bound: Duration) -> bool {
        let deadline = Instant::now() + bound;
        let mut open = self.open.lock();
        while !*open {
            if self.changed.wait_until(&mut open, deadline).timed_out() {
                break;
            }
        }
        *open
    }
}

pub(super) struct Session {
    id: u64,
    pub tab_id: Option<String>,
    /// The `.partial` file the backend writes.
    pub path: PathBuf,
    pub restore_main: bool,
    stopping: bool,
    pub discard: bool,
    /// The app is going away: nothing is delivered and no window is touched.
    pub abandoned: bool,
    recorder: Option<Box<dyn Recorder>>,
    exited: Arc<Latch>,
}

pub(super) struct Slot(Option<Session>);

impl Slot {
    pub(super) const fn new() -> Self {
        Self(None)
    }

    pub(super) fn is_busy(&self) -> bool {
        self.0.is_some()
    }

    fn current(&mut self, id: u64) -> Option<&mut Session> {
        self.0.as_mut().filter(|session| session.id == id)
    }

    /// Claims the slot. The latch is opened by the caller once the recording is fully settled.
    pub(super) fn begin(
        &mut self,
        id: u64,
        tab_id: Option<String>,
        path: PathBuf,
        restore_main: bool,
    ) -> Option<Arc<Latch>> {
        if self.is_busy() {
            return None;
        }
        let exited = Arc::new(Latch::default());
        self.0 = Some(Session {
            id,
            tab_id,
            path,
            restore_main,
            stopping: false,
            discard: false,
            abandoned: false,
            recorder: None,
            exited: exited.clone(),
        });
        Some(exited)
    }

    /// Hands over a started recorder; one that was stopped meanwhile, or lost its session, is stopped
    /// here. Returns whether it is now recording.
    pub(super) fn attach(&mut self, id: u64, mut recorder: Box<dyn Recorder>) -> bool {
        let Some(session) = self.current(id) else {
            recorder.stop();
            return false;
        };
        if session.stopping {
            recorder.stop();
        }
        session.recorder = Some(recorder);
        !session.stopping
    }

    /// Returns the chat to tell, only for the request that actually began stopping.
    pub(super) fn stop(&mut self, discard: bool) -> Option<Option<String>> {
        let session = self.0.as_mut()?;
        session.discard |= discard;
        if session.stopping {
            return None;
        }
        session.stopping = true;
        if let Some(recorder) = session.recorder.as_mut() {
            recorder.stop();
        }
        Some(session.tab_id.clone())
    }

    /// Teardown: stop, deliver nothing, and give the caller something to wait on.
    pub(super) fn abandon(&mut self) -> Option<Arc<Latch>> {
        let session = self.0.as_mut()?;
        session.abandoned = true;
        let exited = session.exited.clone();
        self.stop(true);
        Some(exited)
    }

    pub(super) fn kill(&mut self) {
        if let Some(recorder) = self.0.as_mut().and_then(|s| s.recorder.as_mut()) {
            recorder.kill();
        }
    }

    pub(super) fn finish(&mut self, id: u64) -> Option<Session> {
        self.current(id)?;
        self.0.take()
    }

    pub(super) fn wants_control(&mut self, id: u64) -> bool {
        self.current(id).is_some_and(|session| !session.stopping)
    }
}

#[cfg(test)]
mod tests;

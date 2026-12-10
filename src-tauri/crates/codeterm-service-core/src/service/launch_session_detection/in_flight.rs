use std::sync::Arc;

/// Live unbound-launch detections of one service; each keeps writing after its binding is visible.
#[derive(Default)]
pub(crate) struct LaunchDetections(Arc<Counter>);

#[derive(Default)]
struct Counter {
    live: parking_lot::Mutex<usize>,
    idle: parking_lot::Condvar,
}

pub(super) struct DetectionGuard(Arc<Counter>);

impl LaunchDetections {
    pub(super) fn enter(&self) -> DetectionGuard {
        *self.0.live.lock() += 1;
        DetectionGuard(self.0.clone())
    }

    /// True once no detection task is alive; false when `deadline` passes first.
    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn wait_idle(&self, deadline: std::time::Duration) -> bool {
        let mut live = self.0.live.lock();
        !self
            .0
            .idle
            .wait_while_for(&mut live, |live| *live > 0, deadline)
            .timed_out()
    }
}

impl Drop for DetectionGuard {
    fn drop(&mut self) {
        let mut live = self.0.live.lock();
        *live -= 1;
        if *live == 0 {
            self.0.idle.notify_all();
        }
    }
}

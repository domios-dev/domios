use std::sync::mpsc;
use std::time::Duration;

use super::runtime::{shutdown_all, ShutdownReport};
use crate::service::ServiceState;

/// Long enough for Chromium to flush cookies into a named profile.
const EXIT_GRACEFUL: Duration = Duration::from_secs(2);
const EXIT_LIMIT: Duration = Duration::from_secs(4);
const EXIT_WAIT_SLACK: Duration = Duration::from_millis(500);

/// Surface runtimes closing in the background while the rest of the exit sequence runs.
pub struct SurfaceShutdown(mpsc::Receiver<ShutdownReport>);

/// Starts closing every live surface runtime; safe on any thread, including a runtime worker.
pub fn begin_surface_shutdown(svc: &ServiceState) -> SurfaceShutdown {
    svc.browser_runtime_cancel();
    let runtimes = svc
        .ext::<std::sync::Arc<crate::service::surface::SurfaceRuntimeRegistry>>()
        .take_all();
    let (done, wait) = mpsc::channel();
    crate::async_runtime::spawn(async move {
        let _ = done.send(shutdown_all(runtimes, EXIT_GRACEFUL, EXIT_LIMIT).await);
    });
    SurfaceShutdown(wait)
}

impl SurfaceShutdown {
    /// Bounded: shutdown never waits on a browser past `EXIT_LIMIT`.
    pub fn wait(self) {
        self.wait_bounded(EXIT_LIMIT + EXIT_WAIT_SLACK);
    }

    pub fn wait_bounded(self, timeout: Duration) {
        let cap = timeout.min(EXIT_LIMIT + EXIT_WAIT_SLACK);
        match self.0.recv_timeout(cap) {
            Ok(report) => log::info!(
                "[shutdown] browser surfaces closed: {} graceful, {} killed",
                report.graceful,
                report.killed
            ),
            Err(_) => {
                log::warn!("[shutdown] browser surfaces closed: teardown did not report in time")
            }
        }
    }
}

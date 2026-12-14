//! Notices a frozen workspace lock without ever making `/api/health` wait for it.

use codeterm_service_core::service::ServiceContext;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A read that waited this long is a frozen server, not ordinary contention.
pub(super) const STALLED_AFTER: Duration = Duration::from_secs(5);

/// One observer thread at a time waits for the lock, so a long wait is proven continuous.
#[derive(Default)]
pub(super) struct MuxWatch {
    waiting_since: Mutex<Option<Instant>>,
    #[cfg(test)]
    observer: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl MuxWatch {
    pub(super) fn of(svc: &ServiceContext) -> Arc<Self> {
        if let Some(watch) = svc.host_extension::<Self>() {
            return watch;
        }
        let fresh = Arc::new(Self::default());
        match svc.register_host_extension(fresh.clone()) {
            Ok(()) => fresh,
            Err(fresh) => svc.host_extension::<Self>().unwrap_or(fresh),
        }
    }

    /// How long the lock has been unreadable, once that exceeds [`STALLED_AFTER`].
    pub(super) fn stalled(
        self: &Arc<Self>,
        svc: &ServiceContext,
        now: Instant,
    ) -> Option<Duration> {
        let mut waiting_since = self.waiting_since.lock();
        if let Some(since) = *waiting_since {
            return Some(now.saturating_duration_since(since))
                .filter(|waited| *waited >= STALLED_AFTER);
        }
        if svc.mux.try_read().is_some() {
            return None;
        }
        let (watch, mux) = (self.clone(), svc.mux.clone());
        let observer = std::thread::Builder::new()
            .name("mux-liveness".into())
            .spawn(move || {
                drop(mux.read());
                *watch.waiting_since.lock() = None;
            });
        match observer {
            Ok(_observer) => {
                *waiting_since = Some(now);
                #[cfg(test)]
                self.observer.lock().replace(_observer);
            }
            Err(error) => log::warn!("[liveness] cannot watch the workspace lock: {error}"),
        }
        None
    }

    #[cfg(test)]
    pub(super) fn is_waiting(&self) -> bool {
        self.waiting_since.lock().is_some()
    }

    #[cfg(test)]
    pub(super) fn join_observer(&self) {
        let observer = self.observer.lock().take();
        observer
            .expect("an observer must be running")
            .join()
            .unwrap();
    }
}

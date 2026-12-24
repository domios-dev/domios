use crate::service::ServiceContext;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
pub struct CuratorTabs(pub parking_lot::RwLock<std::collections::BTreeMap<String, String>>);

pub struct CuratorEventShutdown {
    stop: tokio::sync::watch::Sender<bool>,
    done: Arc<(parking_lot::Mutex<bool>, parking_lot::Condvar)>,
}

pub struct CuratorEventGuard {
    done: Arc<(parking_lot::Mutex<bool>, parking_lot::Condvar)>,
}

impl Drop for CuratorEventGuard {
    fn drop(&mut self) {
        let (lock, condvar) = &*self.done;
        *lock.lock() = true;
        condvar.notify_all();
    }
}

impl CuratorEventShutdown {
    pub fn channel() -> (Self, tokio::sync::watch::Receiver<bool>, CuratorEventGuard) {
        let (stop, rx) = tokio::sync::watch::channel(false);
        let done = Arc::new((parking_lot::Mutex::new(false), parking_lot::Condvar::new()));
        (
            Self {
                stop,
                done: Arc::clone(&done),
            },
            rx,
            CuratorEventGuard { done },
        )
    }

    /// Signals the Curator event loop to stop and waits until it drops its
    /// `ServiceContext` clone and finishes any in-flight blocking step.
    pub fn stop(&self, timeout: Duration) -> bool {
        let _ = self.stop.send(true);
        let (lock, condvar) = &*self.done;
        let mut finished = lock.lock();
        !condvar
            .wait_while_for(&mut finished, |done| !*done, timeout)
            .timed_out()
    }
}
pub fn curator_bootstrap_ids(
    store: &crate::service::plan::PlanStore,
) -> Result<BTreeSet<String>, crate::service::plan::PlanError> {
    Ok(store.curator_bootstrap_plan_ids()?.into_iter().collect())
}
impl ServiceContext {
    pub fn curator_now(&self) -> Result<u64, String> {
        self.extensions
            .try_get::<crate::CronState>()
            .map(|clock| clock.lock().now_ms())
            .ok_or_else(|| "Curator clock is unavailable".into())
    }
}

impl ServiceContext {
    pub fn is_curator_tab(&self, tab: &str) -> bool {
        self.role_policy_for_tab(tab).is_some_and(|policy| {
            policy.profile() == crate::service::role_policy::RoleProfile::Curator
        })
    }
}

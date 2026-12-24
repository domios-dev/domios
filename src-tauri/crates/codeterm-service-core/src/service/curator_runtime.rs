use crate::plan::{ControlLoopMode, CuratorFailure, CuratorSuspension, PlanMode, PlanStatus};
use crate::service::ServiceContext;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
pub struct CuratorTabs(pub parking_lot::RwLock<std::collections::BTreeMap<String, String>>);

#[derive(Default)]
pub struct CuratorPendingPrepares(pub parking_lot::Mutex<BTreeSet<String>>);

#[derive(Debug, Clone)]
pub struct CuratorStatusInput<'a> {
    pub plan_id: Option<&'a str>,
    pub plan_mode: &'a PlanMode,
    pub plan_status: &'a PlanStatus,
    pub team_id: &'a Option<String>,
    pub owner_tab_id: Option<&'a str>,
    pub complete: bool,
    pub loop_mode: ControlLoopMode,
    pub running: bool,
    pub next_at: Option<u64>,
    pub fallback_reason: Option<CuratorFailure>,
    pub schedule_error: Option<&'a str>,
    pub last_round_cause: Option<&'a str>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CuratorStatusProjection {
    pub suspended_reason: Option<CuratorSuspension>,
    pub fallback_reason: Option<CuratorFailure>,
    pub status_reason: Option<String>,
    pub next_at: Option<u64>,
}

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

    pub fn is_curator_tab(&self, tab: &str) -> bool {
        self.role_policy_for_tab(tab).is_some_and(|policy| {
            policy.profile() == crate::service::role_policy::RoleProfile::Curator
        })
    }

    /// Wakes Curator reconciliation for one plan.
    pub fn request_curator_reconcile_plan(&self, plan_id: &str) {
        self.events.publish_internal(
            "curator-reconcile",
            serde_json::json!({ "plan_id": plan_id }),
        );
    }

    /// Requests at most one Curator reconcile for an unreconciled plan read;
    /// repeated reads do not re-publish until reconciliation runs.
    pub fn request_curator_reconcile_once(&self, plan_id: &str) {
        if self
            .ext_or_init(CuratorPendingPrepares::default)
            .0
            .lock()
            .insert(plan_id.to_string())
        {
            self.request_curator_reconcile_plan(plan_id);
        }
    }

    /// Clears the one-shot read-prepare marker when reconciliation runs.
    pub fn clear_curator_reconcile_prepare(&self, plan_id: &str) {
        if let Some(pending) = self.try_ext::<CuratorPendingPrepares>() {
            pending.0.lock().remove(plan_id);
        }
    }

    /// Wakes Curator reconciliation for every tracked plan (e.g. `plan_reminders` toggled or
    /// host-wide role reload).
    pub fn request_curator_reconcile_all(&self) {
        self.events
            .publish_internal("curator-reconcile", serde_json::json!({ "all": true }));
    }

    /// Wakes Curator reconciliation for the plan bound to `team_id`, if any.
    pub fn request_curator_reconcile_for_team(&self, team_id: &str) {
        if let Some(plan_id) = self.plan_store.plan_id_for_team(team_id) {
            self.request_curator_reconcile_plan(&plan_id);
        }
    }

    /// Wakes Curator reconciliation only when `tab_id` owns an active plan or holds a Curator seat.
    /// Unrelated tab transitions publish nothing.
    pub fn request_curator_reconcile_for_tab(&self, tab_id: &str) {
        let mut plan_ids: BTreeSet<String> = self
            .plan_store
            .active_plan_ids_for_owner_tab(tab_id)
            .into_iter()
            .collect();
        let curator_team = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .filter(|tab| tab.role_profile.as_deref() == Some("curator"))
                .and_then(|tab| tab.team_id.clone())
        };
        if let Some(team_id) = curator_team {
            if let Some(plan_id) = self.plan_store.plan_id_for_team(&team_id) {
                plan_ids.insert(plan_id);
            }
        }
        if let Some(index) = self.try_ext::<CuratorTabs>() {
            if let Some(plan_id) = index.0.read().get(tab_id).cloned() {
                plan_ids.insert(plan_id);
            }
        }
        for plan_id in plan_ids {
            self.request_curator_reconcile_plan(&plan_id);
        }
    }

    pub fn closed_tab_curator_meta(
        tab: Option<&crate::multiplexer::types::Tab>,
    ) -> (Option<String>, bool) {
        tab.map_or((None, false), |tab| {
            (
                tab.team_id.clone(),
                tab.role_profile.as_deref() == Some("curator"),
            )
        })
    }

    /// Wakes Curator reconciliation after closing a tab, using metadata captured before removal.
    pub fn request_curator_reconcile_for_closed_tab(
        &self,
        tab_id: &str,
        meta: (Option<String>, bool),
    ) {
        let (team_id, was_curator) = meta;
        let mut plan_ids: BTreeSet<String> = self
            .plan_store
            .active_plan_ids_for_owner_tab(tab_id)
            .into_iter()
            .collect();
        if was_curator {
            if let Some(team_id) = team_id.as_deref() {
                if let Some(plan_id) = self.plan_store.plan_id_for_team(team_id) {
                    plan_ids.insert(plan_id);
                }
            }
        }
        if let Some(index) = self.try_ext::<CuratorTabs>() {
            if let Some(plan_id) = index.0.read().get(tab_id).cloned() {
                plan_ids.insert(plan_id);
            }
        }
        for plan_id in plan_ids {
            self.request_curator_reconcile_plan(&plan_id);
        }
    }
}

use super::*;
use crate::agent::run_watcher::RunWatcherRegistry;
use crate::cron::store::{commit, CronCommitError, Prepared};

struct TerminalRelease<'a> {
    registry: &'a RunWatcherRegistry,
    key: (String, String),
}

impl Drop for TerminalRelease<'_> {
    fn drop(&mut self) {
        self.registry
            .cron_recovery
            .lock()
            .releasing
            .remove(&self.key);
    }
}

/// True when the original tab, PTY, or structured runtime of this journaled
/// owner is still live in memory (as opposed to absent or a snapshot-restored
/// tab whose process did not survive a daemon restart).
pub(super) fn owner_process_alive(svc: &ServiceContext, owner: &Owner) -> bool {
    let tab_live = svc.mux.read().get_tab(&owner.tab).is_some_and(|tab| {
        let same_generation = owner
            .nonce
            .as_deref()
            .is_none_or(|nonce| tab.session_binding_nonce.as_deref() == Some(nonce));
        same_generation && (!tab.restored_from_snapshot || tab.pty_id.is_some())
    });
    if tab_live {
        return true;
    }
    let runtime_live =
        crate::service::agent_runtime::engine::for_tab(&owner.tab).is_some_and(|session| {
            owner
                .nonce
                .as_deref()
                .is_none_or(|nonce| session.context.lock().binding_nonce.as_str() == nonce)
        });
    if runtime_live {
        return true;
    }
    owner
        .pty
        .as_ref()
        .is_some_and(|pty| svc.pty.lock().get_session(pty).is_some())
}

impl Record {
    pub(super) fn unspawned_on_recovery(&self) -> bool {
        self.owner.is_none()
            && self.intent.is_none()
            && self.proof.is_none()
            && self.plan.is_none()
            && self.delivery.is_none()
            && (matches!(self.phase, Phase::Planned | Phase::Unspawned)
                || (self.phase == Phase::Unknown && self.unknown_at == Some(Phase::Planned)))
    }
}

impl RunWatcherRegistry {
    pub(crate) fn defer_unspawned_cron(&self, job: &str, run: &str) -> Result<(), String> {
        let identity = key(job, run)?;
        let mut record = {
            let mut recovery = self.cron_recovery.lock();
            let Some(record) = recovery.records.get(&identity).cloned() else {
                return Ok(());
            };
            if record.phase != Phase::Planned || !record.unspawned_on_recovery() {
                return Err("Cron reservation already entered allocation".into());
            }
            recovery.abandoned.insert(identity);
            record
        };
        record.phase = Phase::Unspawned;
        self.replace_cron_record(record)
    }

    pub(crate) fn settle_unspawned_cron_slots(
        &self,
        cron: &crate::CronState,
    ) -> Result<(), CronCommitError> {
        let pending: Vec<_> = {
            let recovery = self.cron_recovery.lock();
            recovery
                .records
                .iter()
                .filter(|(key, record)| {
                    record.phase == Phase::Unspawned
                        || (recovery.abandoned.contains(*key) && record.unspawned_on_recovery())
                })
                .map(|(_, record)| record.clone())
                .collect()
        };
        for record in pending {
            if let Err(error) = self.settle_unspawned_cron(cron, &record) {
                if matches!(
                    error,
                    CronCommitError::Fenced(_) | CronCommitError::Unconfirmed(_)
                ) || cron.lock().scheduler_unavailable()
                {
                    return Err(error);
                }
                log::error!(
                    "[cron] unspawned occurrence retained {}/{}: {error}",
                    record.job,
                    record.run
                );
            }
        }
        Ok(())
    }

    pub(super) fn settle_unspawned_cron(
        &self,
        cron: &crate::CronState,
        record: &Record,
    ) -> Result<(), CronCommitError> {
        if record.unstarted.is_some()
            && matches!(record.phase, Phase::Planned | Phase::Unspawned)
            && record.unspawned_on_recovery()
        {
            return self.restore_unallocated_cron(cron, record);
        }
        let (job, run) = (&record.job, &record.run);
        let receipt = commit(cron, |store| {
            let receipt = store.run_receipt(job, run).cloned();
            let mirror = store
                .get(job)
                .and_then(|job| job.last_run.as_ref())
                .filter(|mirror| mirror.run_id == *run);
            if store.scheduler_unavailable()
                || receipt
                    .as_ref()
                    .is_some_and(|receipt| receipt.tab_id.is_some())
                || mirror.is_some_and(|mirror| {
                    mirror.tab_id.is_some()
                        || !receipt
                            .as_ref()
                            .is_some_and(|receipt| receipt.status == mirror.status)
                })
            {
                return Err("The unspawned cron receipt could not be established".into());
            }
            Ok(Prepared::unchanged(
                receipt.filter(|_| store.run_is_active(job, run)),
            ))
        })?
        .value;
        if let Some(receipt) = receipt {
            let mut terminal = TerminalRunCommit::new(TerminalRun {
                job_id: job.clone(),
                run_id: run.clone(),
                status: CronRunStatus::Failed,
                summary: "Scheduled occurrence committed without a launch".into(),
                tab_id: receipt.tab_id,
                session_id: None,
                cwd: None,
            });
            crate::async_runtime::block_on(terminal.settle(cron))?;
        }
        self.archive_cron_record(cron, job, run, true)
            .map_err(CronCommitError::Refused)
    }

    /// True when `tab` is owned by `cron_cleanup` for a Curator run whose
    /// terminal state is already settled (`Cancelled` or proven terminal
    /// collision) and no active finalizer, release, or allocation owns it, so
    /// orphan reconciliation can retry `close_orphan` -> `recover_curator_close`.
    pub fn can_recover_curator_close_for_tab(
        &self,
        svc: &ServiceContext,
        tab: &crate::multiplexer::types::Tab,
    ) -> bool {
        let Some(owner) = self.cron_cleanup_owner_for_tab(tab) else {
            return false;
        };
        let Some(cron) = svc.try_ext::<crate::CronState>() else {
            return false;
        };
        let Some(record) = self
            .cron_record(owner.job_id(), owner.run_id())
            .filter(|record| {
                record.owner.as_ref().is_some_and(|captured| {
                    captured.tab == owner.tab_id()
                        && captured.nonce.as_deref() == owner.nonce()
                        && captured.pty.as_deref() == owner.pty_id()
                        && captured
                            .nonce
                            .as_ref()
                            .is_some_and(|nonce| !nonce.is_empty())
                })
            })
        else {
            return false;
        };
        let (job, run) = (&record.job, &record.run);
        if self.cron_allocation_pending(job, run) {
            return false;
        }
        let key = (job.clone(), run.clone());
        let finalizing = self
            .cron_finalizers
            .lock()
            .get(&key)
            .is_some_and(|finalizer| finalizer.running.load(Ordering::Acquire));
        if finalizing || self.cron_recovery.lock().releasing.contains(&key) {
            return false;
        }
        let store = cron.lock();
        if store.scheduler_unavailable()
            || !store.get(job).is_some_and(|job| job.is_plan_control_loop())
            || store.run_is_active(job, run)
        {
            return false;
        }
        if store.run_is_cancelled(job, run) {
            return true;
        }
        let terminal_collision = (record.phase == Phase::FinishPending
            || (record.phase == Phase::Unknown && record.unknown_at == Some(Phase::FinishPending)))
            && record.intent.is_some()
            && record.proof.is_none()
            && record.plan.is_none()
            && record.delivery.is_none();
        terminal_collision
            && store.run_receipt(job, run).is_some_and(|receipt| {
                receipt.finished_at.is_some() && receipt.tab_id.as_deref() == Some(owner.tab_id())
            })
            && proof(&store, job, run).is_some()
    }

    pub(crate) fn recover_curator_close(
        &self,
        svc: &ServiceContext,
        owner: &CronRunAuthority,
    ) -> Result<bool, String> {
        let Some(cron) = svc.try_ext::<crate::CronState>() else {
            return Ok(false);
        };
        let Some(record) = self
            .cron_record(owner.job_id(), owner.run_id())
            .filter(|record| {
                record.owner.as_ref().is_some_and(|captured| {
                    captured.tab == owner.tab_id()
                        && captured.nonce.as_deref() == owner.nonce()
                        && captured.pty.as_deref() == owner.pty_id()
                })
            })
        else {
            return Ok(false);
        };
        if self.release_curator_terminal_collision(svc, cron, &record)? {
            return Ok(true);
        }
        self.release_cancelled_curator_close(svc, cron, &record)
    }

    fn release_cancelled_curator_close(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        record: &Record,
    ) -> Result<bool, String> {
        let Some(owner) = record
            .owner
            .as_ref()
            .filter(|owner| owner.nonce.as_ref().is_some_and(|nonce| !nonce.is_empty()))
        else {
            return Ok(false);
        };
        let (job, run) = (&record.job, &record.run);
        let cancelled_curator = {
            let store = cron.lock();
            !store.scheduler_unavailable()
                && store.get(job).is_some_and(|job| job.is_plan_control_loop())
                && !store.run_is_active(job, run)
                && store.run_is_cancelled(job, run)
        };
        if !cancelled_curator || self.cron_allocation_pending(job, run) {
            return Ok(false);
        }
        let Ok(_admission) = self.begin_cron_cancellation(job) else {
            return Ok(false);
        };
        let _release = {
            let key = (job.clone(), run.clone());
            let mut recovery = self.cron_recovery.lock();
            let current = recovery.records.get(&key);
            let finalizing = self
                .cron_finalizers
                .lock()
                .get(&key)
                .is_some_and(|finalizer| finalizer.running.load(Ordering::Acquire));
            if finalizing
                || !current.is_some_and(|current| current.revision == record.revision)
                || !recovery.releasing.insert(key.clone())
            {
                return Ok(false);
            }
            TerminalRelease {
                registry: self,
                key,
            }
        };
        let tab_present = svc.mux.read().get_tab(&owner.tab).is_some();
        let runtime = crate::service::agent_runtime::engine::for_tab(&owner.tab);
        if runtime.is_some_and(|session| {
            !tab_present
                || Some(session.context.lock().binding_nonce.as_str()) != owner.nonce.as_deref()
        }) || (!tab_present
            && owner
                .pty
                .as_ref()
                .is_some_and(|pty| svc.pty.lock().get_session(pty).is_some()))
        {
            return Ok(false);
        }
        let Some(captured) = self.restore_journal_owner(svc, cron, record, false)? else {
            return Ok(false);
        };
        cleanup(svc, cron, &captured, TabCloseReason::AgentRunEnded)?;
        self.forget_adjudicated_finalizer(&captured);
        self.archive_cron_record(cron, job, run, true)?;
        Ok(true)
    }

    pub(super) fn release_curator_terminal_collision(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        record: &Record,
    ) -> Result<bool, String> {
        let Some(owner) = record.owner.as_ref().filter(|owner| {
            (record.phase == Phase::FinishPending
                || (record.phase == Phase::Unknown
                    && record.unknown_at == Some(Phase::FinishPending)))
                && record.intent.is_some()
                && record.proof.is_none()
                && record.plan.is_none()
                && record.delivery.is_none()
                && owner.nonce.as_ref().is_some_and(|nonce| !nonce.is_empty())
        }) else {
            return Ok(false);
        };
        let (job, run) = (&record.job, &record.run);
        let Ok(_admission) = self.begin_cron_cancellation(job) else {
            return Ok(false);
        };
        let _release = {
            let key = (job.clone(), run.clone());
            let mut recovery = self.cron_recovery.lock();
            let current = recovery.records.get(&key);
            let finalizing = self
                .cron_finalizers
                .lock()
                .get(&key)
                .is_some_and(|finalizer| finalizer.running.load(Ordering::Acquire));
            if finalizing
                || !current.is_some_and(|current| current.revision == record.revision)
                || !recovery.releasing.insert(key.clone())
            {
                return Ok(false);
            }
            TerminalRelease {
                registry: self,
                key,
            }
        };
        let receipt = commit(cron, |store| {
            let proven = !store.scheduler_unavailable()
                && store.get(job).is_some_and(|job| job.is_plan_control_loop())
                && store.run_receipt(job, run).is_some_and(|receipt| {
                    receipt.finished_at.is_some()
                        && receipt.tab_id.as_deref() == Some(owner.tab.as_str())
                })
                && proof(store, job, run).is_some();
            Ok(Prepared::unchanged(proven))
        })
        .map_err(|error| error.to_string())?
        .value;
        if !receipt || self.cron_allocation_pending(job, run) {
            return Ok(false);
        }
        let tab_present = svc.mux.read().get_tab(&owner.tab).is_some();
        let runtime = crate::service::agent_runtime::engine::for_tab(&owner.tab);
        if runtime.is_some_and(|session| {
            !tab_present
                || Some(session.context.lock().binding_nonce.as_str()) != owner.nonce.as_deref()
        }) || (!tab_present
            && owner
                .pty
                .as_ref()
                .is_some_and(|pty| svc.pty.lock().get_session(pty).is_some()))
        {
            return Ok(false);
        }
        let Some(captured) = self.restore_journal_owner(svc, cron, record, false)? else {
            return Ok(false);
        };
        cleanup(svc, cron, &captured, TabCloseReason::AgentRunEnded)?;
        self.forget_adjudicated_finalizer(&captured);
        self.archive_cron_record(cron, job, run, true)?;
        Ok(true)
    }

    /// Archives an unknown continuation record for a plan control loop once its
    /// cron run is terminal so adjudication notices never block future rounds.
    pub(super) fn release_curator_unknown_owner(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        record: &Record,
    ) -> Result<bool, String> {
        let plan_id = {
            let store = cron.lock();
            if store.run_is_active(&record.job, &record.run) {
                return Ok(false);
            }
            let Some(job) = store
                .get(&record.job)
                .filter(|job| job.is_plan_control_loop())
            else {
                return Ok(false);
            };
            job.task.clone()
        };
        let (job, run) = (&record.job, &record.run);
        if self.cron_allocation_pending(job, run)
            || record
                .owner
                .as_ref()
                .is_some_and(|owner| owner_process_alive(svc, owner))
        {
            return Ok(false);
        }
        let Ok(_admission) = self.begin_cron_cancellation(job) else {
            return Ok(false);
        };
        let _release = {
            let key = (job.clone(), run.clone());
            let mut recovery = self.cron_recovery.lock();
            let current = recovery.records.get(&key);
            let finalizing = self
                .cron_finalizers
                .lock()
                .get(&key)
                .is_some_and(|finalizer| finalizer.running.load(Ordering::Acquire));
            if finalizing
                || !current.is_some_and(|current| current.revision == record.revision)
                || !recovery.releasing.insert(key.clone())
            {
                return Ok(false);
            }
            TerminalRelease {
                registry: self,
                key,
            }
        };
        self.archive_cron_record(cron, job, run, true)?;
        svc.events
            .publish_internal("curator-reconcile", serde_json::json!({"plan_id": plan_id}));
        Ok(true)
    }
}

#[cfg(any(test, feature = "test-support"))]
impl RunWatcherRegistry {
    pub fn seed_curator_terminal_collision_for_test(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        job: &str,
        run: &str,
        tab: &str,
    ) -> Result<(), String> {
        self.reserve_cron_slot(svc, cron, job, run)?;
        let owner = CronRunAuthority {
            job_id: job.into(),
            run_id: run.into(),
            tab_id: tab.into(),
            binding_nonce: Some("original-generation".into()),
            pty_id: None,
        };
        if owner.matches(&svc.mux.read()) {
            self.retain_cron_cleanup(&owner, None);
        }
        self.journal_cron_owner(&owner)?;
        self.journal_cron_intent(
            &owner,
            &TerminalRun {
                job_id: job.into(),
                run_id: run.into(),
                status: CronRunStatus::Success,
                summary: "Fixture terminal intent".into(),
                session_id: None,
                cwd: None,
                tab_id: Some(tab.into()),
            },
        )?;
        self.checkpoint_cron(
            cron,
            &owner,
            Phase::FinishPending,
            (Some(0), ""),
            None,
            None,
        )?;
        self.mark_cron_unknown(&owner)
    }

    pub fn seed_provisional_cron_owner_for_test(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        job: &str,
        run: &str,
        tab: &str,
        nonce: &str,
        pty: Option<&str>,
    ) -> Result<(), String> {
        self.reserve_cron_slot(svc, cron, job, run)?;
        let owner = CronRunAuthority {
            job_id: job.into(),
            run_id: run.into(),
            tab_id: tab.into(),
            binding_nonce: Some(nonce.into()),
            pty_id: pty.map(str::to_string),
        };
        self.journal_cron_owner(&owner)
    }

    pub fn seed_unknown_live_cron_owner_for_test(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        job: &str,
        run: &str,
        tab: &str,
        nonce: &str,
        pty: Option<&str>,
    ) -> Result<(), String> {
        self.seed_provisional_cron_owner_for_test(svc, cron, job, run, tab, nonce, pty)?;
        let owner = CronRunAuthority {
            job_id: job.into(),
            run_id: run.into(),
            tab_id: tab.into(),
            binding_nonce: Some(nonce.into()),
            pty_id: pty.map(str::to_string),
        };
        self.retain_cron_cleanup(&owner, None);
        self.mark_cron_unknown(&owner)
    }

    pub fn seed_delivery_intent_for_test(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        job: &str,
        run: &str,
        tab: &str,
        nonce: &str,
    ) -> Result<(), String> {
        self.reserve_cron_slot(svc, cron, job, run)?;
        let owner = CronRunAuthority {
            job_id: job.into(),
            run_id: run.into(),
            tab_id: tab.into(),
            binding_nonce: Some(nonce.into()),
            pty_id: None,
        };
        self.journal_cron_owner(&owner)?;
        self.checkpoint_cron(
            cron,
            &owner,
            Phase::DeliveryIntent,
            (Some(0), ""),
            None,
            None,
        )
    }

    pub fn ensure_cron_recovery_for_test(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
    ) -> Result<(), String> {
        self.ensure_cron_recovery(svc, cron)
    }

    pub fn reserve_cron_slot_for_test(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        job: &str,
        run: &str,
    ) -> Result<(), String> {
        self.reserve_cron_slot(svc, cron, job, run)
    }
}

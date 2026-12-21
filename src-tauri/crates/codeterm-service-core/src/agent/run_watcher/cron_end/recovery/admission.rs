use super::*;
use crate::agent::run_watcher::RunWatcherRegistry;
use crate::cron::store::{commit, CronCommitError, Prepared};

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
        if let Some(mut record) = self.cron_record(job, run) {
            if record.phase != Phase::Planned || !record.unspawned_on_recovery() {
                return Err("Cron reservation already entered allocation".into());
            }
            record.phase = Phase::Unspawned;
            self.replace_cron_record(record)?;
        }
        Ok(())
    }

    pub(crate) fn settle_unspawned_cron_slots(
        &self,
        cron: &crate::CronState,
    ) -> Result<(), CronCommitError> {
        let pending: Vec<_> = self
            .cron_recovery
            .lock()
            .records
            .values()
            .filter(|record| record.phase == Phase::Unspawned)
            .cloned()
            .collect();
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

    pub(super) fn release_curator_terminal_collision(
        &self,
        svc: &ServiceContext,
        cron: &crate::CronState,
        record: &Record,
    ) -> Result<bool, String> {
        let Some(owner) = record.owner.as_ref().filter(|owner| {
            record.phase == Phase::Unknown
                && record.unknown_at == Some(Phase::FinishPending)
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
        if !self
            .cron_record(job, run)
            .is_some_and(|current| current.revision == record.revision)
        {
            return Ok(false);
        }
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
        let finalizing = self
            .cron_finalizers
            .lock()
            .get(&(job.clone(), run.clone()))
            .is_some_and(|finalizer| finalizer.running.load(Ordering::Acquire));
        if !receipt
            || finalizing
            || self.cron_allocation_pending(job, run)
            || svc.mux.read().get_tab(&owner.tab).is_some()
            || crate::service::agent_runtime::engine::for_tab(&owner.tab).is_some()
            || owner
                .pty
                .as_ref()
                .is_some_and(|pty| svc.pty.lock().get_session(pty).is_some())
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
}

#[cfg(feature = "test-support")]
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
}

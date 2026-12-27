use super::*;
use crate::agent::run_watcher::RunWatcherRegistry;
use crate::cron::store::{commit, CronCommitError, CronJob};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Unstarted {
    scheduled_at: u64,
    due_at: u64,
    expected_job: String,
}

fn job_digest(job: &CronJob) -> Result<String, String> {
    serde_json::to_vec(job)
        .map(|bytes| digest(&bytes))
        .map_err(|error| error.to_string())
}

impl RunWatcherRegistry {
    pub(crate) fn journal_unallocated_cron(
        &self,
        job: &CronJob,
        run: &str,
        occurrence: codeterm_cron::occurrence::Occurrence,
    ) -> Result<(), String> {
        let mut record = self
            .cron_record(&job.id, run)
            .ok_or("Cron launch has no durable reservation")?;
        if record.phase != Phase::Planned || !record.unspawned_on_recovery() {
            return Err("Cron launch already entered allocation".into());
        }
        record.unstarted = Some(Unstarted {
            scheduled_at: occurrence.scheduled_at,
            due_at: occurrence.due_at,
            expected_job: job_digest(job)?,
        });
        self.replace_cron_record(record)
    }

    pub(crate) fn defer_unallocated_cron_for_shutdown(
        &self,
        cron: &crate::CronState,
        job: &str,
        run: &str,
    ) -> Result<bool, String> {
        let Some(mut record) = self.cron_record(job, run).filter(|record| {
            record.phase == Phase::Planned
                && record.unspawned_on_recovery()
                && record.unstarted.is_some()
        }) else {
            return Ok(false);
        };
        record.phase = Phase::Unspawned;
        self.replace_cron_record(record.clone())?;
        self.restore_unallocated_cron(cron, &record)
            .map_err(|error| error.to_string())?;
        Ok(true)
    }

    pub fn restore_unallocated_crons_before_reconcile(
        &self,
        cron: &crate::CronState,
    ) -> Result<(), String> {
        let root = cron.lock().terminal_recovery_root();
        let records = {
            let mut recovery = self.cron_recovery.lock();
            recovery.load(root)?;
            recovery
                .records
                .values()
                .filter(|record| {
                    record.unstarted.is_some()
                        && matches!(record.phase, Phase::Planned | Phase::Unspawned)
                        && record.unspawned_on_recovery()
                })
                .cloned()
                .collect::<Vec<_>>()
        };
        for record in records {
            self.restore_unallocated_cron(cron, &record)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(super) fn restore_unallocated_cron(
        &self,
        cron: &crate::CronState,
        record: &Record,
    ) -> Result<(), CronCommitError> {
        let admission = record.unstarted.as_ref().ok_or_else(|| {
            CronCommitError::Refused("Cron launch has no scheduled admission proof".into())
        })?;
        let occurrence = codeterm_cron::occurrence::Occurrence {
            scheduled_at: admission.scheduled_at,
            due_at: admission.due_at,
        };
        commit(cron, |store| {
            store.prepare_defer_unallocated_run(&record.job, &record.run, occurrence, |job| {
                job_digest(job).is_ok_and(|hash| hash == admission.expected_job)
            })
        })?;
        self.archive_cron_record(cron, &record.job, &record.run, true)
            .map_err(CronCommitError::Refused)
    }
}

#[cfg(test)]
mod tests;

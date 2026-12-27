use super::*;
use codeterm_cron::occurrence::Occurrence;

const DEFERRED: &str = "Deferred before allocation by server shutdown";

impl CronStore {
    pub fn prepare_defer_unallocated_run(
        &self,
        job_id: &str,
        run_id: &str,
        occurrence: Occurrence,
        unchanged: impl FnOnce(&CronJob) -> bool,
    ) -> Result<Prepared<bool>, String> {
        let Some(original) = self.get(job_id) else {
            return Ok(Prepared::unchanged(false));
        };
        let Some(receipt) = self.run_receipt(job_id, run_id) else {
            return Ok(Prepared::unchanged(false));
        };
        if receipt.summary.as_deref() == Some(DEFERRED)
            && receipt.status == CronRunStatus::Cancelled
        {
            return Ok(Prepared::unchanged(
                original.occurrence() == Some(occurrence),
            ));
        }
        if receipt.tab_id.is_some()
            || receipt.session_id.is_some()
            || receipt.finished_at.is_some()
            || !self.run_is_active(job_id, run_id)
            || !original.last_run.as_ref().is_some_and(|run| run == receipt)
        {
            return Err("Cron unallocated run no longer has its original admission".into());
        }
        let restored = unchanged(original);
        let mut job = original.clone();
        if restored {
            job.enabled = true;
            job.set_occurrence(Some(occurrence));
        }
        let mut run = receipt.clone();
        run.status = CronRunStatus::Cancelled;
        run.cancel_reason = Some(CronCancelReason::RestartReconcile);
        run.fired_at = None;
        run.late_by_ms = None;
        run.finished_at = Some(self.now_ms());
        run.summary = Some(DEFERRED.into());
        job.last_run = Some(run.clone());
        Ok(Prepared::new(
            CronChange::UpdateRuns {
                job_id: job_id.into(),
                history: vec![run],
                job: Some(job),
            },
            restored,
        ))
    }
}

//! A job's check command: its accepted form and the run recorded when it starts no agent.

use super::accounting::apply_failure_accounting;
use super::crud::start_run;
use super::{CronCancelReason, CronJob, CronRunInfo, CronRunStatus, CronStore, Prepared};

const MAX_CHECK_BYTES: usize = 4 * 1024;

/// Why a timed run started no agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckRefusal {
    /// The check ran and found no work.
    Skipped(String),
    /// The check timed out or could not start.
    Error(String),
}

pub(super) fn normalize_check(value: Option<String>) -> Result<Option<String>, String> {
    let Some(check) = value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    if check.len() > MAX_CHECK_BYTES {
        return Err(format!("check: exceeds {MAX_CHECK_BYTES} bytes"));
    }
    if check.contains('\0') {
        return Err("check: contains a NUL character".into());
    }
    Ok(Some(check))
}

impl CronStore {
    /// Records the refusal and moves to the next slot; false when the job is no longer `checked`.
    pub fn prepare_check_refusal(
        &self,
        checked: &CronJob,
        refusal: &CheckRefusal,
        mut run: CronRunInfo,
    ) -> Result<Prepared<bool>, String> {
        let Some((job, occurrence)) = self
            .get(&checked.id)
            .filter(|job| job.enabled && *job == checked && !self.job_has_active_run(job))
            .and_then(|job| Some((job, job.occurrence()?)))
        else {
            return Ok(Prepared::unchanged(false));
        };
        let now = self.now_ms();
        run.started_at = now;
        run.finished_at = Some(now);
        run.scheduled_occurrence_at = Some(occurrence.scheduled_at);
        run.fired_at = None;
        (run.status, run.cancel_reason, run.summary) = match refusal {
            CheckRefusal::Skipped(summary) => (
                CronRunStatus::Cancelled,
                Some(CronCancelReason::CheckSkipped),
                Some(summary.clone()),
            ),
            CheckRefusal::Error(summary) => (CronRunStatus::Failed, None, Some(summary.clone())),
        };
        let mut job = job.clone();
        let job_id = job.id.clone();
        apply_failure_accounting(&mut job, &job_id, &run.status, run.cancel_reason, now)?;
        job.advance_occurrence(now)?;
        Ok(Prepared::new(start_run(job, run), true))
    }
}

#[cfg(test)]
mod tests;

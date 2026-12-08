use codeterm_cron::occurrence::Occurrence;
use codeterm_cron::schedule::next_occurrence_at;

use super::{CronCancelReason, CronJob, CronRunStatus, MAX_CONSECUTIVE_FAILURES};

pub(super) fn oneshot_occurrence(at: u64) -> Occurrence {
    Occurrence {
        scheduled_at: at,
        due_at: at,
    }
}

pub(super) fn next_recurring_occurrence(
    job: &CronJob,
    now: u64,
) -> Result<Option<Occurrence>, String> {
    next_occurrence_at(&job.schedule, job.jitter_max_ms, job.tz.as_deref(), now)
}

fn is_stale(at: Option<u64>, now_ms: u64, inclusive: bool) -> bool {
    at.is_none_or(|ts| if inclusive { ts <= now_ms } else { ts < now_ms })
}

fn rearm_curator(job: &mut CronJob, now_ms: u64) {
    // Provisional: the plan reconcile re-arms this job from its Team's window.
    let next = now_ms.saturating_add(codeterm_types::plan::CuratorWindow::HOST.delay(None) * 1000);
    job.set_occurrence(Some(oneshot_occurrence(next)));
    job.schedule = next.to_string();
}

pub(super) fn rearm_if_stale(
    job: &mut CronJob,
    now_ms: u64,
    inclusive: bool,
) -> Result<bool, String> {
    if !job.enabled
        || (!is_stale(job.next_run, now_ms, inclusive)
            && !is_stale(job.next_occurrence_at, now_ms, inclusive))
    {
        return Ok(false);
    }
    if job.is_plan_control_loop() {
        rearm_curator(job, now_ms);
        return Ok(true);
    }
    if !job.oneshot {
        job.set_occurrence(next_recurring_occurrence(job, now_ms)?);
        return Ok(true);
    }
    Ok(false)
}

pub(super) fn apply_failure_accounting(
    job: &mut CronJob,
    job_id: &str,
    status: &CronRunStatus,
    cancel_reason: Option<CronCancelReason>,
    now_ms: u64,
) -> Result<(), String> {
    match status {
        CronRunStatus::Failed => {
            job.consecutive_failures = job.consecutive_failures.saturating_add(1);
            if job.is_plan_control_loop() {
                if job.enabled {
                    rearm_curator(job, now_ms);
                }
            } else if job.consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                job.enabled = false;
                job.set_occurrence(None);
                log::warn!(
                    "[cron] auto-disabled job {} after {} consecutive failures",
                    job_id,
                    job.consecutive_failures
                );
            }
        }
        CronRunStatus::Success => {
            job.consecutive_failures = 0;
        }
        CronRunStatus::Cancelled if cancel_reason == Some(CronCancelReason::RestartReconcile) => {
            rearm_if_stale(job, now_ms, true)?;
        }
        _ => {}
    }
    Ok(())
}

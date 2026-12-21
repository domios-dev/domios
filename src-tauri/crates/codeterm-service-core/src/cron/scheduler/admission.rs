use super::*;

pub(super) fn settle_pending(cron: &CronState, service: &ServiceState) -> Option<TickWait> {
    let error = service
        .run_watcher
        .settle_unspawned_cron_slots(cron)
        .err()?;
    Some(match refused_start(cron, &error) {
        FireStart::Fenced => TickWait::Settlement,
        _ if scheduler_unavailable(cron) => TickWait::Unavailable,
        _ => TickWait::Until(FAILURE_DEADLINE_MS),
    })
}

pub(super) fn settle_unspawned(
    cron: &CronState,
    service: &ServiceState,
    job: &str,
    run: &str,
    outcome: FireStart,
) -> FireStart {
    if let Err(error) = service.run_watcher.defer_unspawned_cron(job, run) {
        log::error!("[cron] unfired reservation retained {job}/{run}: {error}");
        return outcome;
    }
    match service.run_watcher.settle_unspawned_cron_slots(cron) {
        Ok(()) => outcome,
        Err(error) => refused_start(cron, &error),
    }
}

pub(super) fn settle_prepared_cron<T>(
    job_id: &str,
    prepared: Result<Option<T>, String>,
    spawn: impl FnOnce(T) -> FireStart,
) -> FireStart {
    match prepared {
        Ok(Some(launch)) => spawn(launch),
        Ok(None) => FireStart::Deferred,
        Err(error) => {
            log::debug!("[cron] prepare {job_id}: {error}");
            FireStart::Refused
        }
    }
}

#[cfg(test)]
mod tests;

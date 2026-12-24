use super::*;
use crate::service::spawn::{RuntimeOwnerLinkage, TabHandle};

pub fn tick_with_spawn(
    cron: &CronState,
    service: &ServiceState,
    mut spawn: impl FnMut(&str, &str, &str) -> Result<TabHandle, String>,
) {
    tick(cron, service, |spec| {
        let metadata = spec
            .chatbackend_launch
            .as_ref()
            .ok_or("Fixture metadata absent")?;
        let Some(RuntimeOwnerLinkage::CronRun { job_id, run_id }) = &metadata.owner_linkage else {
            return Err("Fixture Cron owner absent".into());
        };
        let provider = metadata
            .params
            .agent
            .as_deref()
            .ok_or("Fixture provider absent")?;
        spawn(job_id, run_id, provider)
    });
}

pub fn finish_with_cleanup_held(
    service: &ServiceState,
    tab: &str,
    job: &str,
    run: &str,
    before_cleanup: impl FnOnce(),
) -> Result<(), String> {
    let owner = service
        .run_watcher
        .cron_binding(tab, job, run)
        .ok_or("Test Cron binding missing")?;
    let outcome = crate::service::role_policy::CronSettlement::success("Fixture complete");
    let release = service
        .run_watcher
        .finish_cron_after_response(service, &owner, &outcome, "", None, None)?
        .ok_or("Fixture run did not commit")?;
    before_cleanup();
    release.finish()
}

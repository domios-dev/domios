//! An explicit restart returns once it is admitted: the old PTY is gone and the
//! relaunch is issued. Its post-launch binding finishes in an owned background
//! lifecycle that keeps the restart claim, so no second restart can start
//! while a provider waits on the owner's startup answers.

use super::*;
use crate::multiplexer::types::Tab;
use crate::service::boot_stage::{classify_restart_readiness, BootStage, RestartReadiness};

/// How long an admitted restart keeps waiting while a startup prompt is pending.
const ANSWER_DEADLINE: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RestartReturn {
    /// Return after the new launch is observed ready (internal callers).
    #[default]
    Readiness,
    /// Return once the relaunch is admitted.
    Admission,
}

/// The new launch shows its owner a startup prompt.
pub fn startup_prompt_pending(tab: &Tab, replaced_pty_id: Option<&str>) -> bool {
    tab.pty_id
        .as_deref()
        .is_some_and(|pty_id| Some(pty_id) != replaced_pty_id)
        && (tab.pending_prompt.is_some() || tab.boot_stage == Some(BootStage::AwaitingOwnerPrompt))
}

/// What an admitted restart reports: `ready`, `waiting_for_your_answer` or `starting`.
pub fn admitted_restart_readiness(
    tab: Option<&Tab>,
    replaced_pty_id: Option<&str>,
) -> &'static str {
    let Some(tab) = tab else {
        return "starting";
    };
    let ready = matches!(
        classify_restart_readiness(tab.pty_id.as_deref(), tab.boot_stage, None, replaced_pty_id),
        Some(RestartReadiness::Ready { .. })
    );
    if ready {
        "ready"
    } else if startup_prompt_pending(tab, replaced_pty_id) {
        "waiting_for_your_answer"
    } else {
        "starting"
    }
}

/// A readiness wait that timed out keeps going only while the owner is being asked.
pub(crate) fn keeps_waiting(timed_out: bool, prompt_pending: bool, before_deadline: bool) -> bool {
    timed_out && prompt_pending && before_deadline
}

pub(super) fn finish_admitted_restart(
    svc: &ServiceContext,
    claim: RestartClaim,
    outcome: RestartOutcome,
    snap: TabRestartSnapshot,
    attempt_carry_required: bool,
) {
    let svc = svc.clone();
    let spawned = std::thread::Builder::new()
        .name("restart-admitted".into())
        .spawn(move || {
            let _claim = claim;
            let deadline = Instant::now() + ANSWER_DEADLINE;
            let ready = loop {
                let result = svc.finish_observed_restart(
                    outcome.clone(),
                    Some(snap.pty_id.as_str()),
                    Duration::from_secs(RESTART_READY_TIMEOUT_SECS),
                );
                let timed_out = matches!(
                    result,
                    Err(RestartAttemptError::Failed {
                        timed_out: true,
                        ..
                    })
                );
                let pending = svc
                    .mux
                    .read()
                    .get_tab(&snap.tab_id)
                    .is_some_and(|tab| startup_prompt_pending(tab, Some(snap.pty_id.as_str())));
                if !keeps_waiting(timed_out, pending, Instant::now() < deadline) {
                    break result;
                }
                log::info!(
                    "[agent_restart] tab={} waiting for your answer",
                    snap.tab_id
                );
            };
            match ready {
                Ok(ready) => {
                    crate::service::agent_lifecycle::timing::stage(
                        &snap.tab_id,
                        ready.new_pty_id.as_deref().unwrap_or("-"),
                        "ready",
                    );
                    if let Err(error) =
                        svc.settle_restored_binding(ready, &snap, attempt_carry_required)
                    {
                        svc.clear_runtime_restart_binding(&snap.tab_id);
                        log::warn!(
                            "[agent_restart] tab={} admitted restart binding failed: {}",
                            snap.tab_id,
                            attempt_reason(&error)
                        );
                    }
                }
                Err(error) => {
                    svc.clear_runtime_restart_binding(&snap.tab_id);
                    crate::service::task_files::release_tab(&svc, &snap.tab_id);
                    log::warn!(
                        "[agent_restart] tab={} admitted restart did not become ready: {}",
                        snap.tab_id,
                        attempt_reason(&error)
                    );
                }
            }
        });
    if let Err(error) = spawned {
        log::warn!("[agent_restart] admitted restart lifecycle did not start: {error}");
    }
}

fn attempt_reason(error: &RestartAttemptError) -> String {
    match error {
        RestartAttemptError::Failed { reason, .. } => reason.clone(),
        RestartAttemptError::Request(error) => format!("{error:?}"),
    }
}

#[cfg(test)]
#[path = "admission/tests.rs"]
mod tests;

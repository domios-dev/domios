//! A bounce addressed to a sleeping Worker wakes it in its own session first.

use std::time::{Duration, Instant};

use codeterm_service_core::multiplexer::types::{Tab, TabBacking};
use codeterm_service_core::plan::TaskStatus;
use codeterm_service_core::service::agent_lifecycle::RESTART_READY_TIMEOUT_SECS;
use codeterm_service_core::service::general_agent::binding_wait::wait_for_session_binding;
use codeterm_service_core::service::ServiceState;
use codeterm_types::pty::BootStage;

use super::super::JsonRpcError;

/// Runs before the bounce is recorded, so a failed wake leaves the task unchanged.
pub(super) fn wake_sleeping_worker(
    svc: &ServiceState,
    plan_id: &str,
    task_id: &str,
) -> Result<(), JsonRpcError> {
    let status = svc
        .plan_store
        .review_binding_restore_projection(plan_id, task_id)
        .map_err(super::plan_rpc_err)?
        .status;
    if !matches!(status, TaskStatus::InReview | TaskStatus::InProgress) {
        return Ok(());
    }
    let Some(worker) = svc
        .plan_store
        .task_review_worker_projection(plan_id, task_id)
        .map_err(super::plan_rpc_err)?
    else {
        return Ok(());
    };
    let Some(session) = svc
        .mux
        .read()
        .get_tab(&worker)
        .filter(|tab| asleep(tab))
        .map(|tab| tab.agent_session_id.clone())
    else {
        return Ok(());
    };
    let Some(session) = session else {
        return Err(refusal(
            plan_id,
            task_id,
            &worker,
            "it has no saved session",
        ));
    };
    svc.wake_tab_on_request(&worker)
        .map_err(|reason| refusal(plan_id, task_id, &worker, &reason))?;
    let deadline = Instant::now() + Duration::from_secs(RESTART_READY_TIMEOUT_SECS);
    wait_for_session_binding(deadline, || {
        wake_outcome(svc.mux.read().get_tab(&worker), &session)
    })
    .unwrap_or_else(|| Err("it did not become ready in time".into()))
    .map_err(|reason| refusal(plan_id, task_id, &worker, &reason))
}

fn asleep(tab: &Tab) -> bool {
    tab.frozen || (matches!(tab.backing, TabBacking::Pty) && tab.pty_id.is_none())
}

/// `None` while the launch is still in progress.
pub(super) fn wake_outcome(tab: Option<&Tab>, session: &str) -> Option<Result<(), String>> {
    let Some(tab) = tab else {
        return Some(Err("its tab was closed".into()));
    };
    if tab.boot_stage == Some(BootStage::SpawnFailed) {
        return Some(Err(tab
            .boot_failure_reason
            .clone()
            .unwrap_or_else(|| "its session could not start".into())));
    }
    let ready = !asleep(tab)
        && tab.launch_session_authenticated()
        && matches!(
            tab.boot_stage,
            Some(BootStage::AgentReady | BootStage::PtyReattached)
        );
    ready.then(|| {
        if tab.agent_session_id.as_deref() == Some(session) {
            Ok(())
        } else {
            Err("it started in a different session".into())
        }
    })
}

fn refusal(plan_id: &str, task_id: &str, worker: &str, reason: &str) -> JsonRpcError {
    JsonRpcError {
        code: -32603,
        message: format!(
            "review bounce not recorded for {plan_id}/{task_id}: Worker tab {worker} could not be woken: {reason}. The task is unchanged; run the bounce again."
        ),
        data: Some(serde_json::json!({
            "type": "bounce_worker_wake_failed",
            "plan_id": plan_id,
            "task_id": task_id,
            "worker_tab_id": worker,
            "error": reason,
        })),
    }
}

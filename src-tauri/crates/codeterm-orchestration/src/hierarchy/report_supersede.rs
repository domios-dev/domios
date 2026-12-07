//! A Worker report that repeats the `in_review` report already recorded on its open
//! attempt is acknowledged without a second Orchestrator frame, and a Rejected frame
//! still waiting for the Orchestrator is withdrawn once that task's `in_review` lands.

use std::collections::VecDeque;

use codeterm_service_core::agent::reports::{ReportDetails, ReportStatus};
use codeterm_service_core::service::messenger::Delivery;
use codeterm_service_core::service::{RejectedTaskTransition, ReportResult, ServiceContext};
use codeterm_types::agent::delivery::ChatSendState;

const MAX_TRACKED_REJECTIONS: usize = 256;

pub(super) const IDEMPOTENT_IN_REVIEW_NOTICE: &str = "IDEMPOTENT: this identical in_review \
     report (same commit SHA and body) is already recorded on the current attempt and is pending \
     Orchestrator review; nothing was re-sent and the review clock was not restarted. Report \
     again only when the SHA or the report body changes.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RejectedReportHold {
    pub report_id: String,
    pub from_tab_id: String,
    pub target_tab_id: String,
    pub plan_id: String,
    pub task_id: String,
    pub send_id: Option<String>,
}

/// Rejected report frames recorded for delivery but not yet written, newest last.
#[derive(Default)]
pub(super) struct RejectedReportHolds {
    holds: parking_lot::Mutex<VecDeque<RejectedReportHold>>,
}

impl RejectedReportHolds {
    pub(super) fn track(&self, hold: RejectedReportHold) {
        let mut holds = self.holds.lock();
        holds.retain(|held| held.report_id != hold.report_id);
        holds.push_back(hold);
        while holds.len() > MAX_TRACKED_REJECTIONS {
            holds.pop_front();
        }
    }

    pub(super) fn take_for(
        &self,
        from_tab_id: &str,
        plan_id: &str,
        task_id: &str,
    ) -> Vec<RejectedReportHold> {
        let mut holds = self.holds.lock();
        let (taken, kept): (VecDeque<_>, VecDeque<_>) =
            std::mem::take(&mut *holds).into_iter().partition(|hold| {
                hold.from_tab_id == from_tab_id
                    && hold.plan_id == plan_id
                    && hold.task_id == task_id
            });
        *holds = kept;
        taken.into()
    }
}

fn holds(svc: &ServiceContext) -> &RejectedReportHolds {
    svc.ext_or_init(RejectedReportHolds::default)
}

pub(super) fn normalized_report_body(body: &str) -> String {
    body.replace("\r\n", "\n")
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn normalized_sha(sha: Option<&str>) -> Option<&str> {
    sha.map(str::trim).filter(|sha| !sha.is_empty())
}

pub(super) struct InReviewReportInput<'a> {
    pub tab_id: &'a str,
    pub plan_id: &'a str,
    pub task_id: &'a str,
    pub message: &'a str,
    pub details: &'a ReportDetails,
    pub target_tab_id: &'a str,
}

/// Receipt for a report identical to the `in_review` report already on the open attempt.
pub(super) fn identical_in_review_receipt(
    svc: &ServiceContext,
    input: InReviewReportInput<'_>,
    notices: &[String],
) -> Option<ReportResult> {
    if input.details.status != Some(ReportStatus::InReview) {
        return None;
    }
    let recorded =
        match svc
            .plan_store
            .in_review_report_projection(input.plan_id, input.task_id, input.tab_id)
        {
            Ok(recorded) => recorded?,
            Err(error) => {
                log::warn!(
                    "[report] in_review duplicate lookup failed for {}/{}: {error}",
                    input.plan_id,
                    input.task_id
                );
                return None;
            }
        };
    let same_sha =
        normalized_sha(recorded.sha.as_deref()) == normalized_sha(input.details.sha.as_deref());
    let same_body = recorded
        .message
        .as_deref()
        .is_some_and(|body| normalized_report_body(body) == normalized_report_body(input.message));
    if !same_sha || !same_body {
        return None;
    }
    let report_id = recorded_report_id(svc, &input).unwrap_or(recorded.report_id);
    log::debug!(
        "[report] tab={} task={}/{} attempt={} outcome=duplicate_in_review report={}",
        input.tab_id,
        input.plan_id,
        input.task_id,
        recorded.attempt_id,
        report_id
    );
    let mut notices = notices.to_vec();
    notices.push(IDEMPOTENT_IN_REVIEW_NOTICE.into());
    Some(ReportResult {
        report_id,
        orchestrator_tab_id: input.target_tab_id.to_string(),
        notices,
        persisted_task: Some((input.plan_id.to_string(), input.task_id.to_string())),
        persisted_plan_evidence: None,
        rejected_task_transition: None,
        report_outcome: None,
    })
}

/// The id of the live report frame that carried the recorded `in_review`, when still held.
fn recorded_report_id(svc: &ServiceContext, input: &InReviewReportInput<'_>) -> Option<String> {
    let body = normalized_report_body(input.message);
    let sha = normalized_sha(input.details.sha.as_deref());
    svc.report_store
        .lock()
        .outbound_for_sender(input.tab_id)
        .into_iter()
        .rev()
        .map(|outbound| outbound.report)
        .find(|report| {
            report.status == Some(ReportStatus::InReview)
                && !report
                    .report_outcome
                    .is_some_and(|outcome| outcome.rejects_task_transition())
                && normalized_sha(report.sha.as_deref()) == sha
                && normalized_report_body(&report.message) == body
        })
        .map(|report| report.id)
}

/// The retained send id of a held delivery, which `cancel_retained_agent_send` accepts.
pub(super) fn held_send_id(
    svc: &ServiceContext,
    target_tab_id: &str,
    delivery: Delivery,
) -> Option<String> {
    match svc.public_delivery_receipt(target_tab_id, delivery) {
        Delivery::Pending { delivery_id } => Some(delivery_id),
        _ => None,
    }
}

fn is_pending_for_target(svc: &ServiceContext, target_tab_id: &str, report_id: &str) -> bool {
    let store = svc.report_store.lock();
    store.delivery_trace(report_id).is_some()
        || store
            .pending_for(target_tab_id)
            .iter()
            .any(|report| report.id == report_id)
}

/// Remember a Rejected frame that has not been written yet so a later `in_review` can withdraw it.
pub(super) fn track_rejected_report(
    svc: &ServiceContext,
    report_id: &str,
    from_tab_id: &str,
    target_tab_id: &str,
    rejection: Option<&RejectedTaskTransition>,
    send_id: Option<String>,
) {
    let Some((plan_id, task_id)) =
        rejection.and_then(|rejection| rejection.plan_id.clone().zip(rejection.task_id.clone()))
    else {
        return;
    };
    if !is_pending_for_target(svc, target_tab_id, report_id) {
        return;
    }
    holds(svc).track(RejectedReportHold {
        report_id: report_id.to_string(),
        from_tab_id: from_tab_id.to_string(),
        target_tab_id: target_tab_id.to_string(),
        plan_id,
        task_id,
        send_id,
    });
}

/// Withdraw this Worker's undelivered Rejected frames for the task; returns how many were withdrawn.
pub(super) fn supersede_rejected_reports(
    svc: &ServiceContext,
    from_tab_id: &str,
    plan_id: &str,
    task_id: &str,
) -> usize {
    let mut withdrawn = 0;
    for hold in holds(svc).take_for(from_tab_id, plan_id, task_id) {
        if !is_pending_for_target(svc, &hold.target_tab_id, &hold.report_id) {
            continue;
        }
        let cancelled = match hold.send_id.as_deref() {
            None => true,
            Some(send_id) => match svc.cancel_retained_agent_send(send_id) {
                Ok(status) => status.state == ChatSendState::Failed,
                Err(error) => {
                    log::debug!(
                        "[report] stale rejection {} send {send_id} not withdrawn: {error}",
                        hold.report_id
                    );
                    false
                }
            },
        };
        svc.report_store.lock().mark_delivered(&hold.report_id);
        if cancelled {
            withdrawn += 1;
            log::debug!(
                "[report] task={plan_id}/{task_id} rejected report={} outcome=superseded_by_in_review",
                hold.report_id
            );
        }
    }
    withdrawn
}

#[cfg(test)]
#[path = "report_supersede/tests.rs"]
mod tests;

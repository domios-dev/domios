use super::IDEMPOTENT_IN_REVIEW_NOTICE;
use crate::test_fixture::ServiceFixture;
use crate::HierarchyExt;
use codeterm_service_core::agent::reports::{ReportDetails, ReportStatus};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::AgentRole;
use codeterm_service_core::plan::{
    OrchestratorRef, Plan, Task, TaskExecutionReportSnapshot, TaskStatus,
};
use codeterm_service_core::service::plan::NewTask;
use codeterm_service_core::service::ReportResult;

const BODY: &str = "OPAQUE_REVIEW_PAYLOAD\nsecond evidence line";
const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA: &str = "fedcba9876543210fedcba9876543210fedcba98";

/// A bound Worker whose plan owner has no agent, so report frames stay undelivered.
struct Reporting {
    fx: ServiceFixture,
    orch: String,
    worker: String,
    plan_id: String,
    task_id: String,
}

fn reporting_worker() -> Reporting {
    let (mut mux, orch) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&orch).unwrap();
    let worker = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role(&worker, AgentRole::Worker, Some(&orch))
        .expect("attach worker to orchestrator");
    {
        let tab = mux.get_tab_mut(&worker).unwrap();
        tab.agent_type = Some("fixture_agent".into());
        tab.agent_session_id = Some("worker-session".into());
        tab.session_binding_nonce = Some("worker-nonce".into());
        tab.reported_session_binding_nonce = Some("worker-nonce".into());
    }
    let fx = ServiceFixture::new(mux);
    let store = &fx.service.plan_store;
    let mut plan = Plan::new(
        "report dedup".into(),
        fx.temp.path().display().to_string(),
        OrchestratorRef::from_tab(&orch),
    );
    store.save(&mut plan, 1).unwrap();
    let task_id = store
        .add_task(
            &plan.id,
            NewTask {
                name: "review frame".into(),
                kind: "implement".into(),
                acceptance_criteria: vec!["one review frame per distinct report".into()],
                test_plan: Some("focused regression".into()),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .assign_task(&plan.id, &task_id, &worker, None, 3)
        .unwrap();
    store
        .update_attempt_executor_identity(
            &plan.id,
            &task_id,
            &worker,
            None,
            Some("worker-session"),
            Some("worker-nonce"),
            None,
            4,
        )
        .unwrap();
    Reporting {
        fx,
        orch,
        worker,
        plan_id: plan.id,
        task_id,
    }
}

impl Reporting {
    fn task(&self) -> Task {
        self.fx
            .service
            .plan_store
            .get(&self.plan_id)
            .unwrap()
            .tasks
            .into_iter()
            .find(|task| task.id == self.task_id)
            .unwrap()
    }

    fn attempt_report(&self) -> (Option<u64>, Option<TaskExecutionReportSnapshot>) {
        self.task()
            .execution_attempts
            .into_iter()
            .rev()
            .find(|attempt| attempt.executor_tab_id == self.worker && attempt.closed_at.is_none())
            .map(|attempt| (attempt.reported_at, attempt.report))
            .expect("the Worker holds an open attempt")
    }

    fn report(&self, body: &str, status: ReportStatus, sha: &str) -> ReportResult {
        let details = ReportDetails {
            status: Some(status),
            sha: Some(sha.into()),
            caller_tab_id: Some(self.worker.clone()),
            caller_session_id: Some("worker-session".into()),
            session_binding_nonce: Some("worker-nonce".into()),
            owner_epoch: Some(self.task().interruption.owner_epoch),
            ..Default::default()
        };
        self.fx
            .service
            .submit_report(
                &self.worker,
                body,
                details,
                Some(&self.plan_id),
                Some(&self.task_id),
                None,
            )
            .expect("the report is accepted")
    }

    fn frames_to_orchestrator(&self) -> usize {
        self.fx.service.report_store.lock().count(&self.orch)
    }

    /// The attempt refuses a second report in the same millisecond; age the last one instead.
    fn age_last_report(&self) {
        let (task_id, worker) = (self.task_id.clone(), self.worker.clone());
        self.fx
            .service
            .plan_store
            .edit_plan_fixture(&self.plan_id, 0, |plan| {
                let task = plan
                    .tasks
                    .iter_mut()
                    .find(|task| task.id == task_id)
                    .unwrap();
                for attempt in &mut task.execution_attempts {
                    if attempt.executor_tab_id == worker && attempt.reported_at.is_some() {
                        attempt.reported_at = Some(1);
                    }
                }
                Ok(())
            })
            .unwrap();
    }
}

fn idempotent(result: &ReportResult) -> bool {
    result
        .notices
        .iter()
        .any(|notice| notice == IDEMPOTENT_IN_REVIEW_NOTICE)
}

#[test]
fn identical_in_review_report_is_acknowledged_without_a_second_frame() {
    let h = reporting_worker();
    let first = h.report(BODY, ReportStatus::InReview, SHA);
    assert!(first.rejected_task_transition.is_none());
    assert_eq!(h.task().status, TaskStatus::InReview);
    h.age_last_report();
    let before = h.task();
    let (reported_at, snapshot) = h.attempt_report();
    let frames = h.frames_to_orchestrator();

    let repeated = h.report(
        "OPAQUE_REVIEW_PAYLOAD  \r\nsecond evidence line\n",
        ReportStatus::InReview,
        &format!(" {SHA} "),
    );

    assert!(idempotent(&repeated), "notices: {:?}", repeated.notices);
    assert_eq!(repeated.report_id, first.report_id);
    assert_eq!(
        repeated.persisted_task,
        Some((h.plan_id.clone(), h.task_id.clone()))
    );
    assert!(repeated.rejected_task_transition.is_none());
    assert_eq!(h.frames_to_orchestrator(), frames);
    assert_eq!(h.attempt_report(), (reported_at, snapshot));
    let after = h.task();
    assert_eq!(after.status, TaskStatus::InReview);
    assert_eq!(after.status_changed_at, before.status_changed_at);
    assert_eq!(after.milestones.len(), before.milestones.len());
}

#[test]
fn changed_sha_or_body_records_and_routes_a_new_review_report() {
    let h = reporting_worker();
    h.report(BODY, ReportStatus::InReview, SHA);
    h.age_last_report();
    let frames = h.frames_to_orchestrator();

    let new_sha = h.report(BODY, ReportStatus::InReview, OTHER_SHA);
    assert!(!idempotent(&new_sha));
    assert_eq!(h.frames_to_orchestrator(), frames + 1);
    let (reported_at, snapshot) = h.attempt_report();
    assert_ne!(reported_at, Some(1));
    assert_eq!(snapshot.unwrap().sha.as_deref(), Some(OTHER_SHA));

    h.age_last_report();
    let new_body = "OPAQUE_REVIEW_PAYLOAD\nchanged evidence line";
    let rewritten = h.report(new_body, ReportStatus::InReview, OTHER_SHA);
    assert!(!idempotent(&rewritten));
    assert_eq!(h.frames_to_orchestrator(), frames + 2);
    assert_ne!(rewritten.report_id, new_sha.report_id);
    assert_eq!(
        h.attempt_report().1.unwrap().message.as_deref(),
        Some(new_body)
    );
}

#[test]
fn pending_rejected_report_is_withdrawn_when_in_review_lands() {
    let h = reporting_worker();
    {
        let mut mux = h.fx.service.mux.write();
        let tab = mux.get_tab_mut(&h.orch).unwrap();
        tab.agent_type = Some("fixture_agent".into());
        tab.agent_booting = true;
    }
    let rejected = h.report("OPAQUE_REJECTED_PAYLOAD", ReportStatus::Done, SHA);
    assert!(rejected.rejected_task_transition.is_some());
    assert!(
        h.fx.service
            .report_store
            .lock()
            .delivery_trace(&rejected.report_id)
            .is_some(),
        "the Rejected frame must still be undelivered for this fixture"
    );

    let accepted = h.report(BODY, ReportStatus::InReview, SHA);

    assert!(accepted.rejected_task_transition.is_none());
    assert!(
        accepted
            .notices
            .iter()
            .any(|notice| notice.contains("withdrew 1 earlier rejected report")),
        "notices: {:?}",
        accepted.notices
    );
    let store = h.fx.service.report_store.lock();
    assert!(store.delivery_trace(&rejected.report_id).is_none());
    let pending: Vec<String> = store
        .pending_for(&h.orch)
        .into_iter()
        .map(|report| report.id)
        .collect();
    assert!(!pending.contains(&rejected.report_id));
    assert!(pending.contains(&accepted.report_id));
}

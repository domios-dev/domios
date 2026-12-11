//! Ordering fixtures for Worker report delivery.

use crate::test_fixture::ServiceFixture;
use crate::traits::HierarchyExt;
use codeterm_service_core::agent::reports::{ReportDetails, ReportStatus};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::AgentRole;
use codeterm_service_core::plan::{OrchestratorRef, Plan, Task};
use codeterm_service_core::service::message_gateway::DeliveryClass;
use codeterm_service_core::service::messenger::MessageEnvelope;
use codeterm_service_core::service::plan::NewTask;
use codeterm_service_core::service::test_fixture::RecordedAgentDeliveries;

struct BoundWorker {
    _pty: codeterm_service_core::service::test_fixture::TestPtyGuard,
    _worker_deliveries: RecordedAgentDeliveries,
    _orch_deliveries: RecordedAgentDeliveries,
    fx: ServiceFixture,
    worker: String,
    orch: String,
    plan_id: String,
    task_id: String,
}

impl BoundWorker {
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

    fn report_count(&self) -> usize {
        self.fx.service.report_store.lock().count(&self.orch)
    }

    fn reports_json(&self) -> String {
        serde_json::to_string(&self.fx.service.report_store.lock().get(&self.orch, false)).unwrap()
    }
}

fn seed_bound_worker() -> BoundWorker {
    let (mut mux, orch) = MultiplexerState::new();
    let workspace_id = mux.find_workspace_for_tab(&orch).unwrap();
    let worker = mux.create_tab(&workspace_id).unwrap();
    mux.set_tab_role(&worker, AgentRole::Worker, Some(&orch))
        .expect("attach worker to orchestrator");
    mux.get_tab_mut(&worker).unwrap().agent_type = Some("claude".into());

    let fx = ServiceFixture::new(mux);
    fx.service.agent_registry.register_provider(Box::new(
        codeterm_service_core::agent::test_provider::MockProvider::new("claude"),
    ));
    let pty = fx.bind_test_pty_session(&worker, "worker-session", "worker-nonce");
    let worker_deliveries = fx.record_agent_deliveries(&worker);
    let orch_deliveries = fx.bind_recorded_agent_recipient(&orch, "orch-session", "orch-nonce");
    let mut plan = Plan::new(
        "report ordering".into(),
        fx.temp.path().display().to_string(),
        OrchestratorRef::from_tab(&orch),
    );
    fx.service.plan_store.save(&mut plan, 1).unwrap();
    let task_id = fx
        .service
        .plan_store
        .add_task(
            &plan.id,
            NewTask {
                name: "ordering fixture".into(),
                kind: "implement".into(),
                acceptance_criteria: vec!["no fabricated partial".into()],
                test_plan: Some("focused regression".into()),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    fx.service
        .plan_store
        .assign_task(&plan.id, &task_id, &worker, None, 3)
        .unwrap();
    BoundWorker {
        _pty: pty,
        _worker_deliveries: worker_deliveries,
        _orch_deliveries: orch_deliveries,
        fx,
        worker,
        orch,
        plan_id: plan.id,
        task_id,
    }
}

#[test]
fn task_gate_rejection_still_delivers_report_once() {
    let bw = seed_bound_worker();
    let svc = &bw.fx.service;
    let mut plan = svc.plan_store.get(&bw.plan_id).unwrap();
    let task = plan
        .tasks
        .iter_mut()
        .find(|task| task.id == bw.task_id)
        .unwrap();
    task.review_round = 4;
    let before_status = task.status.clone();
    svc.plan_store.save(&mut plan, 4).unwrap();

    let result = svc
        .submit_report(
            &bw.worker,
            "EXACT_REPORT_PAYLOAD",
            ReportDetails {
                status: Some(ReportStatus::InReview),
                ..Default::default()
            },
            None,
            None,
            None,
        )
        .expect("task policy cannot reject report delivery");

    assert!(result.persisted_task.is_none());
    assert!(result.rejected_task_transition.is_some());
    assert_eq!(bw.task().status, before_status);
    assert_eq!(bw.report_count(), 1);
    let delivered = bw.reports_json();
    assert!(delivered.contains("REPORT RECEIVED — TASK TRANSITION REJECTED"));
    assert!(delivered.contains("EXACT_REPORT_PAYLOAD"));
}

#[test]
fn worker_done_policy_cannot_suppress_report_delivery() {
    let bw = seed_bound_worker();
    let svc = &bw.fx.service;

    let result = svc
        .submit_report(
            &bw.worker,
            "WORKER_DONE_PAYLOAD",
            ReportDetails {
                status: Some(ReportStatus::Done),
                ..Default::default()
            },
            None,
            None,
            None,
        )
        .expect("reported status policy cannot reject report delivery");

    assert!(result.persisted_task.is_none());
    assert!(result.rejected_task_transition.is_some());
    assert_eq!(bw.report_count(), 1);
    assert!(bw.reports_json().contains("WORKER_DONE_PAYLOAD"));
}

#[test]
fn post_submit_sql_failure_keeps_accepted_delivery() {
    let bw = seed_bound_worker();
    let service = &bw.fx.service;
    let connection =
        rusqlite::Connection::open(bw.fx.temp.path().join(".domios").join("plans.db")).unwrap();
    connection.execute_batch("DROP TABLE plan_tasks").unwrap();
    let envelope = MessageEnvelope::tab("Orchestrator", bw.orch.clone());
    let body = "opaque post-submit payload";
    let expected = body.to_string();
    let delivered = service.gateway_deliver_with_pad_file(
        &bw.worker,
        envelope,
        body,
        DeliveryClass::AgentTraffic,
    );
    assert!(
        delivered.is_ok(),
        "SQL failure cannot downgrade an accepted send: {delivered:?}"
    );
    assert!(
        delivered.unwrap().0.is_written(),
        "the ready recipient is written synchronously"
    );
    assert_eq!(*bw._worker_deliveries.texts.lock(), vec![expected]);
}

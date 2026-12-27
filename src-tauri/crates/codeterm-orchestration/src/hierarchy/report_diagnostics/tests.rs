use super::*;
use crate::test_fixture::ServiceFixture;
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::multiplexer::types::AgentRole;
use codeterm_service_core::plan::{OrchestratorRef, Plan, TaskStatus};
use codeterm_service_core::service::messenger::MessageKind;
use codeterm_service_core::service::plan::NewTask;

#[test]
fn refused_report_diagnostic_is_never_stored_as_attempt_report() {
    let (mut mux, parent_tab_id) = MultiplexerState::new();
    let workspace_id = mux.find_workspace_for_tab(&parent_tab_id).unwrap();
    let worker_tab_id = mux.create_tab(&workspace_id).unwrap();
    mux.set_tab_role(&worker_tab_id, AgentRole::Worker, Some(&parent_tab_id))
        .unwrap();
    let fixture = ServiceFixture::new(mux);
    let mut plan = Plan::new(
        "Refused report diagnostic".into(),
        fixture.temp.path().display().to_string(),
        OrchestratorRef::from_tab(&parent_tab_id),
    );
    fixture.service.plan_store.save(&mut plan, 1).unwrap();
    let task_id = fixture
        .service
        .plan_store
        .add_task(
            &plan.id,
            NewTask {
                name: "refused report task".into(),
                kind: "implement".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    fixture
        .service
        .plan_store
        .assign_task(&plan.id, &task_id, &worker_tab_id, None, 3)
        .unwrap();
    let before = fixture
        .service
        .plan_store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task;
    let reason = "canonical checkout has uncommitted changes";
    let original = "STATUS: in_review\nCHANGES: completed slice";
    let mut received = None;

    let target = deliver_refused_report_diagnostic(
        &fixture.service.mux,
        &worker_tab_id,
        &format!("Reason: {reason}\n\nOriginal report text:\n{original}"),
        |recipient, envelope, body| {
            received = Some((recipient.to_string(), envelope, body.to_string()));
            Ok(())
        },
    )
    .unwrap();

    let (recipient, envelope, body) = received.unwrap();
    assert_eq!(target, parent_tab_id);
    assert_eq!(recipient, target);
    assert_eq!(envelope.kind, MessageKind::Report);
    assert_eq!(envelope.from_tab, worker_tab_id);
    let worker_title = fixture
        .service
        .mux
        .read()
        .get_tab(&worker_tab_id)
        .map(|tab| tab.title.clone())
        .unwrap();
    assert_eq!(envelope.from_label, worker_title);
    assert_eq!(envelope.context.as_deref(), Some("report_refused"));
    assert!(body.contains(reason));
    assert!(body.contains(original));
    let after = fixture
        .service
        .plan_store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task;
    assert_eq!(after.status, TaskStatus::Pending);
    assert_eq!(
        after.execution_attempts[0].report,
        before.execution_attempts[0].report
    );
    assert!(after.execution_attempts[0].report.is_none());
    assert_eq!(fixture.service.report_store.lock().count(&parent_tab_id), 0);
}

#[test]
fn refused_report_diagnostic_falls_back_to_plan_owner_when_parent_tab_was_closed() {
    let (mut mux, old_parent_tab_id) = MultiplexerState::new();
    let workspace_id = mux.find_workspace_for_tab(&old_parent_tab_id).unwrap();
    let owner_tab_id = mux.create_tab(&workspace_id).unwrap();
    let worker_tab_id = mux.create_tab(&workspace_id).unwrap();
    mux.set_tab_role(&worker_tab_id, AgentRole::Worker, Some(&old_parent_tab_id))
        .unwrap();
    mux.close_tab(&old_parent_tab_id).unwrap();
    let fixture = ServiceFixture::new(mux);
    let mut received = None;

    let target = deliver_refused_report_diagnostic_with_fallback(
        &fixture.service.mux,
        &worker_tab_id,
        Some(&owner_tab_id),
        "Reason: provided --sha does not match HEAD",
        |recipient, envelope, body| {
            received = Some((recipient.to_string(), envelope, body.to_string()));
            Ok(())
        },
    )
    .unwrap();

    let (recipient, envelope, body) = received.unwrap();
    assert_eq!(target, owner_tab_id);
    assert_eq!(recipient, owner_tab_id);
    assert_eq!(envelope.context.as_deref(), Some("report_refused"));
    assert!(body.contains("REFUSED REPORT DIAGNOSTIC"));
}

#[test]
fn refused_report_diagnostic_uses_explicit_target_then_the_parent() {
    let (mut mux, parent) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&parent).unwrap();
    let worker = mux.create_tab(&workspace).unwrap();
    let target = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role(&worker, AgentRole::Worker, Some(&parent))
        .unwrap();
    mux.get_tab_mut(&worker).unwrap().report_target_tab_id = Some(target.clone());
    mux.get_tab_mut(&worker)
        .unwrap()
        .restorable_launch
        .explicit_report_target = Some(target.clone());
    let fixture = ServiceFixture::new(mux);
    let receive = |expected: &str| {
        let recipient = deliver_refused_report_diagnostic(
            &fixture.service.mux,
            &worker,
            "opaque refusal",
            |recipient, _, body| {
                assert_eq!(recipient, expected);
                assert!(body.contains("opaque refusal"));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(recipient, expected);
    };
    receive(&target);
    fixture.service.mux.write().close_tab(&target).unwrap();
    receive(&parent);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&worker)
            .unwrap()
            .parent_tab_id
            .as_deref(),
        Some(parent.as_str())
    );
}

use super::*;
use crate::plan::{PlanningAuthor, PlanningState};
use crate::service_plan::batch::{BatchOp, BatchRequest};
use crate::service_plan::interruption::TaskMutationAuthority;
use crate::service_plan::mutations::task_ops::AcceptanceCriteriaUpdate;
use crate::service_plan::task_assignment::AssignmentRuntimeBinding;
use crate::service_plan::task_attempts::BoundWorkerReport;
use codeterm_types::agent::ReportStatus;

fn bound_report(authority: TaskMutationAuthority, message: &str) -> BoundWorkerReport {
    BoundWorkerReport {
        message: message.into(),
        status: Some(ReportStatus::InReview),
        sha: Some("abcdef123456".into()),
        authority: Some(authority),
        ..Default::default()
    }
}

struct BoundReviewFixture {
    _dir: tempfile::TempDir,
    store: PlanStore,
    plan_id: String,
    task_id: String,
    attempt_id: String,
    authority: TaskMutationAuthority,
}

fn bound_bounced_fixture() -> BoundReviewFixture {
    let (dir, store, plan_id) = setup();
    store
        .set_planning_state(
            &plan_id,
            PlanningState::Approved,
            PlanningAuthor::User,
            None,
            1,
        )
        .unwrap();
    let task_id = add_ready_task(&store, &plan_id, "amendment lifecycle", 2);
    let binding = AssignmentRuntimeBinding {
        session_id: "worker-session".into(),
        session_binding_nonce: "worker-nonce".into(),
        provider: None,
        model: None,
        session_model: None,
        reasoning_effort: None,
    };
    store
        .assign_task_with_runtime_binding(
            &plan_id,
            &task_id,
            "worker",
            None,
            Some("worker"),
            Some(&binding),
            None,
            3,
        )
        .unwrap();
    let assigned = store.inspect_task_for_test(&task_id).unwrap().task;
    let attempt_id = assigned.execution_attempts[0].id.clone();
    store
        .acknowledge_task_attempt(&plan_id, &task_id, "worker", &attempt_id, 4)
        .unwrap();
    let authority = TaskMutationAuthority {
        tab_id: "worker".into(),
        session_id: "worker-session".into(),
        session_binding_nonce: "worker-nonce".into(),
        owner_epoch: assigned.interruption.owner_epoch,
    };
    assert!(
        store
            .ingest_bound_worker_report(
                &plan_id,
                &task_id,
                &AgentRef::from_tab("worker"),
                bound_report(authority.clone(), "round 0 report"),
                5,
            )
            .unwrap()
            .committed_review
    );
    let bounce = store
        .bounce_review(
            &plan_id,
            &task_id,
            "round 1 corrections",
            false,
            false,
            AgentRef::from_tab("orch"),
            6,
        )
        .unwrap();
    deliver_bounce(&store, &plan_id, &task_id, &bounce, 7);
    BoundReviewFixture {
        _dir: dir,
        store,
        plan_id,
        task_id,
        attempt_id,
        authority,
    }
}

#[test]
fn owner_approved_plan_revision_then_worker_report_persists_in_review_without_override() {
    let fx = bound_bounced_fixture();
    fx.store
        .set_planning_state(
            &fx.plan_id,
            PlanningState::Drafting,
            PlanningAuthor::User,
            Some("reopen for scope amendment"),
            9,
        )
        .unwrap();
    fx.store
        .update_task_quality(
            &fx.plan_id,
            &fx.task_id,
            Some(AcceptanceCriteriaUpdate::Append(vec![
                "owner-approved follow-up criterion".into(),
            ])),
            None,
            None,
            None,
            10,
        )
        .unwrap();
    fx.store
        .set_planning_state(
            &fx.plan_id,
            PlanningState::Approved,
            PlanningAuthor::User,
            Some("approve follow-up amendment"),
            11,
        )
        .unwrap();

    let receipt = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority.clone(), "grouped report after amendment"),
            12,
        )
        .expect("report after owner-approved plan revision must persist without P0 override");
    assert!(receipt.committed_review);

    let after = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(after.status, TaskStatus::InReview);
    assert_eq!(after.status_label, None);
    assert_eq!(
        after.review_oracle.as_deref(),
        Some(oracle_signature(&after).as_str())
    );
    assert_eq!(after.execution_attempts[0].continuation.state, None);
    assert_eq!(after.execution_attempts[0].continuation.epoch, 2);

    // A later bounce expires the prior approval: unapproved drift in round 2 is refused.
    let second_bounce = fx
        .store
        .bounce_review(
            &fx.plan_id,
            &fx.task_id,
            "round 2 findings",
            false,
            false,
            AgentRef::from_tab("orch"),
            13,
        )
        .unwrap();
    deliver_bounce(&fx.store, &fx.plan_id, &fx.task_id, &second_bounce, 14);
    fx.store
        .update_task_quality(
            &fx.plan_id,
            &fx.task_id,
            Some(AcceptanceCriteriaUpdate::Append(vec![
                "unapproved round 2 drift".into(),
            ])),
            None,
            None,
            None,
            16,
        )
        .unwrap();
    let err = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority, "round 2 report"),
            17,
        )
        .unwrap_err();
    assert!(matches!(err, PlanError::ReviewOracleScopeExpansion));
}

#[test]
fn owner_decision_amendment_admits_report_while_worker_or_planner_decision_cannot() {
    let fx = bound_bounced_fixture();
    fx.store
        .update_task_quality(
            &fx.plan_id,
            &fx.task_id,
            Some(AcceptanceCriteriaUpdate::Append(vec![
                "appended amendment criterion".into(),
            ])),
            None,
            None,
            None,
            9,
        )
        .unwrap();

    // Neither a worker nor a planner can self-authorize oracle expansion via a decision milestone.
    for foreign_tab in ["worker", "planner"] {
        fx.store
            .add_milestone(
                &fx.plan_id,
                &fx.task_id,
                DECISION_STRIDE_KIND,
                "self-declared decision",
                AgentRef::from_tab(foreign_tab),
                true,
                10,
            )
            .unwrap();
        let err = fx
            .store
            .ingest_bound_worker_report(
                &fx.plan_id,
                &fx.task_id,
                &AgentRef::from_tab("worker"),
                bound_report(fx.authority.clone(), "unauthorized amendment report"),
                11,
            )
            .unwrap_err();
        assert!(
            matches!(err, PlanError::ReviewOracleScopeExpansion),
            "{foreign_tab} decision must not authorize oracle expansion: {err:?}"
        );
    }

    // Recording the owner's decision authorizes the updated oracle for this review entry.
    fx.store
        .add_milestone(
            &fx.plan_id,
            &fx.task_id,
            DECISION_STRIDE_KIND,
            "Owner approved scope amendment",
            AgentRef::from_tab("orch"),
            true,
            12,
        )
        .unwrap();
    let receipt = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority, "report after owner decision"),
            13,
        )
        .expect("owner decision must authorize the amended oracle without P0 override");
    assert!(receipt.committed_review);

    let after = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(after.status, TaskStatus::InReview);
    assert_eq!(after.status_label, None);
    assert_eq!(
        after.review_oracle.as_deref(),
        Some(oracle_signature(&after).as_str())
    );
}

#[test]
fn override_then_plan_record_reentry_matches_normal_report_and_allows_bounce_hold_accept() {
    let fx = bound_bounced_fixture();
    fx.store
        .update_task_quality(
            &fx.plan_id,
            &fx.task_id,
            Some(AcceptanceCriteriaUpdate::Append(vec![
                "unrecorded criterion requiring override".into(),
            ])),
            None,
            None,
            None,
            9,
        )
        .unwrap();

    // Without an owner revision/decision, the worker's report hits the scope gate.
    let err = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority, "rejected grouped report"),
            10,
        )
        .unwrap_err();
    assert!(matches!(err, PlanError::ReviewOracleScopeExpansion));
    let stranded = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(stranded.status, TaskStatus::InProgress);
    assert_eq!(stranded.status_label.as_deref(), Some("review bounced"));
    assert_eq!(
        stranded.execution_attempts[0].continuation.state.as_deref(),
        Some("continued")
    );

    // Root records a P0 override and re-enters via `plan record --status in_review --step worker_report:@file`.
    fx.store
        .record_review_override(
            &fx.plan_id,
            &fx.task_id,
            "andrey",
            "owner-approved scope amendment",
            "reproduced in review",
            11,
        )
        .unwrap();
    fx.store
        .apply_batch(
            &fx.plan_id,
            BatchRequest {
                key: None,
                ops: vec![
                    BatchOp::SetTaskStatus {
                        client_id: Some("task".into()),
                        task: fx.task_id.clone(),
                        status: "in_review".into(),
                        status_label: None,
                    },
                    BatchOp::AddMilestone {
                        client_id: Some("step_1".into()),
                        task: "$task".into(),
                        kind: "worker_report".into(),
                        text: "re-entered grouped worker report".into(),
                        from: Some(AgentRef::from_tab("orch")),
                        key: None,
                        links: vec![],
                    },
                ],
            },
            12,
        )
        .unwrap();

    // Re-entry must leave task and attempt in the same review/continuation state as a normal worker report.
    let reentered = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(reentered.status, TaskStatus::InReview);
    assert_eq!(reentered.status_label, None);
    assert_eq!(reentered.review_override, None);
    assert_eq!(
        reentered.review_oracle.as_deref(),
        Some(oracle_signature(&reentered).as_str())
    );
    let attempt = &reentered.execution_attempts[0];
    assert_eq!(attempt.continuation.epoch, 2);
    assert_eq!(attempt.continuation.state, None);
    assert_eq!(attempt.continuation.review_round, None);
    assert_eq!(attempt.continuation.milestone_id, None);
    assert_eq!(attempt.continuation.delivered_at, None);
    assert_eq!(attempt.reported_at, Some(12));
    assert_eq!(
        attempt
            .report
            .as_ref()
            .and_then(|report| report.status.as_deref()),
        Some("in_review")
    );

    // Hold works on the re-entered review without disturbing the attempt.
    let held = fx
        .store
        .hold_review(
            &fx.plan_id,
            &fx.task_id,
            "holding briefly",
            AgentRef::from_tab("orch"),
            13,
        )
        .unwrap();
    assert_eq!(held.verdict, ReviewVerdict::Hold);

    // Bounce records a fresh round and continuation epoch that claims and finishes cleanly.
    let (bounced, recorded) = fx
        .store
        .bounce_review_with_recorded_status(
            &fx.plan_id,
            &fx.task_id,
            "second round findings",
            true,
            false,
            AgentRef::from_tab("orch"),
            14,
        )
        .unwrap();
    assert!(
        recorded,
        "bounce after re-entry must record a new round, not replay round 1"
    );
    assert_eq!(bounced.review_round, 2);
    let continuation = bounced
        .continuation
        .expect("live continuation for bounce 2");
    assert_eq!(continuation.attempt_id, fx.attempt_id);
    assert_eq!(continuation.epoch, 3);
    assert_eq!(continuation.state, "awaiting_continuation");
    fx.store
        .claim_review_continuation_delivery(
            &fx.plan_id,
            &fx.task_id,
            &fx.attempt_id,
            continuation.epoch,
            15,
        )
        .expect("claiming continuation delivery on bounced re-entry must succeed");
    assert!(fx
        .store
        .finish_review_continuation(
            &fx.plan_id,
            &fx.task_id,
            &fx.attempt_id,
            continuation.epoch,
            true,
            16,
        )
        .unwrap());

    // Re-entering once more and accepting closes the task cleanly.
    fx.store
        .apply_batch(
            &fx.plan_id,
            BatchRequest {
                key: None,
                ops: vec![
                    BatchOp::SetTaskStatus {
                        client_id: Some("task".into()),
                        task: fx.task_id.clone(),
                        status: "in_review".into(),
                        status_label: None,
                    },
                    BatchOp::AddMilestone {
                        client_id: Some("step_1".into()),
                        task: "$task".into(),
                        kind: "worker_report".into(),
                        text: "final report".into(),
                        from: Some(AgentRef::from_tab("orch")),
                        key: None,
                        links: vec![],
                    },
                ],
            },
            17,
        )
        .unwrap();
    let accepted = fx
        .store
        .accept_review(
            &fx.plan_id,
            &fx.task_id,
            "all findings resolved",
            true,
            false,
            None,
            AgentRef::from_tab("orch"),
            18,
        )
        .unwrap();
    assert_eq!(accepted.verdict, ReviewVerdict::Accept);
    assert_eq!(
        fx.store
            .inspect_task_for_test(&fx.task_id)
            .unwrap()
            .task
            .status,
        TaskStatus::Done
    );
}

#[test]
fn continuation_delivery_refused_display_names_mismatched_state_not_equal_epochs() {
    let fx = bound_bounced_fixture();
    // Attempt is at epoch 1 with continuation.state == "continued" and task status InProgress / "review bounced".
    let err = fx
        .store
        .claim_review_continuation_delivery(&fx.plan_id, &fx.task_id, &fx.attempt_id, 1, 10)
        .unwrap_err();
    let rendered = err.to_string();
    assert!(
        rendered.contains("continuation state is 'continued'"),
        "{rendered}"
    );
    assert!(
        rendered.contains("task status is 'InProgress'"),
        "{rendered}"
    );
    assert!(
        rendered.contains("task status_label is 'review bounced'"),
        "{rendered}"
    );
    assert!(
        !rendered.contains("epoch is 1, bounce expected 1"),
        "equal epochs must not be reported as an epoch mismatch: {rendered}"
    );
}

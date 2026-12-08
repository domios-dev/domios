use super::*;
use crate::plan::{MilestoneKind, PlanningAuthor, PlanningState};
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
        test_cmd: Some("cargo test".into()),
        test_result: Some("pass".into()),
        authority: Some(authority),
        ..Default::default()
    }
}

struct BoundReviewFixture {
    store: PlanStore,
    plan_id: String,
    task_id: String,
    attempt_id: String,
    authority: TaskMutationAuthority,
    // Declared last so SQLite handles in store drop before TempDir removes the directory on Windows.
    _dir: tempfile::TempDir,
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
        store,
        plan_id,
        task_id,
        attempt_id,
        authority,
        _dir: dir,
    }
}

#[test]
fn owner_approved_plan_revision_then_worker_report_persists_in_review_without_override() {
    let fx = bound_bounced_fixture();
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
            9,
        )
        .unwrap();
    // Direct re-approval of an already-approved plan stamps Plan.owner_amendment_at.
    fx.store
        .set_planning_state(
            &fx.plan_id,
            PlanningState::Approved,
            PlanningAuthor::User,
            Some("approve follow-up amendment"),
            10,
        )
        .unwrap();

    let receipt = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority.clone(), "grouped report after amendment"),
            11,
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
    assert_eq!(after.review_oracle_locked_at, Some(11));
    assert_eq!(after.execution_attempts[0].continuation.state, None);
    assert_eq!(after.execution_attempts[0].continuation.epoch, 2);

    // Round-2 expiry holds even when round 1 had non-review entries or subsequent bounces.
    let second_bounce = fx
        .store
        .bounce_review(
            &fx.plan_id,
            &fx.task_id,
            "round 2 findings",
            false,
            false,
            AgentRef::from_tab("orch"),
            12,
        )
        .unwrap();
    deliver_bounce(&fx.store, &fx.plan_id, &fx.task_id, &second_bounce, 13);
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
            15,
        )
        .unwrap();
    let err = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority, "round 2 report"),
            16,
        )
        .unwrap_err();
    assert!(matches!(err, PlanError::ReviewOracleScopeExpansion));
}

#[test]
fn owner_task_quality_amendment_admits_report_while_milestone_edit_and_pause_cannot() {
    let fx = bound_bounced_fixture();
    // Planner/non-owner criteria append does not stamp owner_amendment_at.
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

    // Forgery attempt 1: rewriting the owner's review milestone kind to "decision".
    // Declare the "decision" kind on the plan (as created plans do) so update_milestone succeeds.
    fx.store
        .set_kinds(
            &fx.plan_id,
            vec![MilestoneKind {
                key: DECISION_STRIDE_KIND.into(),
                label: DECISION_STRIDE_KIND.into(),
                color: None,
            }],
            9,
        )
        .unwrap();
    let review_ms_id = fx
        .store
        .inspect_task_for_test(&fx.task_id)
        .unwrap()
        .task
        .milestones
        .iter()
        .find(|milestone| milestone.kind == REVIEW_MILESTONE_KIND)
        .expect("bounce review milestone")
        .id
        .clone();
    fx.store
        .update_milestone(
            &fx.plan_id,
            &fx.task_id,
            &review_ms_id,
            Some(DECISION_STRIDE_KIND),
            None,
            10,
        )
        .unwrap();
    let err = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority.clone(), "report after milestone rewrite"),
            11,
        )
        .unwrap_err();
    assert!(
        matches!(err, PlanError::ReviewOracleScopeExpansion),
        "rewriting an owner milestone kind to decision must not authorize oracle drift: {err:?}"
    );

    // Forgery attempt 2: pause_plan writes a "decision" stride on the plan.
    fx.store
        .pause_plan(&fx.plan_id, "pause hold", AgentRef::from_tab("orch"), 12)
        .unwrap();
    fx.store
        .set_mode(&fx.plan_id, crate::plan::PlanMode::Execution, 13)
        .unwrap();
    let err = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority.clone(), "report after pause_plan"),
            14,
        )
        .unwrap_err();
    assert!(
        matches!(err, PlanError::ReviewOracleScopeExpansion),
        "pause_plan decision stride must not authorize oracle drift: {err:?}"
    );

    // Forgery attempt 3: blank tab_id decision milestone and stride.
    fx.store
        .add_milestone(
            &fx.plan_id,
            &fx.task_id,
            DECISION_STRIDE_KIND,
            "blank author milestone",
            AgentRef::default(),
            true,
            15,
        )
        .unwrap();
    fx.store
        .add_plan_stride(
            &fx.plan_id,
            DECISION_STRIDE_KIND,
            "blank author stride",
            AgentRef::default(),
            15,
        )
        .unwrap();
    let err = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority.clone(), "report after blank-author decisions"),
            16,
        )
        .unwrap_err();
    assert!(
        matches!(err, PlanError::ReviewOracleScopeExpansion),
        "blank-tab_id decisions must not authorize oracle drift: {err:?}"
    );

    // Legitimate owner-authored criteria update stamps Task.owner_amendment_at and admits entry.
    fx.store
        .update_task_quality_with_owner_amendment(
            &fx.plan_id,
            &fx.task_id,
            Some(AcceptanceCriteriaUpdate::Append(vec![
                "owner-authored criterion".into(),
            ])),
            None,
            None,
            None,
            true,
            17,
        )
        .unwrap();
    let receipt = fx
        .store
        .ingest_bound_worker_report(
            &fx.plan_id,
            &fx.task_id,
            &AgentRef::from_tab("worker"),
            bound_report(fx.authority, "report after owner criteria amendment"),
            18,
        )
        .expect("owner-authored criteria update must authorize review entry without P0 override");
    assert!(receipt.committed_review);

    let after = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(after.status, TaskStatus::InReview);
    assert_eq!(after.status_label, None);
    assert_eq!(after.review_oracle_locked_at, Some(18));
    assert_eq!(
        after.review_oracle.as_deref(),
        Some(oracle_signature(&after).as_str())
    );
}

#[test]
fn pre_bounce_owner_amendment_does_not_authorize_post_bounce_drift() {
    let (_dir, store, plan_id) = setup();
    store
        .set_planning_state(
            &plan_id,
            PlanningState::Approved,
            PlanningAuthor::User,
            None,
            1,
        )
        .unwrap();
    let task_id = add_ready_task(&store, &plan_id, "pre-bounce isolation", 2);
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
    store
        .ingest_bound_worker_report(
            &plan_id,
            &task_id,
            &AgentRef::from_tab("worker"),
            bound_report(authority.clone(), "round 0 report"),
            5,
        )
        .unwrap();

    // Owner approval between round-0 lock (5) and bounce (7) must NOT authorize post-bounce drift.
    store
        .set_planning_state(
            &plan_id,
            PlanningState::Approved,
            PlanningAuthor::User,
            None,
            6,
        )
        .unwrap();
    let bounce = store
        .bounce_review(
            &plan_id,
            &task_id,
            "round 1 bounce",
            false,
            false,
            AgentRef::from_tab("orch"),
            7,
        )
        .unwrap();
    deliver_bounce(&store, &plan_id, &task_id, &bounce, 8);

    store
        .update_task_quality(
            &plan_id,
            &task_id,
            Some(AcceptanceCriteriaUpdate::Append(vec![
                "post-bounce unapproved drift".into(),
            ])),
            None,
            None,
            None,
            10,
        )
        .unwrap();
    let err = store
        .ingest_bound_worker_report(
            &plan_id,
            &task_id,
            &AgentRef::from_tab("worker"),
            bound_report(authority, "round 1 report"),
            11,
        )
        .unwrap_err();
    assert!(matches!(err, PlanError::ReviewOracleScopeExpansion));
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

    let reentered = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(reentered.status, TaskStatus::InReview);
    assert_eq!(reentered.status_label, None);
    assert_eq!(reentered.review_override, None);
    assert_eq!(reentered.review_oracle_locked_at, Some(12));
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
    assert!(recorded);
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

    // Reverse batch op order (AddMilestone BEFORE SetTaskStatus) produces identical re-entry state.
    fx.store
        .apply_batch(
            &fx.plan_id,
            BatchRequest {
                key: None,
                ops: vec![
                    BatchOp::AddMilestone {
                        client_id: Some("step_0".into()),
                        task: fx.task_id.clone(),
                        kind: "worker_report".into(),
                        text: "re-entered before status op".into(),
                        from: Some(AgentRef::from_tab("orch")),
                        key: None,
                        links: vec![],
                    },
                    BatchOp::SetTaskStatus {
                        client_id: Some("task".into()),
                        task: fx.task_id.clone(),
                        status: "in_review".into(),
                        status_label: None,
                    },
                ],
            },
            17,
        )
        .unwrap();
    let reverse_reentered = fx.store.inspect_task_for_test(&fx.task_id).unwrap().task;
    assert_eq!(reverse_reentered.status, TaskStatus::InReview);
    assert_eq!(reverse_reentered.status_label, None);
    assert_eq!(
        reverse_reentered.execution_attempts[0].continuation.epoch,
        4
    );
    assert_eq!(
        reverse_reentered.execution_attempts[0].continuation.state,
        None
    );
    assert_eq!(
        reverse_reentered.execution_attempts[0].reported_at,
        Some(17)
    );
    assert_eq!(
        reverse_reentered.execution_attempts[0]
            .report
            .as_ref()
            .and_then(|report| report.message.as_deref()),
        Some("re-entered before status op")
    );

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
fn standalone_worker_report_milestone_does_not_clobber_verified_report_or_active_continuation() {
    let (_dir, store, plan_id) = setup();
    let task_id = add_ready_task(&store, &plan_id, "preserve verified report", 2);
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
    store
        .ingest_bound_worker_report(
            &plan_id,
            &task_id,
            &AgentRef::from_tab("worker"),
            bound_report(authority, "verified report"),
            5,
        )
        .unwrap();

    let before_report = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .report
        .clone();
    // Standalone AddMilestone without a SetTaskStatus -> InReview transition must not wipe the report.
    store
        .apply_batch(
            &plan_id,
            BatchRequest {
                key: None,
                ops: vec![BatchOp::AddMilestone {
                    client_id: None,
                    task: task_id.clone(),
                    kind: "worker_report".into(),
                    text: "supplemental note".into(),
                    from: Some(AgentRef::from_tab("orch")),
                    key: None,
                    links: vec![],
                }],
            },
            6,
        )
        .unwrap();
    let after = store.inspect_task_for_test(&task_id).unwrap().task;
    assert_eq!(after.execution_attempts[0].report, before_report);
    assert_eq!(after.execution_attempts[0].reported_at, Some(5));

    // Active awaiting_continuation must also remain untouched by a standalone worker_report milestone.
    store
        .bounce_review(
            &plan_id,
            &task_id,
            "fix defect",
            false,
            false,
            AgentRef::from_tab("orch"),
            7,
        )
        .unwrap();
    let awaiting_before = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .clone();
    store
        .apply_batch(
            &plan_id,
            BatchRequest {
                key: None,
                ops: vec![BatchOp::AddMilestone {
                    client_id: None,
                    task: task_id.clone(),
                    kind: "worker_report".into(),
                    text: "late note during awaiting_continuation".into(),
                    from: Some(AgentRef::from_tab("orch")),
                    key: None,
                    links: vec![],
                }],
            },
            8,
        )
        .unwrap();
    let awaiting_after = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .clone();
    assert_eq!(awaiting_after, awaiting_before);
}

#[test]
fn reentry_never_mutates_retired_attempts() {
    let fx = bound_bounced_fixture();
    fx.store
        .edit_plan_fixture(&fx.plan_id, 9, |plan| {
            let task = plan
                .tasks
                .iter_mut()
                .find(|task| task.id == fx.task_id)
                .unwrap();
            task.execution_attempts[0].retired_at = Some(9);
            Ok(())
        })
        .unwrap();
    let retired_before = fx
        .store
        .inspect_task_for_test(&fx.task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .clone();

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
                        text: "re-entry while prior attempt is retired".into(),
                        from: Some(AgentRef::from_tab("orch")),
                        key: None,
                        links: vec![],
                    },
                ],
            },
            10,
        )
        .unwrap();

    let retired_after = fx
        .store
        .inspect_task_for_test(&fx.task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .clone();
    assert_eq!(
        retired_after, retired_before,
        "re-entry must never mutate a retired attempt"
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

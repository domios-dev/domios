use super::*;
use codeterm_plan::service_plan::heartbeat::is_plan_complete;
use codeterm_plan::service_plan::state::{
    orchestrator_actionable_task_ids, task_projection, TaskPresentation,
};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::plan::{
    ElementCanvas, OrchestratorRef, Plan, Task, TaskLaneMetadata, TaskPriority,
};
pub(crate) use codeterm_service_core::service::plan_reminder_fixture::{popup_reads, read, reads};
use codeterm_types::pty::BootStage;
use std::cell::RefCell;

fn reminder_test_tab() -> (MultiplexerState, String) {
    let (mut mux, tab_id) = MultiplexerState::new();
    mux.set_orchestrator_role(&tab_id).unwrap();
    (mux, tab_id)
}

pub fn plan(id: &str, owner: &str, mode: PlanMode, tasks: Vec<Task>) -> Plan {
    let mut plan = Plan::new(
        "Reminder".into(),
        "/tmp/project".into(),
        OrchestratorRef::from_tab(owner),
    );
    plan.id = id.into();
    plan.control_loop.mode = codeterm_service_core::plan::ControlLoopMode::Heartbeat;
    plan.mode = mode;
    plan.tasks = tasks;
    plan
}

pub(super) fn task(id: &str, status: TaskStatus, tab_id: Option<&str>) -> Task {
    Task {
        files: Default::default(),
        id: id.into(),
        name: id.into(),
        kind: "status_update".into(),
        model: None,
        speed: None,
        model_rationale: None,
        acceptance_criteria: vec![],
        external_refs: vec![],
        test_plan: None,
        qa_plan: None,
        correctness: None,
        status,
        review_stage: Default::default(),
        qa_state: None,
        review_round: 0,
        review_oracle: None,
        review_oracle_locked_at: None,
        owner_amendment_at: None,
        review_evidence: vec![],
        key: None,
        review_override: None,
        review_audit: vec![],
        status_label: None,
        priority: TaskPriority::P2,
        created_at: 0,
        updated_at: 0,
        status_changed_at: 0,
        handle: None,
        tags: vec![],
        section_ids: vec![],
        body: String::new(),
        role_guidance: None,
        executor_role: None,
        competition: None,
        intent: None,
        execution_intent: Default::default(),
        parent_task_id: None,
        depends_on: vec![],
        assigned_tab_id: tab_id.map(str::to_string),
        lane: TaskLaneMetadata::default(),
        taken_by_role: None,
        peer: None,
        group: None,
        canvas: ElementCanvas::default(),
        milestones: vec![],
        execution_attempts: vec![],
        pause_reason: None,
        waiting_for_orchestrator_since: None,
        interruption: Default::default(),
        personality: None,
        personality_provenance: None,
        attachments: vec![],
    }
}

const AGED_NOW_MS: u64 = codeterm_service_core::plan::reconcile::PENDING_UNSTAFFED_STALE_MS + 10;

fn dependency_fixture() -> Plan {
    let mut active = task("dep_active", TaskStatus::InProgress, Some("worker"));
    active.name = "active dependency".into();
    let mut waiting = task("pending_waiting", TaskStatus::Pending, None);
    waiting.depends_on = vec![active.id.clone()];
    waiting.status_changed_at = 1;
    let mut missing = task("pending_missing", TaskStatus::Pending, None);
    missing.depends_on = vec!["dep_missing".into()];
    missing.status_changed_at = 1;
    let mut actionable = task("pending_free", TaskStatus::Pending, None);
    actionable.name = "orphan work".into();
    actionable.status_changed_at = 1;
    plan(
        "dependency-reminder",
        "orch",
        PlanMode::Execution,
        vec![active, waiting, missing, actionable],
    )
}

fn fixture_task<'a>(plan: &'a Plan, id: &str) -> &'a Task {
    plan.tasks.iter().find(|task| task.id == id).unwrap()
}

fn is_aged(plan: &Plan, id: &str) -> bool {
    codeterm_service_core::plan::reconcile::aged_open_tasks(plan, AGED_NOW_MS)
        .iter()
        .any(|item| item.task_id == id)
}

fn has_stale_unstaffed_drift(plan: &Plan, id: &str) -> bool {
    codeterm_service_core::plan::reconcile::detect_plan_drift(
        plan,
        &codeterm_service_core::plan::reconcile::ReconcileConfig::new(AGED_NOW_MS),
        |_| codeterm_service_core::plan::reconcile::TabProbe::default(),
    )
    .iter()
    .any(|item| {
        item.task_id == id
            && item.kind == codeterm_service_core::plan::reconcile::DriftKind::StalePendingUnstaffed
    })
}

fn reminder_key(plan: &Plan) -> String {
    plan_reminder_state_key(&crate::hierarchy::plan_reminder_nudge::tests::read(plan))
}

#[test]
fn dependency_waiting_pending_is_not_stale_unstaffed_or_aged() {
    let plan = dependency_fixture();
    let waiting = fixture_task(&plan, "pending_waiting");
    let projection = task_projection(&plan, waiting);
    assert_eq!(
        projection.presentation,
        TaskPresentation::WaitingOnDependencies
    );
    assert_eq!(projection.dependency_waits.len(), 1);
    assert_eq!(projection.dependency_waits[0].task_id, "dep_active");
    assert_eq!(
        projection.dependency_waits[0].status,
        Some(TaskStatus::InProgress)
    );

    assert!(!is_aged(&plan, &waiting.id));
    assert!(!has_stale_unstaffed_drift(&plan, &waiting.id));
}

#[test]
fn missing_dependency_remains_waiting_and_is_not_stale_actionable() {
    let plan = dependency_fixture();
    let missing = fixture_task(&plan, "pending_missing");
    let projection = task_projection(&plan, missing);
    assert_eq!(
        projection.presentation,
        TaskPresentation::WaitingOnDependencies
    );
    assert_eq!(projection.dependency_waits.len(), 1);
    assert_eq!(projection.dependency_waits[0].task_id, "dep_missing");
    assert!(projection.dependency_waits[0].missing);
    assert_eq!(projection.dependency_waits[0].status, None);

    assert!(!is_aged(&plan, &missing.id));
    assert!(!has_stale_unstaffed_drift(&plan, &missing.id));
    let waiting_key = reminder_key(&plan);
    let mut dependency_free = plan.clone();
    dependency_free
        .tasks
        .iter_mut()
        .find(|task| task.id == missing.id)
        .unwrap()
        .depends_on
        .clear();
    assert_ne!(waiting_key, reminder_key(&dependency_free));
}

#[test]
fn dependency_waiting_pending_is_not_dispatched() {
    let plan = dependency_fixture();
    let live_tabs = std::collections::HashSet::from(["worker".to_string()]);
    let snapshot = codeterm_plan::service_plan::state::build_plan_state_snapshot(
        &plan,
        codeterm_service_core::plan::coverage::CoverageReport {
            plan_covered_fraction: 0.0,
            sections: vec![],
            gaps: vec![],
            unlinked_count: 0,
            unlinked_tasks: vec![],
        },
        vec![],
        vec![],
        vec![],
        &live_tabs,
        None,
        AGED_NOW_MS,
    );

    assert!(snapshot.next_actions.iter().all(|action| {
        !matches!(
            action.kind,
            codeterm_plan::service_plan::next_actions::NextActionKind::Continue
        ) && !(action.kind == codeterm_plan::service_plan::next_actions::NextActionKind::Dispatch
            && matches!(
                action.task_id.as_deref(),
                Some("pending_waiting" | "pending_missing")
            ))
    }));
}

#[test]
fn dependency_free_aged_pending_remains_stale_unstaffed() {
    let plan = dependency_fixture();
    let actionable = fixture_task(&plan, "pending_free");
    assert_eq!(
        task_projection(&plan, actionable).presentation,
        TaskPresentation::ActionablePending
    );
    assert!(is_aged(&plan, &actionable.id));
    assert!(has_stale_unstaffed_drift(&plan, &actionable.id));
}

#[test]
fn dependency_completion_changes_reminder_state_key_without_status_change() {
    let mut plan = dependency_fixture();
    let before = reminder_key(&plan);
    assert_eq!(before, reminder_key(&plan));

    plan.tasks
        .iter_mut()
        .find(|task| task.id == "dep_active")
        .unwrap()
        .status = TaskStatus::Done;
    let waiting = fixture_task(&plan, "pending_waiting");
    assert_eq!(waiting.status, TaskStatus::Pending);
    assert_eq!(
        task_projection(&plan, waiting).presentation,
        TaskPresentation::ActionablePending
    );
    let after = reminder_key(&plan);
    assert_ne!(before, after);
    assert_eq!(after, reminder_key(&plan));
}

fn owner_plan(tab_id: &str) -> Plan {
    plan(
        "plan-reminder-test",
        tab_id,
        PlanMode::Execution,
        vec![task("open", TaskStatus::Pending, None)],
    )
}

#[test]
fn reminder_state_key_ignores_bookkeeping_timestamp_changes() {
    let mut plan = owner_plan("orch");
    let before =
        plan_reminder_state_key(&crate::hierarchy::plan_reminder_nudge::tests::read(&plan));
    plan.updated_at = 999_999;
    let after = plan_reminder_state_key(&crate::hierarchy::plan_reminder_nudge::tests::read(&plan));

    assert_eq!(before, after);
}

#[test]
fn reminder_role_only_shell_records_failure_without_pty_write_or_nudge() {
    let (mux, tab_id) = reminder_test_tab();
    let counter = codeterm_service_core::service::plan::reminders::TurnCounter::new();
    let writes = RefCell::new(Vec::new());
    let plans = vec![owner_plan(&tab_id)];
    assert!(!counter.time_nudge_due(&tab_id, 90, 10));

    let ports = FakePorts::new(
        |id: &str| {
            codeterm_service_core::service::plan_reconcile::tab_has_live_agent(
                mux.get_tab(id).unwrap(),
            )
        },
        |id: &str, _: &PlanReminderTarget, _| {
            writes.borrow_mut().push(id.to_string());
            Ok(true)
        },
    );
    send_due_plan_time_reminders_via(
        &crate::hierarchy::plan_reminder_nudge::tests::reads(&plans),
        &counter,
        100,
        10,
        &ports,
    );

    let telemetry = counter.time_reminder_telemetry(&tab_id);
    assert!(writes.borrow().is_empty());
    assert_eq!(*ports.lost.borrow(), vec![tab_id.clone()]);
    assert!(telemetry.last_due.is_some());
    assert!(telemetry.last_delivery.is_none());
    assert!(telemetry
        .delivery_failure_retry_reason
        .as_deref()
        .is_some_and(|reason| reason.contains("verified live agent session")));
    assert!(counter.time_nudge_due(&tab_id, 100, 10));
}

#[test]
fn scheduler_gates_each_owner_tick_and_marks_only_delivered_wakes() {
    let (mut mux, tab_id) = reminder_test_tab();
    let counter = codeterm_service_core::service::plan::reminders::TurnCounter::new();
    let plans = vec![owner_plan(&tab_id)];
    let interval =
        codeterm_types::config::schema::OrchestrationConfig::default().nudge_interval_secs;
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("test-provider".into());
        tab.agent_session_id = Some("session-1".into());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.reported_session_binding_nonce = Some("nonce-1".into());
        tab.pty_id = Some("recording-pty".into());
        tab.chat_view = true;
        tab.boot_stage = Some(BootStage::AgentReady);
    }
    let writes = RefCell::new(Vec::new());
    let gate = codeterm_service_core::service::heartbeat_gate::Gate::default();
    assert!(!counter.time_nudge_due(&tab_id, 0, interval));

    for (now, expected_deliveries) in [(interval - 1, 0), (interval, 1), (interval, 1)] {
        send_due_plan_time_reminders_with(&plans, &counter, now, interval, |id, _, _| {
            assert!(
                codeterm_service_core::service::plan_reconcile::tab_has_live_agent(
                    mux.get_tab(id).unwrap()
                )
            );
            let mut snapshot = codeterm_service_core::service::heartbeat_gate::Snapshot::default();
            if now >= interval {
                snapshot
                    .delta
                    .insert("task:fixture".into(), "opaque evidence".into());
            }
            let decision = gate.decide(id, &snapshot, now).unwrap();
            if decision.wake {
                writes.borrow_mut().push(id.to_string());
                gate.delivered(id, &snapshot, &decision, now);
            }
            Ok(decision.wake)
        });
        assert_eq!(writes.borrow().len(), expected_deliveries);
    }

    let telemetry = counter.time_reminder_telemetry(&tab_id);
    assert_eq!(writes.borrow().len(), 1);
    assert!(telemetry.last_delivery.is_some());
    assert!(telemetry.delivery_failure_retry_reason.is_none());
}

#[test]
fn time_targets_include_execution_owner_and_worker() {
    let plans = vec![plan(
        "pl_1",
        "orch",
        PlanMode::Execution,
        vec![task("task_1", TaskStatus::Pending, Some("worker"))],
    )];

    assert_eq!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&plans)),
        vec![
            TimedPlanReminderTarget {
                tab_id: "orch".into(),
                target: PlanReminderTarget::Owner {
                    plan_id: "pl_1".into()
                }
            },
            TimedPlanReminderTarget {
                tab_id: "worker".into(),
                target: PlanReminderTarget::Worker
            }
        ]
    );
}

#[test]
fn time_targets_skip_planning_and_terminal_work() {
    let plans = vec![
        plan(
            "pl_planning",
            "orch",
            PlanMode::Planning,
            vec![task("task_1", TaskStatus::Pending, Some("worker"))],
        ),
        plan(
            "pl_done",
            "done-orch",
            PlanMode::Execution,
            vec![task("task_2", TaskStatus::Done, Some("done-worker"))],
        ),
        plan(
            "pl_cancelled",
            "cancelled-orch",
            PlanMode::Execution,
            vec![task(
                "task_3",
                TaskStatus::Cancelled,
                Some("cancelled-worker"),
            )],
        ),
    ];

    assert!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&plans))
            .is_empty()
    );
}

#[test]
fn time_targets_preserve_pause_completion_and_closure_suppression() {
    let mut paused = plan(
        "pl_paused",
        "paused-owner",
        PlanMode::Execution,
        vec![task("open", TaskStatus::Pending, Some("paused-worker"))],
    );
    paused.mode = PlanMode::Paused;

    let paused_task = plan(
        "pl_paused_task",
        "paused-task-owner",
        PlanMode::Execution,
        vec![task("paused", TaskStatus::Paused, Some("paused-worker"))],
    );

    let mut archived = plan(
        "pl_closed",
        "closed-owner",
        PlanMode::Execution,
        vec![task("open", TaskStatus::Pending, Some("closed-worker"))],
    );
    archived.status = PlanStatus::Archived;

    let no_open_tasks = plan(
        "pl_complete",
        "complete-owner",
        PlanMode::Execution,
        vec![task("done", TaskStatus::Done, Some("done-worker"))],
    );

    assert!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            paused,
            paused_task,
            archived,
            no_open_tasks
        ]))
        .is_empty()
    );
}

#[test]
fn all_paused_backlog_stays_active_without_reminders_until_new_work_arrives() {
    let mut backlog = plan(
        "pl_backlog",
        "backlog-owner",
        PlanMode::Execution,
        vec![
            task("paused-1", TaskStatus::Paused, Some("worker-1")),
            task("paused-2", TaskStatus::Paused, Some("worker-2")),
            task("paused-3", TaskStatus::Paused, None),
            task("paused-4", TaskStatus::Paused, Some("worker-4")),
        ],
    );

    assert_eq!(backlog.status, PlanStatus::Active);
    assert_eq!(backlog.mode, PlanMode::Execution);
    assert!(!is_plan_complete(&backlog));
    assert!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            backlog.clone()
        ]))
        .is_empty()
    );

    backlog
        .tasks
        .push(task("new-work", TaskStatus::Pending, None));

    assert_eq!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            backlog
        ])),
        vec![TimedPlanReminderTarget {
            tab_id: "backlog-owner".into(),
            target: PlanReminderTarget::Owner {
                plan_id: "pl_backlog".into(),
            },
        }]
    );
}

#[test]
fn time_targets_prioritize_owner_over_worker_for_same_tab() {
    let plans = vec![plan(
        "pl_1",
        "orch",
        PlanMode::Execution,
        vec![task("task_1", TaskStatus::Pending, Some("orch"))],
    )];

    assert_eq!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&plans)),
        vec![TimedPlanReminderTarget {
            tab_id: "orch".into(),
            target: PlanReminderTarget::Owner {
                plan_id: "pl_1".into()
            }
        }]
    );
}

#[test]
fn time_targets_follow_reseeded_owner_tab() {
    let mut reseeded = plan(
        "pl_1",
        "stale-owner",
        PlanMode::Execution,
        vec![task("task_1", TaskStatus::InReview, None)],
    );
    reseeded.owner = OrchestratorRef::from_tab("live-owner");

    assert_eq!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            reseeded
        ])),
        vec![TimedPlanReminderTarget {
            tab_id: "live-owner".into(),
            target: PlanReminderTarget::Owner {
                plan_id: "pl_1".into()
            }
        }]
    );
}

#[test]
fn time_targets_workers_for_open_and_blocked_statuses() {
    let plans = vec![plan(
        "pl_1",
        "orch",
        PlanMode::Execution,
        vec![
            task("pending", TaskStatus::Pending, Some("p1")),
            task("working", TaskStatus::InProgress, Some("p2")),
            task("blocked", TaskStatus::Blocked, Some("p3")),
            task("review", TaskStatus::InReview, Some("p4")),
        ],
    )];
    let targets =
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&plans));

    assert!(targets.iter().any(|target| target.tab_id == "p1"));
    assert!(targets.iter().any(|target| target.tab_id == "p2"));
    assert!(targets.iter().any(|target| target.tab_id == "p3"));
    assert!(!targets.iter().any(|target| target.tab_id == "p4"));
}

#[test]
fn timed_targets_silent_for_all_done_and_complete_mode_plans() {
    // Execution plan where all tasks are Done — no nudges for owner or workers.
    let all_done = plan(
        "pl_done",
        "orch-done",
        PlanMode::Execution,
        vec![
            task("t1", TaskStatus::Done, Some("w1")),
            task("t2", TaskStatus::Done, Some("w2")),
            task("t3", TaskStatus::Cancelled, Some("w3")),
        ],
    );
    // Complete mode plan with open-looking task — still silent.
    let mut complete_mode = plan(
        "pl_complete",
        "orch-complete",
        PlanMode::Execution,
        vec![task("t4", TaskStatus::Done, None)],
    );
    complete_mode.mode = PlanMode::Complete;

    let targets =
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            all_done,
            complete_mode,
        ]));
    assert!(
        targets.is_empty(),
        "complete plans must produce zero timed reminder targets: {targets:?}"
    );
}

#[test]
fn timed_targets_fire_for_in_review_open_work() {
    // InReview is open work: plan is NOT complete, owner should be nudged.
    let plans = vec![plan(
        "pl_review",
        "orch-review",
        PlanMode::Execution,
        vec![
            task("t_done", TaskStatus::Done, None),
            task("t_review", TaskStatus::InReview, Some("worker-review")),
        ],
    )];
    let targets =
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&plans));
    assert!(
        targets.iter().any(|t| t.tab_id == "orch-review"),
        "in_review open work must keep plan non-complete and owner nudge-eligible"
    );
}

fn owner_target(plan: &Plan) -> bool {
    timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(
        std::slice::from_ref(plan),
    ))
    .iter()
    .any(|target| {
        target.target
            == PlanReminderTarget::Owner {
                plan_id: plan.id.clone(),
            }
    })
}

fn held_dependency_plan() -> Plan {
    let mut held = task("dep_held", TaskStatus::Paused, None);
    held.pause_reason = Some("gate:g_1: owner decision".into());
    let mut waiting = task(
        "pending_waiting",
        TaskStatus::Pending,
        Some("waiting-worker"),
    );
    waiting.depends_on = vec![held.id.clone()];
    plan("pl_wait", "orch", PlanMode::Execution, vec![held, waiting])
}

#[test]
fn plan_reminder_dependency_wait_alone_still_scans_owner_health() {
    let plan = held_dependency_plan();
    assert!(!is_plan_complete(&plan));
    assert!(plan
        .tasks
        .iter()
        .any(|task| task.status.counts_as_open_work()));
    assert_eq!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            plan
        ]))
        .len(),
        1
    );
}

#[test]
fn plan_reminder_dependency_wait_keeps_actionable_statuses_nudged() {
    for status in [
        TaskStatus::Pending,
        TaskStatus::InProgress,
        TaskStatus::Blocked,
    ] {
        let mut plan = held_dependency_plan();
        plan.tasks.push(task("task_ready", status.clone(), None));
        assert!(owner_target(&plan), "{status:?} must keep the owner nudged");
        let text = codeterm_service_core::service::plan::reminders::orchestrator_nudge_text(&plan);
        assert!(text.contains("task_ready"), "{status:?} task must be named");
        assert!(!text.contains("pending_waiting"));
        assert!(!text.contains("dep_held"));
        assert!(!text.contains("{actionable}"));
    }
}

#[test]
fn plan_reminder_dependency_wait_on_missing_task_stays_actionable() {
    let mut orphan = task("pending_orphan", TaskStatus::Pending, None);
    orphan.depends_on = vec!["task_gone".into()];
    let plan = plan("pl_missing", "orch", PlanMode::Execution, vec![orphan]);
    assert!(owner_target(&plan));
    assert!(
        codeterm_service_core::service::plan::reminders::orchestrator_nudge_text(&plan)
            .contains("pending_orphan")
    );
}

#[test]
fn plan_reminder_dependency_wait_skips_the_waiting_worker_only() {
    let mut plan = held_dependency_plan();
    plan.tasks.push(task(
        "task_ready",
        TaskStatus::InProgress,
        Some("live-worker"),
    ));
    let targets =
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            plan,
        ]));
    assert!(targets.iter().any(|target| target.tab_id == "live-worker"));
    assert!(!targets
        .iter()
        .any(|target| target.tab_id == "waiting-worker"));
}

#[test]
fn plan_reminder_dependency_wait_becomes_actionable_when_the_dependency_lands() {
    let mut plan = held_dependency_plan();
    plan.tasks[0].status = TaskStatus::Done;
    assert!(owner_target(&plan));
    let text = codeterm_service_core::service::plan::reminders::orchestrator_nudge_text(&plan);
    assert!(text.contains("pending_waiting"));
    assert!(!text.contains("dep_held"));
}

#[test]
fn blocked_notices_group_shared_blockers_and_propose_full_plan_pause() {
    let mut first = task("task_a", TaskStatus::Blocked, None);
    first.pause_reason = Some("shared machine hold".into());
    let mut second = task("task_b", TaskStatus::Blocked, None);
    second.pause_reason = Some("shared machine hold".into());
    let shared_plan = plan("blocked", "orch", PlanMode::Execution, vec![first, second]);
    let notices = super::blocked_notices(
        &crate::hierarchy::plan_reminder_nudge::tests::read(&shared_plan),
        &Scope::default(),
        &Snapshot::default(),
    )
    .unwrap();

    assert_eq!(notices.len(), 1);
    assert_eq!(
        notices[0].task_ids,
        vec!["task_a".to_string(), "task_b".to_string()]
    );
    assert!(notices[0].pause_plan);

    let worker_scope = Scope {
        kind: ReminderKind::Worker,
        task_id: Some("task_a".into()),
        ..Scope::default()
    };
    let notices = super::blocked_notices(
        &crate::hierarchy::plan_reminder_nudge::tests::read(&shared_plan),
        &worker_scope,
        &Snapshot::default(),
    )
    .unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(
        notices[0].task_ids,
        vec!["task_a".to_string(), "task_b".to_string()]
    );
    assert!(notices[0].pause_plan);

    let mut first = task("task_a", TaskStatus::Blocked, None);
    first.pause_reason = Some("shared machine hold".into());
    let mut second = task("task_b", TaskStatus::Blocked, None);
    second.pause_reason = Some("different machine hold".into());
    let distinct_plan = plan(
        "blocked-distinct",
        "orch",
        PlanMode::Execution,
        vec![first, second],
    );
    let notices = super::blocked_notices(
        &crate::hierarchy::plan_reminder_nudge::tests::read(&distinct_plan),
        &Scope::default(),
        &Snapshot::default(),
    )
    .unwrap();
    assert_eq!(notices.len(), 2);
    assert!(notices.iter().all(|notice| !notice.pause_plan));
}

#[test]
fn plan_reminder_suppression_does_not_acknowledge_delivery() {
    let counter = codeterm_service_core::service::plan::reminders::TurnCounter::new();
    let plans = vec![owner_plan("orch")];
    assert!(!counter.time_nudge_due("orch", 10, 10));
    send_due_plan_time_reminders_with(&plans, &counter, 20, 10, |_, _, _| Ok(false));
    assert_eq!(counter.time_reminder_telemetry("orch").last_delivery, None);
    assert!(counter.time_nudge_due("orch", 21, 10));
}

#[test]
fn review_hold_note_skips_stale_review_and_actionable_projection() {
    let mut held = task("held", TaskStatus::InReview, None);
    held.status_changed_at = 1;
    held.review_evidence
        .push(codeterm_service_core::plan::ReviewEvidence {
            id: "hold".into(),
            from: codeterm_service_core::plan::AgentRef::default(),
            verdict: codeterm_service_core::plan::ReviewVerdict::Hold,
            note: "fixture hold note".into(),
            at: 2,
            changed_executable_surfaces: false,
            distinct_oracle: false,
        });
    let plan = plan("review-held", "orch", PlanMode::Execution, vec![held]);
    let drift = codeterm_service_core::plan::reconcile::detect_plan_drift(
        &plan,
        &codeterm_service_core::plan::reconcile::ReconcileConfig::new(AGED_NOW_MS),
        |_| Default::default(),
    );
    assert!(!drift
        .iter()
        .any(|d| d.kind == codeterm_service_core::plan::reconcile::DriftKind::StaleInReview));
    assert!(orchestrator_actionable_task_ids(&plan).is_empty());
}

#[test]
fn plan_reminder_owner_with_two_plans_waits_for_interval() {
    let plans = [
        plan(
            "plan-a",
            "owner",
            PlanMode::Execution,
            vec![task("task-a", TaskStatus::InReview, None)],
        ),
        plan(
            "plan-b",
            "owner",
            PlanMode::Execution,
            vec![task("task-b", TaskStatus::InReview, None)],
        ),
    ];
    let counter = codeterm_service_core::service::plan::reminders::TurnCounter::new();
    let considered = RefCell::new(Vec::new());
    send_due_plan_time_reminders_with(&plans, &counter, 1, 1800, |_, target, _| {
        if let PlanReminderTarget::Owner { plan_id } = target {
            considered.borrow_mut().push(plan_id.clone());
        }
        Ok(false)
    });
    assert!(considered.borrow().is_empty());
}

#[test]
fn project_for_tab_reads_the_scheduler_targets() {
    use codeterm_service_core::service::heartbeat_gate::{delivery_tick, TickFact};

    let owner_plan = plan(
        "pl",
        "owner-tab",
        PlanMode::Execution,
        vec![
            task("task_a", TaskStatus::InProgress, Some("worker-tab")),
            task("task_b", TaskStatus::Pending, Some("worker-tab")),
            task("task_c", TaskStatus::InProgress, Some("owner-tab")),
        ],
    );
    let owner_tick = delivery_tick(
        "owner-tab",
        "pl",
        50,
        TickFact::Accepted {
            decided_by: "adapter".into(),
        },
    );
    let other_plan_tick = delivery_tick("owner-tab", "other", 51, TickFact::NotDue);
    let worker_tick = delivery_tick("worker-tab", "", 52, TickFact::NotDue);
    let ticks = [owner_tick, other_plan_tick, worker_tick];

    let owners = codeterm_service_core::service::plan_reminder_projection::project_for_tab(
        &crate::hierarchy::plan_reminder_nudge::tests::popup_reads(
            &[owner_plan.clone()],
            "owner-tab",
        ),
        "owner-tab",
        60,
        100,
        Some(40),
        &ticks,
        true,
    );
    assert_eq!(owners.len(), 1);
    assert_eq!(owners[0].id, "system:heartbeat:pl:owner-tab");
    assert_eq!(owners[0].cadence_ms, 60_000);
    assert_eq!(owners[0].next_due_ms, 100_000);
    assert!(owners[0].text.is_empty());
    assert!(owners[0].reason.contains("task_a"));
    assert!(owners[0].reason.contains("task_c"));
    assert!(!owners[0].reason.contains("task_b"));
    assert_eq!(owners[0].ticks.len(), 1);
    assert_eq!(owners[0].ticks[0].at_ms, 50_000);
    assert_eq!(owners[0].ticks[0].outcome, "sent");
    assert_eq!(owners[0].ticks[0].spinal_verdict, "processed");
    assert_eq!(owners[0].ticks[0].spinal_reason, "delivered");

    let workers = codeterm_service_core::service::plan_reminder_projection::project_for_tab(
        &crate::hierarchy::plan_reminder_nudge::tests::popup_reads(
            &[owner_plan.clone()],
            "worker-tab",
        ),
        "worker-tab",
        60,
        100,
        None,
        &ticks,
        true,
    );
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0].id, "system:heartbeat:worker:worker-tab");
    assert!(workers[0].text.is_empty());
    assert_eq!(workers[0].next_due_ms, 160_000);
    assert!(workers[0].reason.contains("task_a"));
    assert!(!workers[0].reason.contains("task_b"));
    assert!(!workers[0].reason.contains("task_c"));
    assert_eq!(workers[0].ticks.len(), 1);
    assert_eq!(workers[0].ticks[0].at_ms, 52_000);
    assert_eq!(workers[0].ticks[0].outcome, "skipped");
    assert_eq!(workers[0].ticks[0].spinal_reason, "not_due");

    assert!(
        codeterm_service_core::service::plan_reminder_projection::project_for_tab(
            &crate::hierarchy::plan_reminder_nudge::tests::popup_reads(
                &[owner_plan.clone()],
                "owner-tab"
            ),
            "owner-tab",
            60,
            100,
            None,
            &ticks,
            false,
        )
        .is_empty()
    );
    assert!(
        codeterm_service_core::service::plan_reminder_projection::project_for_tab(
            &crate::hierarchy::plan_reminder_nudge::tests::popup_reads(&[owner_plan], "owner-tab"),
            "owner-tab",
            0,
            100,
            None,
            &[],
            true
        )
        .is_empty()
    );
    assert!(
        codeterm_service_core::service::plan_reminder_projection::project_for_tab(
            &crate::hierarchy::plan_reminder_nudge::tests::popup_reads(&[], ""),
            "",
            60,
            100,
            None,
            &[],
            true
        )
        .is_empty()
    );
}

struct FakePorts<L, D> {
    live: L,
    deliver: D,
    lost: RefCell<Vec<String>>,
}

impl<L, D> FakePorts<L, D>
where
    L: Fn(&str) -> bool,
    D: Fn(&str, &PlanReminderTarget, NudgeKind) -> Result<bool, String>,
{
    fn new(live: L, deliver: D) -> Self {
        Self {
            live,
            deliver,
            lost: RefCell::new(Vec::new()),
        }
    }
}

impl<L, D> TimeReminderPorts for FakePorts<L, D>
where
    L: Fn(&str) -> bool,
    D: Fn(&str, &PlanReminderTarget, NudgeKind) -> Result<bool, String>,
{
    fn agent_live(&self, tab_id: &str) -> bool {
        (self.live)(tab_id)
    }

    fn deliver(
        &self,
        tab_id: &str,
        target: &PlanReminderTarget,
        kind: NudgeKind,
    ) -> Result<bool, String> {
        (self.deliver)(tab_id, target, kind)
    }

    fn note(&self, _: &str, _: &PlanReminderTarget, _: TickFact) {}

    fn agent_lost(&self, tab_id: &str, _: &PlanReminderTarget) {
        self.lost.borrow_mut().push(tab_id.to_string());
    }
}

fn send_due_plan_time_reminders_with(
    plans: &[Plan],
    counter: &TurnCounter,
    now: u64,
    interval_secs: u64,
    deliver: impl Fn(&str, &PlanReminderTarget, NudgeKind) -> Result<bool, String>,
) {
    let ports = FakePorts::new(|_: &str| true, deliver);
    send_due_plan_time_reminders_via(
        &crate::hierarchy::plan_reminder_nudge::tests::reads(plans),
        counter,
        now,
        interval_secs,
        &ports,
    );
}

#[test]
fn dead_worker_is_reported_once_then_skipped_until_a_session_binds_again() {
    let counter = TurnCounter::new();
    let plans = vec![plan(
        "plan-dead-worker",
        "orch",
        PlanMode::Execution,
        vec![task("work", TaskStatus::InProgress, Some("worker"))],
    )];
    let live = std::cell::Cell::new(false);
    let deliveries = RefCell::new(Vec::new());
    let ports = FakePorts::new(
        |tab: &str| tab != "worker" || live.get(),
        |tab: &str, _: &PlanReminderTarget, _| {
            deliveries.borrow_mut().push(tab.to_string());
            Ok(true)
        },
    );
    let plans = reads(&plans);
    send_due_plan_time_reminders_via(&plans, &counter, 0, 10, &ports);

    for now in (10..10_000).step_by(10) {
        send_due_plan_time_reminders_via(&plans, &counter, now, 10, &ports);
    }
    let worker_deliveries = || {
        deliveries
            .borrow()
            .iter()
            .filter(|tab| tab.as_str() == "worker")
            .count()
    };
    assert_eq!(worker_deliveries(), 0);
    assert_eq!(*ports.lost.borrow(), vec!["worker".to_string()]);

    live.set(true);
    send_due_plan_time_reminders_via(&plans, &counter, 10_000, 10, &ports);
    assert_eq!(worker_deliveries(), 1);
    assert_eq!(ports.lost.borrow().len(), 1);
}

#[test]
fn plan_events_cannot_advance_owner_heartbeat_deadline() {
    let counter = TurnCounter::new();
    let mut plans = vec![owner_plan("orch")];
    assert!(!counter.time_nudge_due("orch", 0, 2700));
    let deliveries = RefCell::new(Vec::new());
    for now in [60, 120, 180, 2699, 2700, 2701, 2800, 5399, 5400] {
        plans[0].tasks[0].status_label = Some(format!("event-{now}"));
        send_due_plan_time_reminders_with(&plans, &counter, now, 2700, |_, _, _| {
            deliveries.borrow_mut().push(now);
            Ok(true)
        });
    }
    assert_eq!(*deliveries.borrow(), vec![2700, 5400]);
}

#[test]
fn heartbeat_owner_interval_drives_delivery_and_delayed_projection() {
    let mut plan = plan(
        "pl",
        "owner-tab",
        PlanMode::Execution,
        vec![task("task", TaskStatus::InProgress, Some("worker-tab"))],
    );
    plan.control_loop.mode = codeterm_types::plan::ControlLoopMode::Heartbeat;
    plan.control_loop.heartbeat_interval_secs = Some(900);
    let plans = [plan];
    let counter = TurnCounter::new();
    counter.mark_time_nudged("owner-tab", 100);
    let interval = effective_interval(
        &crate::hierarchy::plan_reminder_nudge::tests::reads(&plans),
        &PlanReminderTarget::Owner {
            plan_id: "pl".into(),
        },
        2700,
    );
    assert!(!counter.time_nudge_due("owner-tab", 999, interval));
    assert!(counter.time_nudge_due("owner-tab", 1000, interval));
    let projected = project_for_tab(
        &crate::hierarchy::plan_reminder_nudge::tests::popup_reads(&plans, "owner-tab"),
        "owner-tab",
        2700,
        500,
        Some(100),
        &[],
        true,
    );
    assert_eq!(projected[0].cadence_ms, 900_000);
    assert_eq!(projected[0].next_due_ms, 1_000_000);
    assert_eq!(
        effective_interval(
            &crate::hierarchy::plan_reminder_nudge::tests::reads(&plans),
            &PlanReminderTarget::Worker,
            2700
        ),
        2700
    );
}

#[test]
fn owner_off_removes_team_owner_and_worker_system_reminders() {
    let mut plan = plan(
        "off-team",
        "owner",
        PlanMode::Execution,
        vec![task("work", TaskStatus::InProgress, Some("worker"))],
    );
    assert_eq!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            plan.clone()
        ]))
        .len(),
        2
    );
    plan.control_loop.mode = codeterm_service_core::plan::ControlLoopMode::Off;
    plan.control_loop.fallback_reason =
        Some(codeterm_service_core::plan::CuratorFailure::LaunchFailed);
    assert!(
        timed_plan_reminder_targets(&crate::hierarchy::plan_reminder_nudge::tests::reads(&[
            plan
        ]))
        .is_empty()
    );
}

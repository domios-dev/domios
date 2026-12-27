use super::{bound_report_store, mark_bound_task_in_progress, worker_report};
use crate::plan::{AgentRef, TaskStatus};
use crate::service_plan::NewTask;
use codeterm_types::agent::ReportStatus;

#[test]
fn partial_report_with_sha_marks_waiting_and_orchestrator_reply_clears_it() {
    let (_dir, store, plan_id, task_id) = bound_report_store();
    mark_bound_task_in_progress(&store, &plan_id, &task_id);

    // Partial report without SHA does not set waiting mark.
    store
        .ingest_bound_worker_report(
            &plan_id,
            &task_id,
            &AgentRef::from_tab("worker"),
            worker_report(ReportStatus::Partial, None),
            10_000,
        )
        .unwrap();
    let task = &store.get(&plan_id).unwrap().tasks[0];
    assert_eq!(task.status, TaskStatus::InProgress);
    assert_eq!(task.waiting_for_orchestrator_since, None);

    // Partial report with SHA sets waiting mark and keeps status in_progress.
    store
        .ingest_bound_worker_report(
            &plan_id,
            &task_id,
            &AgentRef::from_tab("worker"),
            worker_report(ReportStatus::Partial, Some("1e3e6cbe39")),
            60_000,
        )
        .unwrap();
    let task = &store.get(&plan_id).unwrap().tasks[0];
    assert_eq!(task.status, TaskStatus::InProgress);
    assert_eq!(task.waiting_for_orchestrator_since, Some(60_000));

    // Board summary projects waiting_for_orchestrator_since.
    let board = store
        .task_board_page(&plan_id, Some("in_progress"), 20, None)
        .unwrap();
    assert_eq!(
        board["column"]["items"][0]["waiting_for_orchestrator_since"].as_u64(),
        Some(60_000)
    );

    // Second partial report preserves earliest waiting timestamp.
    store
        .ingest_bound_worker_report(
            &plan_id,
            &task_id,
            &AgentRef::from_tab("worker"),
            worker_report(ReportStatus::Partial, Some("ca2155dfab")),
            120_000,
        )
        .unwrap();
    assert_eq!(
        store.get(&plan_id).unwrap().tasks[0].waiting_for_orchestrator_since,
        Some(60_000)
    );

    // Orchestrator reply clears the waiting mark.
    assert!(store
        .clear_task_waiting_for_orchestrator(&plan_id, &task_id, "worker", 180_000)
        .unwrap());
    assert_eq!(
        store.get(&plan_id).unwrap().tasks[0].waiting_for_orchestrator_since,
        None
    );
}

#[test]
fn refused_report_mark_appears_in_owner_reminder_with_count_and_oldest_age() {
    let (_dir, store, plan_id, task_a) = bound_report_store();
    mark_bound_task_in_progress(&store, &plan_id, &task_a);

    let task_b = store
        .add_task(
            &plan_id,
            NewTask {
                name: "second bound task".into(),
                kind: "implement".into(),
                acceptance_criteria: vec!["works".into()],
                test_plan: Some("cargo test -p codeterm-plan worker_report".into()),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .assign_task(&plan_id, &task_b, "worker-b", None, 3)
        .unwrap();
    mark_bound_task_in_progress(&store, &plan_id, &task_b);

    let t0 = 1_000_000u64;
    // Task A waited 40 minutes; Task B waited 10 minutes.
    assert!(store
        .mark_task_waiting_for_orchestrator(&plan_id, &task_a, "worker", t0)
        .unwrap());
    assert!(store
        .mark_task_waiting_for_orchestrator(&plan_id, &task_b, "worker-b", t0 + 30 * 60_000)
        .unwrap());

    let now = t0 + 40 * 60_000;
    let notice = store.curator_notice_projection(&plan_id, now).unwrap();
    assert!(
        notice.body.contains("waiting for you: 2, oldest 40 min"),
        "expected waiting summary in owner reminder, got:\n{}",
        notice.body
    );

    // Clearing both removes the line.
    assert!(store
        .clear_task_waiting_for_orchestrator(&plan_id, &task_a, "worker", now + 1)
        .unwrap());
    assert!(store
        .clear_task_waiting_for_orchestrator(&plan_id, &task_b, "worker-b", now + 2)
        .unwrap());
    let notice_after = store.curator_notice_projection(&plan_id, now + 3).unwrap();
    assert!(
        !notice_after.body.contains("waiting for you:"),
        "expected no waiting summary after clearing, got:\n{}",
        notice_after.body
    );
}

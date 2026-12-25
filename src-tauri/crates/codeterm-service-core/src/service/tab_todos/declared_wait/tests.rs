use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{AgentRole, TaskBinding};
use crate::service::test_fixture::{RecordedAgentDeliveries, ServiceFixture};
use codeterm_types::agent::{TabTodoCounters, TabTodoItem, TabTodoItemEvent};
use serde_json::json;

fn item(
    id: &str,
    position: u8,
    state: TabTodoState,
    reason: Option<&str>,
    blocked_at: Option<u64>,
) -> TabTodoItem {
    TabTodoItem {
        id: id.into(),
        position,
        title: format!("step-{id}"),
        description: None,
        state,
        revision: 1,
        link: None,
        locked: false,
        reason: reason.map(str::to_owned),
        attempt: 1,
        counters: TabTodoCounters::default(),
        history: blocked_at
            .map(|at| {
                vec![TabTodoItemEvent {
                    kind: TabTodoEventKind::Blocked,
                    attempt: 1,
                    actor_tab_id: Some("worker".into()),
                    reason: reason.map(str::to_owned),
                    at,
                }]
            })
            .unwrap_or_default(),
    }
}

#[test]
fn extracts_oldest_blocked_item_only_from_active_checklist() {
    let checklist = TabTodoChecklist {
        proposal: None,
        tab_id: "worker".into(),
        generation: 1,
        started_at: 100,
        revision: 2,
        status: TabTodoChecklistStatus::Active,
        items: vec![
            item("open", 0, TabTodoState::Open, None, None),
            item(
                "later",
                1,
                TabTodoState::Blocked,
                Some("second wait"),
                Some(500),
            ),
            item(
                "earlier",
                2,
                TabTodoState::Blocked,
                Some("gpu queue"),
                Some(200),
            ),
        ],
    };
    let wait = declared_wait_from_checklist(&checklist).expect("declared wait");
    assert_eq!(wait.item_id, "earlier");
    assert_eq!(wait.reason, "gpu queue");
    assert_eq!(wait.since_secs, 200);

    let mut inactive = checklist.clone();
    inactive.status = TabTodoChecklistStatus::Complete;
    assert!(declared_wait_from_checklist(&inactive).is_none());
}

fn worker_with_plan() -> (ServiceFixture, String, String, RecordedAgentDeliveries) {
    let (mut mux, parent_id) = MultiplexerState::new();
    let workspace_id = mux.list_workspaces()[0].id.clone();
    let worker_id = mux.create_tab(&workspace_id).unwrap();
    mux.set_orchestrator_role(&parent_id).unwrap();
    mux.set_tab_role_kind(&worker_id, AgentRole::Worker, None, Some(&parent_id))
        .unwrap();
    let fixture = ServiceFixture::new(mux);
    fixture.install_seeded_storage_desk();
    let deliveries =
        fixture.bind_recorded_agent_recipient(&parent_id, "parent-session", "parent-nonce");

    let mut plan = crate::plan::Plan::new(
        "long wait plan".into(),
        fixture.temp.path().display().to_string(),
        crate::plan::OrchestratorRef::from_tab(&parent_id),
    );
    let mut task: crate::plan::Task = serde_json::from_value(
        json!({"id":"task-wait","name":"wait task","type":"code","status":"in_progress"}),
    )
    .unwrap();
    task.execution_attempts
        .push(crate::plan::TaskExecutionAttempt {
            id: "attempt-wait".into(),
            executor_tab_id: worker_id.clone(),
            parent_tab_id: Some(parent_id.clone()),
            acknowledged_at: Some(1),
            ..Default::default()
        });
    plan.tasks.push(task);
    fixture.service.plan_store.save(&mut plan, 1).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&worker_id)
        .unwrap()
        .task_binding = Some(TaskBinding {
        plan_id: Some(plan.id),
        task_id: Some("task-wait".into()),
        ..Default::default()
    });
    (fixture, parent_id, worker_id, deliveries)
}

#[test]
fn notifies_orchestrator_once_after_one_hour_with_reason_and_time() {
    let (fixture, parent_id, worker_id, deliveries) = worker_with_plan();
    let seeded = crate::async_runtime::block_on(fixture.service.tab_todo_seed_from_acceptance(
        &worker_id,
        &parent_id,
        &["Run render benchmark".into()],
    ))
    .unwrap();
    let item = &seeded.items[0];
    let blocked = crate::async_runtime::block_on(fixture.service.tab_todo_set_state(
        &worker_id,
        Some(&worker_id),
        seeded.generation,
        item.id.clone(),
        item.revision,
        TabTodoState::Blocked,
        Some("waiting in GPU queue".into()),
    ))
    .unwrap();
    let wait = declared_wait_from_checklist(&blocked).expect("blocked wait");

    // Under one hour: silent.
    assert_eq!(
        fixture
            .service
            .notify_long_declared_waits_at(wait.since_secs + LONG_DECLARED_WAIT_SECS - 1),
        0
    );
    assert!(deliveries.texts.lock().is_empty());

    // Past one hour: notifies once with reason and elapsed time.
    assert_eq!(
        fixture
            .service
            .notify_long_declared_waits_at(wait.since_secs + LONG_DECLARED_WAIT_SECS + 60),
        1
    );
    assert_eq!(
        fixture
            .service
            .notify_long_declared_waits_at(wait.since_secs + LONG_DECLARED_WAIT_SECS + 600),
        0,
        "must notify at most once per blocked wait"
    );
    let texts = deliveries.texts.lock().clone();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].contains("[worker long wait]"), "{}", texts[0]);
    assert!(texts[0].contains("waiting in GPU queue"), "{}", texts[0]);
    assert!(texts[0].contains("61 min"), "{}", texts[0]);
    assert!(texts[0].contains("task-wait"), "{}", texts[0]);
}

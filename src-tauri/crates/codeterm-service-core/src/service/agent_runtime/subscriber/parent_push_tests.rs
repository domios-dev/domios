use super::*;
use crate::service::message_gateway::DeliveryClass;
use crate::service::messenger::MessageEnvelope;
use crate::service::test_fixture::RecordedAgentDeliveries;
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::json;

fn state(turn: &str, state: RuntimeTurnState) -> AgentRuntimeEvent {
    AgentRuntimeEvent::TurnState {
        thread_id: "thread".into(),
        turn_id: Some(turn.into()),
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
    }
}

/// The structured quota row an ACP profile's limit contract emits; the text stays opaque.
fn quota(turn: &str, reset: u64) -> AgentRuntimeEvent {
    AgentRuntimeEvent::ChatItem {
        thread_id: "thread".into(),
        item: ChatMsg {
            id: format!("{turn}:quota"),
            kind: "system".into(),
            content: "opaque quota fragment".into(),
            tool_flow_id: Some(turn.into()),
            system_subtype: Some("api_error".into()),
            tool_input: Some(
                json!({"retryableKind":"rate_limited_until","retryAtMs":reset,"retryable":false}),
            ),
            ..Default::default()
        },
    }
}

fn task_worker() -> (fixtures::Scene, RecordedAgentDeliveries) {
    let scene = fixtures::scene();
    let svc = &scene.fixture.service;
    let worker = scene.session.context.lock().tab_id.clone();
    let parent = {
        let mut mux = svc.mux.write();
        let workspace = mux.find_workspace_for_tab(&worker).unwrap();
        let parent = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&worker).unwrap();
        tab.role = Some(codeterm_types::agent::AgentRole::Worker);
        tab.parent_tab_id = Some(parent.clone());
        tab.agent_runtime_config = Some(json!({"launchProfile":"opaque-profile"}));
        parent
    };
    let deliveries =
        scene
            .fixture
            .bind_recorded_agent_recipient(&parent, "parent-session", "parent-nonce");
    let mut plan = crate::plan::Plan::new(
        "opaque".into(),
        scene.fixture.temp.path().display().to_string(),
        crate::plan::OrchestratorRef::from_tab(&parent),
    );
    let mut task: crate::plan::Task = serde_json::from_value(
        json!({"id":"task-a","name":"opaque","type":"code","status":"in_progress"}),
    )
    .unwrap();
    task.execution_attempts
        .push(crate::plan::TaskExecutionAttempt {
            id: "attempt-a".into(),
            executor_tab_id: worker.clone(),
            parent_tab_id: Some(parent),
            session_binding_nonce: Some("nonce".into()),
            acknowledged_at: Some(1),
            ..Default::default()
        });
    plan.tasks.push(task);
    svc.plan_store.save(&mut plan, 1).unwrap();
    svc.mux.write().get_tab_mut(&worker).unwrap().task_binding =
        Some(crate::multiplexer::types::TaskBinding {
            plan_id: Some(plan.id.clone()),
            task_id: Some("task-a".into()),
            ..Default::default()
        });
    (scene, deliveries)
}

async fn publish(scene: &fixtures::Scene, events: Vec<AgentRuntimeEvent>) {
    let epoch = scene.session.context.lock().epoch;
    publish_events(&scene.fixture.service, &scene.session, epoch, events, 1)
        .await
        .unwrap();
}

#[tokio::test]
async fn quota_turn_pushes_provider_access_lost_with_reset_and_respawn_to_parent() {
    let (scene, deliveries) = task_worker();
    publish(
        &scene,
        vec![
            state("turn", RuntimeTurnState::Working),
            quota("turn", 86_400_000),
            state("turn", RuntimeTurnState::Idle),
        ],
    )
    .await;
    deliveries.wait_for_submit();
    let texts = deliveries.texts.lock().clone();
    assert_eq!(texts.len(), 1, "{texts:?}");
    for part in [
        "[provider access lost]",
        "task-a",
        "attempt-a",
        "runtime-subscriber-fixture",
        "opaque-profile",
        "1970-01-02T00:00:00Z",
        "--attempt attempt-a --provider",
        "domios plan task respawn",
    ] {
        assert!(texts[0].contains(part), "{part}: {}", texts[0]);
    }
}

/// Decides the turn end synchronously, so "no notice" needs no waiting.
fn turn_end_notifies(scene: &fixtures::Scene, turn: &str) -> bool {
    use crate::service::agent_runtime::{events::RuntimeEvent, parent_push};
    let svc = &scene.fixture.service;
    let idle = RuntimeEvent::TurnUpdated {
        thread_id: "thread".into(),
        turn_id: Some(turn.into()),
        state: RuntimeTurnState::Idle,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
    };
    crate::service::agent_runtime::events::observe(&mut scene.session.context.lock(), &idle);
    let stall = parent_push::candidate(svc, &scene.session, &idle).expect("idle candidate");
    parent_push::authority(svc, &scene.session, &stall).is_some()
}

#[tokio::test]
async fn worker_that_messages_its_parent_then_ends_the_turn_stays_silent() {
    let (scene, deliveries) = task_worker();
    let svc = &scene.fixture.service;
    let worker = scene.session.context.lock().tab_id.clone();
    let parent = svc
        .mux
        .read()
        .get_tab(&worker)
        .unwrap()
        .parent_tab_id
        .clone();
    publish(&scene, vec![state("turn", RuntimeTurnState::Working)]).await;
    svc.gateway_deliver(
        &parent.unwrap(),
        MessageEnvelope::tab("Worker", worker.clone()),
        "opaque progress",
        DeliveryClass::AgentTraffic,
    )
    .unwrap();

    assert!(!turn_end_notifies(&scene, "turn"));
    assert_eq!(deliveries.texts.lock().len(), 1);
    publish(&scene, vec![state("next-turn", RuntimeTurnState::Working)]).await;
    assert!(
        turn_end_notifies(&scene, "next-turn"),
        "the message covers only the turn it was sent in"
    );
}

#[tokio::test]
async fn clean_completion_without_report_tells_the_parent() {
    let (scene, deliveries) = task_worker();
    publish(
        &scene,
        vec![
            state("turn", RuntimeTurnState::Working),
            state("turn", RuntimeTurnState::Idle),
        ],
    )
    .await;
    deliveries.wait_for_submit();
    let texts = deliveries.texts.lock().clone();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(
        texts[0].contains("[worker idle without report]"),
        "{}",
        texts[0]
    );
}

#[tokio::test]
async fn blocked_todo_silences_idle_notice_until_the_wait_is_closed() {
    let (scene, _deliveries) = task_worker();
    scene.fixture.install_seeded_storage_desk();
    let svc = &scene.fixture.service;
    let worker = scene.session.context.lock().tab_id.clone();
    let parent = svc
        .mux
        .read()
        .get_tab(&worker)
        .unwrap()
        .parent_tab_id
        .clone()
        .unwrap();
    svc.mux.write().set_orchestrator_role(&parent).unwrap();

    let seeded = svc
        .tab_todo_seed_from_acceptance(&worker, &parent, &["Wait on GPU queue".into()])
        .await
        .unwrap();
    let item = &seeded.items[0];
    let blocked = svc
        .tab_todo_set_state(
            &worker,
            Some(&worker),
            seeded.generation,
            item.id.clone(),
            item.revision,
            codeterm_types::agent::TabTodoState::Blocked,
            Some("waiting on GPU benchmark queue".into()),
        )
        .await
        .unwrap();

    publish(&scene, vec![state("turn-wait", RuntimeTurnState::Working)]).await;
    assert!(
        !turn_end_notifies(&scene, "turn-wait"),
        "blocked todo item must silence idle-without-report"
    );

    let blocked_item = &blocked.items[0];
    svc.tab_todo_set_state(
        &worker,
        Some(&worker),
        blocked.generation,
        blocked_item.id.clone(),
        blocked_item.revision,
        codeterm_types::agent::TabTodoState::Done,
        None,
    )
    .await
    .unwrap();

    publish(&scene, vec![state("turn-after", RuntimeTurnState::Working)]).await;
    assert!(
        turn_end_notifies(&scene, "turn-after"),
        "closing the blocked todo must restore idle-without-report on the next turn"
    );
}

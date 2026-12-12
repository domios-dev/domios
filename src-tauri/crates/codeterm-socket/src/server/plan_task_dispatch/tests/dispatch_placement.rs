use codeterm_service_core::plan::{ExecutionIntent, OrchestratorRef, TaskLaneMetadata};
use codeterm_service_core::service::plan::{NewTask, PlanStore, TaskLaneUpdate};

use super::super::{complete_dispatch_transaction, dispatch_ready_event, DispatchEvidence};

const WORKER_TAB: &str = "worker-tab";

fn store_with_starting_dispatch() -> (tempfile::TempDir, PlanStore, String, String, String) {
    let root = tempfile::tempdir().unwrap();
    let store = PlanStore::new_for_test(root.path());
    let plan = store
        .create_plan_for_team(
            "placement".into(),
            root.path().display().to_string(),
            OrchestratorRef::from_tab("orchestrator"),
            "team".into(),
            vec![],
            1,
        )
        .unwrap();
    let task_id = store
        .add_task(
            &plan.id,
            NewTask {
                name: "task".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    let attempt_id = store
        .begin_task_dispatch_with_policy(
            &plan.id,
            &task_id,
            WORKER_TAB,
            "Worker",
            TaskLaneMetadata::default(),
            ExecutionIntent::ReadOnly,
            None,
            Some("codex"),
            3,
        )
        .unwrap();
    (root, store, plan.id, task_id, attempt_id)
}

#[test]
fn dispatch_placement_read_only_keeps_canonical_metadata_empty() {
    let (_root, store, plan, task, attempt) = store_with_starting_dispatch();
    store
        .finish_task_dispatch(
            &plan,
            &task,
            WORKER_TAB,
            &attempt,
            "session",
            "nonce",
            TaskLaneMetadata::default(),
            4,
        )
        .unwrap();
    let task = store.inspect_task_for_test(&task).unwrap().task;
    assert!(task.lane.worktree_path.is_none());
}

#[test]
fn dispatch_placement_destination_update_preserves_the_starting_owner() {
    let (_root, store, plan, task, attempt) = store_with_starting_dispatch();
    store
        .update_task_lane(
            &plan,
            &task,
            TaskLaneUpdate {
                destination: Some(Some("release/1.10.1".into())),
                ..Default::default()
            },
            4,
        )
        .unwrap();
    let completed = complete_dispatch_transaction(
        std::time::Instant::now() + std::time::Duration::from_secs(1),
        |_| Ok(()),
        |_| Ok("session".into()),
        || Ok(None),
        |_, session| {
            store
                .finish_task_dispatch(
                    &plan,
                    &task,
                    WORKER_TAB,
                    &attempt,
                    session,
                    "nonce",
                    TaskLaneMetadata::default(),
                    5,
                )
                .map_err(|error| error.to_string())
        },
        || Ok(()),
    );
    assert!(
        completed.is_ok(),
        "destination update must not abort dispatch readiness"
    );
    assert_eq!(
        store
            .inspect_task_for_test(&task)
            .unwrap()
            .task
            .lane
            .destination
            .as_deref(),
        Some("release/1.10.1")
    );
}

#[test]
fn dispatch_placement_owner_replacement_still_aborts_readiness() {
    let (_root, store, plan, task, attempt) = store_with_starting_dispatch();
    store
        .update_task_lane(
            &plan,
            &task,
            TaskLaneUpdate {
                tab_id: Some(Some("replacement-tab".into())),
                ..Default::default()
            },
            4,
        )
        .unwrap();
    let result = store.finish_task_dispatch(
        &plan,
        &task,
        WORKER_TAB,
        &attempt,
        "session",
        "nonce",
        TaskLaneMetadata::default(),
        5,
    );
    assert!(
        result.is_err(),
        "a replacement owner must still fence the stale dispatch"
    );
}

#[test]
fn dispatch_placement_destination_advice_is_carried_by_dispatch_ready() {
    let event = dispatch_ready_event(
        "plan",
        "task",
        WORKER_TAB,
        "attempt",
        &DispatchEvidence {
            session_id: "session".into(),
            lane: None,
        },
        "/canonical/project",
        &super::super::lane_safety::dispatch_safety_nudges(
            "plan",
            "task",
            &TaskLaneMetadata {
                worktree_path: Some("lane".into()),
                ..Default::default()
            },
        ),
    );
    assert_eq!(event["kind"], "dispatch_ready");
    assert!(event["safety_nudges"]
        .as_array()
        .is_some_and(|nudges| !nudges.is_empty()));
}

#[test]
fn nonrepository_shared_placement_resolves_as_nonrepository_and_invalid_placements_advise_omission()
{
    use super::super::canonical_writer::{placement_refusal_recovery, resolve_placement};
    use codeterm_service_core::plan::WorkerPlacement;
    use serde_json::json;

    let task = super::task(json!({
        "id": "task_nonrepo", "name": "nonrepo", "type": "code",
        "status": "pending", "execution_intent": "non_repository"
    }));
    let facts = super::preflight_facts(&task);
    let mutating = ExecutionIntent::Mutating;

    let (omitted, _) = resolve_placement(None, &mutating, &facts, &[], false).unwrap();
    let (shared, reason) = resolve_placement(
        Some(&json!({"placement": "shared"})),
        &mutating,
        &facts,
        &[],
        false,
    )
    .unwrap();
    assert_eq!(omitted, WorkerPlacement::NonRepository);
    assert_eq!(shared, WorkerPlacement::NonRepository);
    assert!(reason.contains("non_repository"), "{reason}");

    for invalid in [
        json!({"placement": "lane"}),
        json!({"placement": "isolated_lane"}),
        json!({"placement": "canonical_writer"}),
        json!({"placement": "bogus"}),
        json!({"placement": 1}),
    ] {
        let err = resolve_placement(Some(&invalid), &mutating, &facts, &[], false).unwrap_err();
        assert_eq!(err.code, -32602, "{invalid}");
        assert!(
            err.message.contains("omit --placement"),
            "{invalid}: {}",
            err.message
        );
        let recovery =
            placement_refusal_recovery(Some(&invalid), "pl_1", &task.id, &mutating, &facts, false)
                .unwrap();
        assert!(!recovery.contains("--placement"), "{invalid}: {recovery}");
        assert!(
            !recovery.contains("--canonical-writer"),
            "{invalid}: {recovery}"
        );
        assert!(
            recovery.contains("domios plan task dispatch pl_1 task_nonrepo"),
            "{recovery}"
        );
    }

    let ro_err = resolve_placement(
        Some(&json!({"placement": "shared"})),
        &ExecutionIntent::ReadOnly,
        &facts,
        &[],
        false,
    )
    .unwrap_err();
    assert!(
        ro_err.message.contains("omit --placement"),
        "{}",
        ro_err.message
    );

    let repo_task = super::task(json!({
        "id": "task_repo", "name": "repo", "type": "code", "status": "pending"
    }));
    let repo_facts = super::preflight_facts(&repo_task);
    let git_shared_recovery = placement_refusal_recovery(
        Some(&json!({"placement": "shared", "agent": "fixture-agent"})),
        "pl_1",
        "task_repo",
        &mutating,
        &repo_facts,
        false,
    )
    .unwrap();
    assert!(
        git_shared_recovery.contains("--placement lane"),
        "{git_shared_recovery}"
    );
    assert!(
        !git_shared_recovery.contains("--placement shared"),
        "{git_shared_recovery}"
    );

    let nogit_shared_recovery = placement_refusal_recovery(
        Some(&json!({"placement": "shared"})),
        "pl_1",
        "task_repo",
        &mutating,
        &repo_facts,
        true,
    )
    .unwrap();
    assert!(
        !nogit_shared_recovery.contains("--placement shared"),
        "{nogit_shared_recovery}"
    );
    assert!(
        nogit_shared_recovery.contains("domios plan task files pl_1 task_repo"),
        "{nogit_shared_recovery}"
    );
}

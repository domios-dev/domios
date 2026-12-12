use super::*;
use crate::plan::{OrchestratorRef, Section};

#[test]
fn list_index_counts_come_from_sql_without_loading_plans() {
    let dir = tempfile::tempdir().unwrap();
    let store = PlanStore::new_for_test(dir.path());
    let mut plan = Plan::new(
        "Counted".into(),
        dir.path().display().to_string(),
        OrchestratorRef::from_tab("owner-tab"),
    );
    plan.team_id = Some("team-counted".into());
    store.save(&mut plan, 1).unwrap();
    for (index, name) in ["pending", "running", "finished", "parked"]
        .iter()
        .enumerate()
    {
        store
            .add_task(
                &plan.id,
                NewTask {
                    name: (*name).into(),
                    ..Default::default()
                },
                2 + index as u64,
            )
            .unwrap();
    }
    store
        .edit_plan_fixture(&plan.id, 10, |plan| {
            let assignments = [
                (TaskStatus::Pending, " tab-a "),
                (TaskStatus::InProgress, "tab-b"),
                (TaskStatus::Done, "tab-c"),
                (TaskStatus::Paused, "tab-d"),
            ];
            for (task, (status, tab)) in plan.tasks.iter_mut().zip(assignments) {
                task.status = status;
                task.assigned_tab_id = Some(tab.into());
            }
            for id in ["sec_a", "sec_b"] {
                plan.sections.push(Section {
                    id: id.into(),
                    title: id.into(),
                    handle: None,
                    tags: vec![],
                    body: String::new(),
                    subsections: vec![Section {
                        id: format!("{id}_child"),
                        title: "child".into(),
                        handle: None,
                        tags: vec![],
                        body: String::new(),
                        subsections: vec![],
                        canvas: Default::default(),
                        attachments: vec![],
                    }],
                    canvas: Default::default(),
                    attachments: vec![],
                });
            }
            Ok(())
        })
        .unwrap();
    let stored = store.get(&plan.id).unwrap();
    let database_path = store.database_path_for_test();
    drop(store);

    let reopened = PlanStore::open(database_path.clone()).unwrap();
    let entry = reopened.list_index().unwrap().remove(0);

    assert_eq!(entry.plan_id, plan.id);
    assert_eq!(entry.title, "Counted");
    assert_eq!(entry.status, PlanStatus::Active);
    assert_eq!(entry.team_id.as_deref(), Some("team-counted"));
    assert_eq!(entry.owner.tab_id.as_deref(), Some("owner-tab"));
    assert_eq!(entry.updated_at, stored.updated_at);
    assert_eq!(entry.file_path, database_path);
    assert_eq!(entry.task_count, stored.tasks.len());
    assert_eq!(entry.task_count, 4);
    assert_eq!(entry.open_task_count, 2);
    assert_eq!(entry.section_count, 2);
    assert_eq!(entry.element_count, stored.elements.len());
    assert_eq!(entry.loop_count, stored.loops.len());
    assert_eq!(entry.has_goal, stored.goal.is_some());
    assert_eq!(entry.assigned_tab_ids, vec!["tab-a", "tab-b", "tab-d"]);
    assert!(
        reopened.plan_loads_for_test().is_empty(),
        "list_index must answer from SQL without loading a plan"
    );
}

#[test]
fn decide_plan_delete_covers_live_remote_in_flight_dead_and_team_teardown_cases() {
    use std::collections::BTreeSet;

    let empty_observed = LivePlanTabProbe::Observed {
        live_tab_ids: BTreeSet::new(),
        bound_worker_tabs: Vec::new(),
    };
    assert_eq!(
        decide_plan_delete(&[], &[], &empty_observed),
        PlanDeleteDecision::Allow
    );

    let local_open = PlanDeleteWorkerCandidate {
        task_id: "task_live".into(),
        attempt_id: Some("att_live".into()),
        tab_id: "tab_ada".into(),
        mesh_peer: None,
        open_attempt: true,
    };
    let live_observed = LivePlanTabProbe::Observed {
        live_tab_ids: BTreeSet::from(["tab_ada".to_string()]),
        bound_worker_tabs: vec![(
            "tab_ada".into(),
            Some("task_live".into()),
            Some("att_live".into()),
        )],
    };
    assert_eq!(
        decide_plan_delete(std::slice::from_ref(&local_open), &[], &live_observed),
        PlanDeleteDecision::RefuseLiveWorkers {
            workers: vec![LivePlanWorker {
                tab_id: "tab_ada".into(),
                task_id: Some("task_live".into()),
                attempt_id: Some("att_live".into()),
                mesh_peer: None,
            }],
        }
    );

    // Dead local tab is no longer live under an observed mux snapshot, while direct
    // store callers without mux observation still refuse unclosed open attempts.
    assert_eq!(
        decide_plan_delete(std::slice::from_ref(&local_open), &[], &empty_observed),
        PlanDeleteDecision::Allow
    );
    assert!(matches!(
        decide_plan_delete(
            std::slice::from_ref(&local_open),
            &[],
            &LivePlanTabProbe::AssumeOpenAttemptsLive,
        ),
        PlanDeleteDecision::RefuseLiveWorkers { workers } if workers.len() == 1
    ));

    // Remote open attempts cannot be verified absent in local mux and must refuse.
    let remote_open = PlanDeleteWorkerCandidate {
        task_id: "task_remote".into(),
        attempt_id: Some("att_remote".into()),
        tab_id: "remote_tab".into(),
        mesh_peer: Some("peer-b".into()),
        open_attempt: true,
    };
    assert_eq!(
        decide_plan_delete(&[remote_open], &[], &empty_observed),
        PlanDeleteDecision::RefuseLiveWorkers {
            workers: vec![LivePlanWorker {
                tab_id: "remote_tab".into(),
                task_id: Some("task_remote".into()),
                attempt_id: Some("att_remote".into()),
                mesh_peer: Some("peer-b".into()),
            }],
        }
    );

    // In-flight dispatch reservations refuse deletion before the tab or attempt settles.
    let in_flight = vec![(
        "task_starting".to_string(),
        "att_starting".to_string(),
        "tab_starting".to_string(),
    )];
    assert_eq!(
        decide_plan_delete(&[], &in_flight, &empty_observed),
        PlanDeleteDecision::RefuseLiveWorkers {
            workers: vec![LivePlanWorker {
                tab_id: "tab_starting".into(),
                task_id: Some("task_starting".into()),
                attempt_id: Some("att_starting".into()),
                mesh_peer: None,
            }],
        }
    );

    // Team close closes attempts and tabs while preserving in_review assigned_tab_id.
    let preserved_review_binding = PlanDeleteWorkerCandidate {
        task_id: "task_review".into(),
        attempt_id: None,
        tab_id: "closed_team_worker".into(),
        mesh_peer: None,
        open_attempt: false,
    };
    assert_eq!(
        decide_plan_delete(
            std::slice::from_ref(&preserved_review_binding),
            &[],
            &empty_observed,
        ),
        PlanDeleteDecision::Allow
    );
    assert_eq!(
        decide_plan_delete(
            std::slice::from_ref(&preserved_review_binding),
            &[],
            &LivePlanTabProbe::AssumeOpenAttemptsLive,
        ),
        PlanDeleteDecision::Allow
    );
    let live_review_tab = LivePlanTabProbe::Observed {
        live_tab_ids: BTreeSet::from(["closed_team_worker".to_string()]),
        bound_worker_tabs: Vec::new(),
    };
    assert!(matches!(
        decide_plan_delete(&[preserved_review_binding], &[], &live_review_tab),
        PlanDeleteDecision::RefuseLiveWorkers { workers } if workers.len() == 1
    ));

    // A live Worker tab bound to the plan still blocks deletion even with no SQL rows.
    let bound_only_probe = LivePlanTabProbe::Observed {
        live_tab_ids: BTreeSet::from(["tab_bound".to_string()]),
        bound_worker_tabs: vec![("tab_bound".into(), Some("task_done".into()), None)],
    };
    assert_eq!(
        decide_plan_delete(&[], &[], &bound_only_probe),
        PlanDeleteDecision::RefuseLiveWorkers {
            workers: vec![LivePlanWorker {
                tab_id: "tab_bound".into(),
                task_id: Some("task_done".into()),
                attempt_id: None,
                mesh_peer: None,
            }],
        }
    );
}

#[test]
fn delete_checked_refuses_atomically_inside_writer_for_live_worker_and_in_flight_dispatch() {
    use crate::plan::TaskExecutionAttempt;
    use std::collections::BTreeSet;

    let dir = tempfile::tempdir().unwrap();
    let store = PlanStore::new_for_test(dir.path());
    let mut plan = Plan::new(
        "Guarded delete".into(),
        dir.path().display().to_string(),
        OrchestratorRef::from_tab("owner"),
    );
    store.save(&mut plan, 1).unwrap();
    let task_id = store
        .add_task(
            &plan.id,
            NewTask {
                name: "Active work".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .edit_plan_fixture(&plan.id, 3, |plan| {
            let task = &mut plan.tasks[0];
            task.status = TaskStatus::InProgress;
            task.assigned_tab_id = Some("tab_worker".into());
            task.execution_attempts.push(TaskExecutionAttempt {
                id: "att_live".into(),
                executor_tab_id: "tab_worker".into(),
                ..Default::default()
            });
            Ok(())
        })
        .unwrap();

    let refusal = store
        .delete_checked(&plan.id, || LivePlanTabProbe::Observed {
            live_tab_ids: BTreeSet::from(["tab_worker".to_string()]),
            bound_worker_tabs: vec![(
                "tab_worker".into(),
                Some(task_id.clone()),
                Some("att_live".into()),
            )],
        })
        .unwrap_err();
    assert_eq!(refusal.rpc_code(), -32003);
    assert_eq!(refusal.to_json()["type"], "plan_has_live_workers");
    assert!(matches!(
        refusal,
        PlanError::PlanHasLiveWorkers { ref plan_id, ref workers }
            if plan_id == &plan.id
                && workers.len() == 1
                && workers[0].tab_id == "tab_worker"
                && workers[0].attempt_id.as_deref() == Some("att_live")
    ));
    assert!(store.get(&plan.id).is_some());
    assert!(store.delete(&plan.id).is_err());
    assert!(store.get(&plan.id).is_some());

    // Retire the open attempt while preserving an in_review assigned_tab_id (as team close does).
    store
        .edit_plan_fixture(&plan.id, 4, |plan| {
            let task = &mut plan.tasks[0];
            task.status = TaskStatus::InReview;
            task.execution_attempts[0].closed_at = Some(4);
            task.execution_attempts[0].retired_at = Some(4);
            Ok(())
        })
        .unwrap();

    // An in-flight dispatch reservation still blocks deletion atomically.
    let reservation = store
        .reserve_task_dispatch_startup(&plan.id, &task_id, "att_next", "tab_next", None, false)
        .unwrap();
    let in_flight_refusal = store
        .delete_checked(&plan.id, || LivePlanTabProbe::Observed {
            live_tab_ids: BTreeSet::new(),
            bound_worker_tabs: Vec::new(),
        })
        .unwrap_err();
    assert!(matches!(
        in_flight_refusal,
        PlanError::PlanHasLiveWorkers { ref workers, .. }
            if workers.len() == 1 && workers[0].attempt_id.as_deref() == Some("att_next")
    ));
    assert!(store.get(&plan.id).is_some());
    drop(reservation);

    // Once no live Workers or reservations remain, deletion succeeds.
    store
        .delete_checked(&plan.id, || LivePlanTabProbe::Observed {
            live_tab_ids: BTreeSet::new(),
            bound_worker_tabs: Vec::new(),
        })
        .unwrap();
    assert!(store.get(&plan.id).is_none());
}

#[test]
fn retention_skips_stale_plans_with_open_attempts_or_reservations_and_prunes_stale_idle_plans() {
    use crate::plan::TaskExecutionAttempt;
    use crate::service_plan::retention::PLAN_RETENTION_MS;

    let now_ms = PLAN_RETENTION_MS + 10_000;
    let stale_at = 100;
    let cutoff = now_ms - PLAN_RETENTION_MS;

    let dir = tempfile::tempdir().unwrap();
    let store = PlanStore::new_for_test(dir.path());

    // 1. Stale plan with an open attempt must survive automatic retention.
    let active_plan = store
        .create_plan(
            "Stale active".into(),
            dir.path().display().to_string(),
            OrchestratorRef::from_tab("owner"),
            vec![],
            stale_at,
        )
        .unwrap();
    let active_task = store
        .add_task(
            &active_plan.id,
            NewTask {
                name: "Open attempt".into(),
                ..Default::default()
            },
            stale_at,
        )
        .unwrap();
    store
        .edit_plan_fixture(&active_plan.id, stale_at, |plan| {
            let task = plan
                .tasks
                .iter_mut()
                .find(|task| task.id == active_task)
                .unwrap();
            task.status = TaskStatus::InProgress;
            task.assigned_tab_id = Some("tab_active".into());
            task.execution_attempts.push(TaskExecutionAttempt {
                id: "att_open".into(),
                executor_tab_id: "tab_active".into(),
                ..Default::default()
            });
            Ok(())
        })
        .unwrap();

    // 2. Stale plan with closed attempt but an active dispatch reservation must survive.
    let reserved_plan = store
        .create_plan(
            "Stale reserved".into(),
            dir.path().display().to_string(),
            OrchestratorRef::from_tab("owner"),
            vec![],
            stale_at,
        )
        .unwrap();
    let reserved_task = store
        .add_task(
            &reserved_plan.id,
            NewTask {
                name: "Reserved dispatch".into(),
                ..Default::default()
            },
            stale_at,
        )
        .unwrap();
    let reservation = store
        .reserve_task_dispatch_startup(
            &reserved_plan.id,
            &reserved_task,
            "att_reserved",
            "tab_reserved",
            None,
            false,
        )
        .unwrap();

    // 3. Stale idle plan (closed attempt, no reservation) is eligible and pruned.
    let idle_plan = store
        .create_plan(
            "Stale idle".into(),
            dir.path().display().to_string(),
            OrchestratorRef::from_tab("owner"),
            vec![],
            stale_at,
        )
        .unwrap();
    let idle_task = store
        .add_task(
            &idle_plan.id,
            NewTask {
                name: "Closed work".into(),
                ..Default::default()
            },
            stale_at,
        )
        .unwrap();
    store
        .edit_plan_fixture(&idle_plan.id, stale_at, |plan| {
            let task = plan
                .tasks
                .iter_mut()
                .find(|task| task.id == idle_task)
                .unwrap();
            task.status = TaskStatus::Done;
            task.execution_attempts.push(TaskExecutionAttempt {
                id: "att_done".into(),
                executor_tab_id: "tab_done".into(),
                closed_at: Some(stale_at),
                retired_at: Some(stale_at),
                ..Default::default()
            });
            Ok(())
        })
        .unwrap();

    // 4. Storage error during the guard must fail closed rather than permit pruning.
    let corrupt_plan = store
        .create_plan(
            "Stale corrupt".into(),
            dir.path().display().to_string(),
            OrchestratorRef::from_tab("owner"),
            vec![],
            stale_at,
        )
        .unwrap();
    store
        .add_task(
            &corrupt_plan.id,
            NewTask {
                name: "Corrupt row".into(),
                ..Default::default()
            },
            stale_at,
        )
        .unwrap();
    let connection = rusqlite::Connection::open(store.database_path_for_test()).unwrap();
    connection
        .execute(
            "UPDATE plan_tasks SET row_json = json_set(row_json, '$.lane.tab_id', 42) \
             WHERE plan_id = ?1",
            [&corrupt_plan.id],
        )
        .unwrap();
    assert!(store
        .delete_if_untouched_since(&corrupt_plan.id, cutoff)
        .is_err());

    let pruned = store.prune_stale_plans(now_ms);
    assert_eq!(pruned.len(), 1);
    assert_eq!(pruned[0].id, idle_plan.id);
    assert!(store.get(&idle_plan.id).is_none());
    assert!(store.get(&active_plan.id).is_some());
    assert!(store.get(&reserved_plan.id).is_some());
    let corrupt_exists: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM plans WHERE id = ?1",
            [&corrupt_plan.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(corrupt_exists, 1);

    // Dropping the reservation makes the stale reserved plan eligible for retention.
    drop(reservation);
    let pruned_after_release = store
        .delete_if_untouched_since(&reserved_plan.id, cutoff)
        .unwrap();
    assert!(pruned_after_release.is_some());
    assert!(store.get(&reserved_plan.id).is_none());
}

#[cfg(windows)]
mod windows {
    use super::*;

    /// Windows paths are case-insensitive on disk; a query naming the same
    /// project directory with different letter casing must still resolve.
    #[test]
    fn active_plan_for_project_matches_a_differently_cased_windows_path() {
        let root = tempfile::tempdir().unwrap();
        let project_dir = root.path().join("MyProject");
        std::fs::create_dir(&project_dir).unwrap();
        let store = PlanStore::new_for_test(&project_dir);
        store
            .create_plan_for_team(
                "Windows casing".into(),
                project_dir.display().to_string(),
                OrchestratorRef::from_tab("orch"),
                "team_case".into(),
                vec![],
                1,
            )
            .unwrap();

        let canonical = project_dir.canonicalize().unwrap().display().to_string();
        let differently_cased = canonical.replace("MyProject", "myproject");
        assert_ne!(
            differently_cased, canonical,
            "fixture path has no casing to flip"
        );

        assert!(
            store.active_plan_for_project(&differently_cased).is_some(),
            "a differently-cased query for the same directory must still resolve"
        );
    }
}

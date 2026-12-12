// WHAT: pure model and service proof for plan-delete refusal and normal orphan Worker close.
// WHY: deleting a plan must never strand a Worker tab, and a tab whose plan or task is
// confirmed missing must close through the normal path without --force.
use super::*;
use crate::multiplexer::types::TabBacking;
use crate::service::plan::PlanError;
use crate::service::worker_loss::BUSY_WORKER_CLOSE_REFUSAL_PREFIX;

#[test]
fn orphan_binding_decision_distinguishes_confirmed_missing_transient_and_reassignment() {
    assert_eq!(
        decide_orphan_binding_close(&BindingLookupOutcome::Present, Ok(false)),
        OrphanBindingDecision::KeepBoundPath
    );
    assert_eq!(
        decide_orphan_binding_close(&BindingLookupOutcome::PlanNotFound, Ok(false)),
        OrphanBindingDecision::OrphanClose(OrphanBindingCause::PlanGone)
    );
    assert_eq!(
        decide_orphan_binding_close(&BindingLookupOutcome::TaskNotFound, Ok(false)),
        OrphanBindingDecision::OrphanClose(OrphanBindingCause::TaskGone)
    );
    assert_eq!(
        decide_orphan_binding_close(&BindingLookupOutcome::PlanNotFound, Ok(true)),
        OrphanBindingDecision::RefuseConcurrentReassignment
    );
    assert_eq!(
        decide_orphan_binding_close(&BindingLookupOutcome::TaskNotFound, Ok(true)),
        OrphanBindingDecision::RefuseConcurrentReassignment
    );
    assert_eq!(
        decide_orphan_binding_close(
            &BindingLookupOutcome::TransientFailure("database is locked".into()),
            Ok(false),
        ),
        OrphanBindingDecision::RefuseTransientFailure("database is locked".into())
    );
    assert_eq!(
        decide_orphan_binding_close(&BindingLookupOutcome::PlanNotFound, Err("io timeout")),
        OrphanBindingDecision::RefuseTransientFailure("io timeout".into())
    );
}

#[test]
fn orphan_close_identity_allows_only_expected_lifecycle_end_transition() {
    let (fixture, draft) = fixture();
    let svc = &fixture.service;
    let tab_id = &draft.source_attempt.executor_tab_id;
    let key = svc.open_lifecycle_epoch(tab_id).unwrap();
    let snapshot = svc.mux.read().get_tab(tab_id).unwrap().clone();
    assert_eq!(snapshot.lifecycle_epoch, Some(key.epoch.0));
    assert_eq!(
        snapshot.lifecycle_operation_id.as_deref(),
        Some(key.operation_id.as_str())
    );

    assert_eq!(
        validate_orphan_close_identity(&snapshot, &snapshot, OrphanCloseStage::PrePrepare),
        Ok(())
    );

    // Before prepare_tab_close runs, prematurely clearing or rotating lifecycle fails.
    let mut cleared = snapshot.clone();
    cleared.lifecycle_epoch = None;
    cleared.lifecycle_operation_id = None;
    assert_eq!(
        validate_orphan_close_identity(&snapshot, &cleared, OrphanCloseStage::PrePrepare),
        Err(OrphanCloseIdentityError::Changed)
    );

    // After prepare_tab_close runs record_lifecycle_end, only cleared lineage passes.
    assert_eq!(
        validate_orphan_close_identity(
            &snapshot,
            &cleared,
            OrphanCloseStage::CommitAfterLifecycleEnd,
        ),
        Ok(())
    );

    let mut reopened = cleared.clone();
    reopened.lifecycle_epoch = Some(key.epoch.0 + 1);
    reopened.lifecycle_operation_id = Some("concurrent-op".into());
    assert_eq!(
        validate_orphan_close_identity(
            &snapshot,
            &reopened,
            OrphanCloseStage::CommitAfterLifecycleEnd,
        ),
        Err(OrphanCloseIdentityError::Changed)
    );

    let mut protected = cleared.clone();
    protected.protected = true;
    assert_eq!(
        validate_orphan_close_identity(
            &snapshot,
            &protected,
            OrphanCloseStage::CommitAfterLifecycleEnd,
        ),
        Err(OrphanCloseIdentityError::Protected)
    );

    for mutation in [
        "role",
        "binding",
        "agent_type",
        "session",
        "nonce",
        "reported_nonce",
        "pty",
        "backing",
    ] {
        let mut drifted = cleared.clone();
        match mutation {
            "role" => drifted.role = Some(AgentRole::Manager),
            "binding" => drifted.task_binding = None,
            "agent_type" => drifted.agent_type = Some("other".into()),
            "session" => drifted.agent_session_id = Some("other-session".into()),
            "nonce" => drifted.session_binding_nonce = Some("other-nonce".into()),
            "reported_nonce" => drifted.reported_session_binding_nonce = Some("other-nonce".into()),
            "pty" => drifted.pty_id = Some("other-pty".into()),
            "backing" => {
                drifted.backing = TabBacking::ChatBackend {
                    plugin_id: "other".into(),
                    session_id: "other".into(),
                }
            }
            _ => unreachable!(),
        }
        assert_eq!(
            validate_orphan_close_identity(
                &snapshot,
                &drifted,
                OrphanCloseStage::CommitAfterLifecycleEnd,
            ),
            Err(OrphanCloseIdentityError::Changed),
            "{mutation}"
        );
    }
}

#[test]
fn normal_orphan_close_succeeds_with_open_lifecycle_epoch_and_missing_or_live_pty_without_force() {
    for with_live_pty in [false, true] {
        let (fixture, draft) = fixture();
        let svc = &fixture.service;
        let tab_id = &draft.source_attempt.executor_tab_id;
        let workspace = svc.mux.read().find_workspace_for_tab(tab_id).unwrap();
        let key = svc.open_lifecycle_epoch(tab_id).unwrap();
        assert_eq!(
            svc.mux.read().get_tab(tab_id).unwrap().lifecycle_epoch,
            Some(key.epoch.0)
        );
        let live_pty = if with_live_pty {
            let gate = svc.pty.lock().spawn_gate();
            let built = crate::pty::manager::build_session(
                gate,
                None,
                None,
                80,
                24,
                Default::default(),
            )
            .unwrap();
            let (pty_id, session) = svc.pty.lock().register_session(None, built);
            svc.mux.write().get_tab_mut(tab_id).unwrap().pty_id = Some(pty_id.clone());
            Some((pty_id, session))
        } else {
            svc.mux.write().get_tab_mut(tab_id).unwrap().pty_id = Some("gone-pty".into());
            None
        };
        svc.mux.write().get_tab_mut(tab_id).unwrap().worker_id = Some("ada".into());
        svc.plan_store.delete_unchecked_for_test("plan").unwrap();

        let warnings = svc.close_tab_guarded(Some("owner"), tab_id, false).unwrap();
        assert!(warnings.is_empty(), "with_live_pty={with_live_pty}");
        let mux = svc.mux.read();
        assert!(mux.get_tab(tab_id).is_none(), "with_live_pty={with_live_pty}");
        let closed = mux.list_recently_closed(&workspace);
        let record = closed.iter().find(|record| record.tab_id == *tab_id).unwrap();
        assert!(record.worker_id.is_none());
        assert!(record.restorable_launch.worker_restart.is_none());
        drop(mux);
        if let Some((pty_id, session)) = live_pty {
            assert!(session.child.lock().unwrap().try_wait().unwrap().is_some());
            assert!(svc.pty.lock().get_session(&pty_id).is_none());
        }
    }
}

#[test]
fn orphan_close_refuses_concurrent_reassignment_transient_failure_and_mid_close_drift() {
    // 1. Concurrent reassignment: deleted plan binding conflicts with a live attempt elsewhere.
    {
        let (fixture, draft) = fixture();
        let svc = &fixture.service;
        let tab_id = &draft.source_attempt.executor_tab_id;
        let mut other = crate::plan::Plan::new(
            "Reassigned".into(),
            fixture.temp.path().display().to_string(),
            crate::plan::OrchestratorRef::from_tab("owner"),
        );
        other.id = "other_plan".into();
        let mut task: crate::plan::Task = serde_json::from_value(serde_json::json!({
            "id": "other_task", "name": "reassigned", "type": "code", "status": "in_progress",
            "assigned_tab_id": tab_id,
        }))
        .unwrap();
        task.execution_attempts.push(TaskExecutionAttempt {
            id: "other_attempt".into(),
            executor_tab_id: tab_id.clone(),
            ..Default::default()
        });
        other.tasks.push(task);
        svc.plan_store.save(&mut other, 2).unwrap();
        svc.plan_store.delete_unchecked_for_test("plan").unwrap();

        let error = svc
            .close_tab_guarded(Some("owner"), tab_id, false)
            .unwrap_err();
        assert!(error.contains(BUSY_WORKER_CLOSE_REFUSAL_PREFIX), "{error}");
        let force_error = svc
            .close_tab_guarded(Some("owner"), tab_id, true)
            .unwrap_err();
        assert!(
            force_error.contains("conflicts with a live plan/task attempt"),
            "{force_error}"
        );
        assert!(svc.mux.read().get_tab(tab_id).is_some());
    }

    // 2. Transient storage failures must not be misclassified as a deleted plan or task.
    {
        let (fixture, draft) = fixture();
        let svc = &fixture.service;
        let tab_id = &draft.source_attempt.executor_tab_id;
        let connection =
            rusqlite::Connection::open(fixture.temp.path().join(".domios/plans.db")).unwrap();
        connection
            .execute(
                "UPDATE plan_tasks SET row_json = json_set(row_json, '$.name', 42) \
                 WHERE plan_id = 'plan' AND task_id = 'task'",
                [],
            )
            .unwrap();
        let error = svc
            .close_tab_guarded(Some("owner"), tab_id, false)
            .unwrap_err();
        assert!(!error.contains("orphan"), "{error}");
        assert!(svc.mux.read().get_tab(tab_id).is_some());

        connection
            .execute(
                "UPDATE plan_task_attempts SET row_json = json_set(row_json, '$.executor_tab_id', 42) \
                 WHERE plan_id = 'plan' AND task_id = 'task'",
                [],
            )
            .unwrap();
        let direct_error = svc.close_tab(tab_id).unwrap_err();
        assert!(!direct_error.contains("orphan"), "{direct_error}");
        assert!(svc.mux.read().get_tab(tab_id).is_some());
    }

    // 3. Mid-close identity drift during teardown aborts commit and keeps the tab.
    {
        let (fixture, draft) = fixture();
        let svc = &fixture.service;
        let tab_id = &draft.source_attempt.executor_tab_id;
        svc.open_lifecycle_epoch(tab_id).unwrap();
        svc.plan_store.delete_unchecked_for_test("plan").unwrap();
        let tab = svc.mux.read().get_tab(tab_id).unwrap().clone();
        let error = svc
            .close_orphan_worker_executor_with(&tab, TabCloseReason::User, |_| {
                svc.mux
                    .write()
                    .get_tab_mut(tab_id)
                    .unwrap()
                    .agent_session_id = Some("rebound-mid-close".into());
                Ok(())
            })
            .unwrap_err();
        assert!(
            error.contains("orphan executor identity or assignment changed during close"),
            "{error}"
        );
        assert!(svc.mux.read().get_tab(tab_id).is_some());
    }
}

#[test]
fn service_delete_plan_refuses_live_worker_preserves_active_protection_and_allows_after_close() {
    let (fixture, draft) = fixture();
    let svc = &fixture.service;
    let tab_id = &draft.source_attempt.executor_tab_id;

    let refusal = svc.delete_plan("plan").unwrap_err();
    assert!(matches!(
        refusal,
        PlanError::PlanHasLiveWorkers { ref plan_id, ref workers }
            if plan_id == "plan"
                && workers.len() == 1
                && workers[0].tab_id == *tab_id
                && workers[0].attempt_id.as_deref() == Some("source")
    ));
    assert!(svc.plan_store.get("plan").is_some());

    // Active worker close protection remains intact while the plan still exists.
    let busy = svc
        .close_tab_guarded(Some("owner"), tab_id, false)
        .unwrap_err();
    assert!(busy.starts_with(BUSY_WORKER_CLOSE_REFUSAL_PREFIX), "{busy}");

    // Closing the Worker tab clears live Workers so plan deletion succeeds.
    svc.close_tab_guarded(Some("owner"), tab_id, true).unwrap();
    assert!(svc.mux.read().get_tab(tab_id).is_none());
    svc.delete_plan("plan").unwrap();
    assert!(svc.plan_store.get("plan").is_none());
}

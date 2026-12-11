use super::*;
use crate::agent::test_provider::MockProvider;
use crate::multiplexer::{
    state::MultiplexerState,
    types::{AgentRole, TaskBinding},
};
use crate::plan::{OrchestratorRef, Plan};
use crate::service::hook_session_binding::{bind_reported_session, finish_session_binding};
use crate::service::plan::AttemptBindingRefusalKind as Refusal;
use crate::service::plan::{task_assignment::AssignmentRuntimeBinding, NewTask};
use crate::service::test_fixture::ServiceFixture;

const PROVIDER: &str = "resume-fixture";
const SESSION: &str = "own-session";
const OLD_NONCE: &str = "activated-nonce";

fn fixture() -> (ServiceFixture, String, String, String) {
    let (mut mux, owner) = MultiplexerState::new();
    mux.set_orchestrator_role(&owner).unwrap();
    let team = mux.resolve_or_mint_team_for_parent(&owner).unwrap().team_id;
    let workspace = mux.list_workspaces()[0].id.clone();
    let id = mux.create_tab(&workspace).unwrap();
    mux.set_tab_role(&id, AgentRole::Worker, Some(&owner))
        .unwrap();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some(PROVIDER.into());
    tab.agent_session_id = Some(SESSION.into());
    tab.session_binding_nonce = Some(OLD_NONCE.into());
    tab.reported_session_binding_nonce = Some(OLD_NONCE.into());
    tab.pty_id = Some("own-pty".into());
    tab.chat_view = true;
    tab.team_id = Some(team.clone());
    let f = ServiceFixture::new(mux);
    f.service
        .agent_registry
        .register_provider(Box::new(MockProvider::new(PROVIDER)));
    let store = &f.service.plan_store;
    let mut plan = Plan::new(
        "Resume fixture".into(),
        f.temp.path().display().to_string(),
        OrchestratorRef::from_tab(&owner),
    );
    plan.team_id = Some(team);
    store.save(&mut plan, 1).unwrap();
    let task = store
        .add_task(
            &plan.id,
            NewTask {
                name: "own work".into(),
                ..Default::default()
            },
            2,
        )
        .unwrap();
    store
        .assign_task_with_runtime_binding(
            &plan.id,
            &task,
            &id,
            None,
            Some("worker"),
            Some(&AssignmentRuntimeBinding {
                session_id: SESSION.into(),
                session_binding_nonce: OLD_NONCE.into(),
                provider: Some(PROVIDER.into()),
                model: None,
                session_model: None,
                reasoning_effort: None,
            }),
            None,
            3,
        )
        .unwrap();
    let attempt = store
        .inspect_task_for_test(&task)
        .unwrap()
        .task
        .execution_attempts[0]
        .id
        .clone();
    store
        .acknowledge_task_attempt(&plan.id, &task, &id, &attempt, 4)
        .unwrap();
    f.service.mux.write().get_tab_mut(&id).unwrap().task_binding = Some(TaskBinding {
        plan_id: Some(plan.id.clone()),
        task_id: Some(task.clone()),
        attempt_id: None,
        ..Default::default()
    });
    (f, id, plan.id, task)
}

fn attest(f: &ServiceFixture, id: &str) -> (String, SessionStartClaim) {
    let nonce = f
        .service
        .reserve_agent_launch_binding_nonce(id, Some(SESSION));
    let claim = bind_reported_session(
        &f.service.mux,
        &f.service.agent_registry,
        id,
        PROVIDER,
        SESSION,
        Some(&nonce),
    )
    .unwrap();
    assert!(claim.nonce_verified);
    assert!(!claim.changed);
    (nonce, claim)
}

async fn settle(f: &ServiceFixture, id: &str, nonce: &str, claim: SessionStartClaim) {
    let _ = finish_session_binding(
        &f.service,
        id,
        PROVIDER,
        SESSION,
        Some(nonce),
        Some(crate::session::lifecycle::AgentTypeWriteOrigin::Hook),
        "session.get",
        &serde_json::Value::Null,
        claim,
        crate::session::lifecycle::BindingSource::Hook,
        false,
    )
    .await
    .unwrap();
    let mux = f.service.mux.read();
    let tab = mux.get_tab(id).unwrap();
    assert_eq!(tab.agent_type.as_deref(), Some(PROVIDER));
    assert_eq!(tab.reported_session_binding_nonce.as_deref(), Some(nonce));
    assert!(tab.exit_suspected_at.is_none());
}

fn assert_refusal(result: Result<(), PlanError>, expected: Refusal) {
    match result {
        Err(PlanError::AttemptBindingRestoreRefused { kind, .. }) => assert_eq!(kind, expected),
        other => panic!("expected {expected:?}, got {other:?}"),
    }
}

#[tokio::test]
async fn authenticated_same_session_resume_refreshes_attempt_before_provider_switch_admission() {
    let (f, id, plan, task) = fixture();
    let before = f
        .service
        .plan_store
        .inspect_task_for_test(&task)
        .unwrap()
        .task;
    let (nonce, claim) = attest(&f, &id);
    assert!(f
        .service
        .authorize_provider_switch_binding(&id, PROVIDER, "target", &nonce)
        .is_err());
    assert_eq!(
        f.service
            .plan_store
            .inspect_task_for_test(&task)
            .unwrap()
            .task,
        before
    );
    drop(f.service.plan_store.take_committed_change(&plan));
    f.ui.0.lock().clear();
    settle(&f, &id, &nonce, claim).await;
    assert!(f
        .ui
        .0
        .lock()
        .iter()
        .any(|(event, body)| event == "plan-changed" && body["plan_id"] == plan));
    let after = f
        .service
        .plan_store
        .inspect_task_for_test(&task)
        .unwrap()
        .task;
    let old = &before.execution_attempts[0];
    let current = &after.execution_attempts[0];
    assert_eq!(after.execution_attempts.len(), 1);
    assert_eq!(after.status, before.status);
    assert_eq!(after.lane, before.lane);
    assert_eq!(after.interruption, before.interruption);
    let mut expected = old.clone();
    expected.session_binding_nonce = Some(nonce.clone());
    expected.binding_restorations = current.binding_restorations.clone();
    assert_eq!(current, &expected);
    assert_eq!(current.binding_restorations.len(), 1);
    let receipt = &current.binding_restorations[0];
    assert_eq!(
        receipt.old_nonce_digest,
        super::super::restore_binding::digest(OLD_NONCE.as_bytes())
    );
    assert_eq!(
        receipt.current_nonce_digest,
        super::super::restore_binding::digest(nonce.as_bytes())
    );
    let authority = f
        .service
        .authorize_provider_switch_binding(&id, PROVIDER, "target", &nonce)
        .unwrap()
        .unwrap();
    f.service
        .validate_provider_switch_binding(&id, Some(&authority))
        .unwrap();
    let duplicate = bind_reported_session(
        &f.service.mux,
        &f.service.agent_registry,
        &id,
        PROVIDER,
        SESSION,
        Some(&nonce),
    )
    .unwrap();
    f.ui.0.lock().clear();
    restore_attested_resume_attempt(&f.service, &id, PROVIDER, SESSION, &nonce, &duplicate, 8)
        .unwrap();
    assert!(!f
        .ui
        .0
        .lock()
        .iter()
        .any(|(event, _)| event == "plan-changed"));
    assert_eq!(
        f.service
            .plan_store
            .inspect_task_for_test(&task)
            .unwrap()
            .task
            .execution_attempts[0],
        *current
    );
}

#[test]
fn resumed_attempt_refresh_refuses_foreign_lineage_changed_owner_and_stale_attestation() {
    for invalid in [
        "lineage",
        "nonce",
        "owner",
        "stale",
        "unverified",
        "foreign",
        "unactivated",
        "ambiguous",
        "provider",
        "session",
        "stale-source",
    ] {
        let (f, id, plan, task) = fixture();
        let (nonce, claim) = attest(&f, &id);
        match invalid {
            "stale-source" => {}
            "owner" | "nonce" | "foreign" | "unactivated" | "ambiguous" | "provider"
            | "session" => f
                .service
                .plan_store
                .edit_plan_fixture(&plan, 5, |plan| {
                    let task = plan
                        .tasks
                        .iter_mut()
                        .find(|entry| entry.id == task)
                        .unwrap();
                    match invalid {
                        "owner" => task.interruption.owner_epoch += 1,
                        "nonce" => {
                            task.execution_attempts[0].session_binding_nonce =
                                Some("foreign-nonce".into())
                        }
                        "unactivated" => task.execution_attempts[0].acknowledged_at = None,
                        "provider" => {
                            task.execution_attempts[0].provider = Some("foreign-provider".into())
                        }
                        "session" => {
                            task.execution_attempts[0].session_id = Some("foreign-session".into())
                        }
                        "ambiguous" => {
                            let mut duplicate = task.execution_attempts[0].clone();
                            duplicate.id = "another-open-attempt".into();
                            task.execution_attempts.push(duplicate);
                        }
                        _ => task.execution_attempts[0].executor_tab_id = "foreign-tab".into(),
                    }
                    Ok(())
                })
                .unwrap(),
            "stale" => {
                f.service
                    .reserve_agent_launch_binding_nonce(&id, Some(SESSION));
            }
            _ => {
                let mut mux = f.service.mux.write();
                let tab = mux.get_tab_mut(&id).unwrap();
                if invalid == "lineage" {
                    tab.prior_session_binding_nonces[0].session_id = Some("foreign-session".into());
                } else {
                    tab.reported_session_binding_nonce = None;
                }
            }
        }
        let before = f
            .service
            .plan_store
            .inspect_task_for_test(&task)
            .unwrap()
            .task;
        let result = if invalid == "stale-source" {
            restore_resumed_attempt_binding(
                &f.service,
                AttemptBindingRestoreTarget {
                    plan_id: &plan,
                    task_id: &task,
                    attempt_id: &before.execution_attempts[0].id,
                    owner_epoch: before.interruption.owner_epoch,
                },
                &AuthenticatedPlanCaller {
                    tab_id: Some(id.clone()),
                    session_id: Some(SESSION.into()),
                    binding_nonce: Some(nonce.clone()),
                },
                "superseded-source-nonce",
                6,
            )
            .map(|_| ())
        } else {
            restore_attested_resume_attempt(&f.service, &id, PROVIDER, SESSION, &nonce, &claim, 6)
        };
        match invalid {
            "foreign" | "stale" => result.unwrap(),
            "owner" | "unactivated" => assert!(
                matches!(result, Err(PlanError::Io(reason)) if reason == "resumed task binding has no exact activated owner")
            ),
            "unverified" => assert!(
                matches!(result, Err(PlanError::Io(reason)) if reason == "resumed task binding attestation changed")
            ),
            "lineage" => assert_refusal(result, Refusal::LineageSessionMismatch),
            "nonce" => assert_refusal(result, Refusal::LineageOldNonceNotUnique),
            "ambiguous" => assert_refusal(result, Refusal::AttemptNotUnique),
            "provider" | "session" => assert_refusal(result, Refusal::AttemptAuthorityInvalid),
            "stale-source" => assert_refusal(result, Refusal::CurrentBindingRequired),
            _ => unreachable!(),
        }
        assert_eq!(
            f.service
                .plan_store
                .inspect_task_for_test(&task)
                .unwrap()
                .task,
            before,
            "{invalid}"
        );
        assert!(
            f.service
                .authorize_provider_switch_binding(&id, PROVIDER, "target", &nonce)
                .is_err(),
            "{invalid}"
        );
    }
}

#[tokio::test]
async fn suspected_exit_and_terminal_view_resume_finish_after_identity_commit() {
    for chat_view in [true, false] {
        let (f, id, _, task) = fixture();
        let (nonce, claim) = attest(&f, &id);
        {
            let mut mux = f.service.mux.write();
            let tab = mux.get_tab_mut(&id).unwrap();
            tab.chat_view = chat_view;
            tab.exit_suspected_at = Some(std::time::Instant::now());
        }
        settle(&f, &id, &nonce, claim).await;
        let after = f
            .service
            .plan_store
            .inspect_task_for_test(&task)
            .unwrap()
            .task;
        assert_eq!(
            after.execution_attempts[0].session_binding_nonce.as_deref(),
            Some(nonce.as_str())
        );
        assert_eq!(after.execution_attempts[0].binding_restorations.len(), 1);
        assert!(f
            .service
            .authorize_provider_switch_binding(&id, PROVIDER, "target", &nonce)
            .unwrap()
            .is_some());
    }
}

#[tokio::test]
async fn non_resume_task_worker_hook_finishes_without_refreshing_the_attempt() {
    for changed in ["provider", "cwd"] {
        let (f, id, _, task) = fixture();
        let nonce = f.service.reserve_agent_launch_binding_nonce(&id, None);
        let claim = bind_reported_session(
            &f.service.mux,
            &f.service.agent_registry,
            &id,
            PROVIDER,
            SESSION,
            Some(&nonce),
        )
        .unwrap();
        {
            let mut mux = f.service.mux.write();
            let tab = mux.get_tab_mut(&id).unwrap();
            if changed == "provider" {
                tab.agent_type = None;
            } else {
                tab.cwd = Some("/changed/after-claim".into());
            }
        }
        let before = f
            .service
            .plan_store
            .inspect_task_for_test(&task)
            .unwrap()
            .task;
        restore_attested_resume_attempt(&f.service, &id, PROVIDER, SESSION, &nonce, &claim, 6)
            .unwrap();
        let _ = finish_session_binding(
            &f.service,
            &id,
            PROVIDER,
            SESSION,
            Some(&nonce),
            Some(crate::session::lifecycle::AgentTypeWriteOrigin::Hook),
            "session.get",
            &serde_json::Value::Null,
            claim,
            crate::session::lifecycle::BindingSource::Hook,
            false,
        )
        .await
        .unwrap();
        assert_eq!(
            f.service
                .plan_store
                .inspect_task_for_test(&task)
                .unwrap()
                .task,
            before
        );
    }
}

#[tokio::test]
async fn ineligible_attempt_refresh_never_aborts_verified_session_settlement() {
    for invalid in [
        "unacknowledged",
        "blocked",
        "interrupted",
        "continuation",
        "canonical",
        "nonrepository",
        "mesh",
        "competition",
        "trimmed",
    ] {
        let (f, id, plan, task) = fixture();
        let (nonce, claim) = attest(&f, &id);
        f.service
            .plan_store
            .edit_plan_fixture(&plan, 5, |plan| {
                let task = plan
                    .tasks
                    .iter_mut()
                    .find(|entry| entry.id == task)
                    .unwrap();
                let attempt = &mut task.execution_attempts[0];
                match invalid {
                    "unacknowledged" => attempt.acknowledged_at = None,
                    "blocked" => task.status = crate::plan::TaskStatus::Blocked,
                    "interrupted" => task.interruption.handoff_required = true,
                    "continuation" => {
                        attempt.continuation.epoch = 1;
                        attempt.continuation.state = Some("pending".into());
                    }
                    "canonical" => {
                        attempt.placement = crate::plan::WorkerPlacement::CanonicalWriter
                    }
                    "nonrepository" => {
                        attempt.placement = crate::plan::WorkerPlacement::NonRepository
                    }
                    "mesh" => attempt.mesh_peer = Some("foreign-peer".into()),
                    "competition" => attempt.competition_group_id = Some("competition".into()),
                    _ => {}
                }
                Ok(())
            })
            .unwrap();
        if invalid == "trimmed" {
            f.service
                .mux
                .write()
                .get_tab_mut(&id)
                .unwrap()
                .prior_session_binding_nonces
                .remove(0);
        }
        let before = f
            .service
            .plan_store
            .inspect_task_for_test(&task)
            .unwrap()
            .task;
        let refusal =
            restore_attested_resume_attempt(&f.service, &id, PROVIDER, SESSION, &nonce, &claim, 6);
        match invalid {
            "unacknowledged" => assert!(
                matches!(refusal, Err(PlanError::Io(reason)) if reason == "resumed task binding has no exact activated owner")
            ),
            "blocked" | "interrupted" => assert_refusal(refusal, Refusal::TaskOwnershipMismatch),
            "trimmed" => assert_refusal(refusal, Refusal::LineageOldNonceNotUnique),
            _ => assert_refusal(refusal, Refusal::AttemptAuthorityInvalid),
        }
        settle(&f, &id, &nonce, claim).await;
        assert_eq!(
            f.service
                .plan_store
                .inspect_task_for_test(&task)
                .unwrap()
                .task,
            before,
            "{invalid}"
        );
        assert!(
            f.service
                .authorize_provider_switch_binding(&id, PROVIDER, "target", &nonce)
                .is_err(),
            "{invalid}"
        );
    }
}

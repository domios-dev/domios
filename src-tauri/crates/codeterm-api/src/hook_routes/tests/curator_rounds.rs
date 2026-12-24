use super::*;
use codeterm_orchestration::traits::{CuratorAuthorityExt, CuratorEventsExt, CuratorExt};
use codeterm_service_core::cron::store::{
    commit, CronChange, CronRunInfo, CronRunStatus, Prepared,
};
use codeterm_service_core::plan::{CuratorRun, OrchestratorRef, Plan};
use codeterm_service_core::plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use codeterm_service_core::service::role_policy;
use codeterm_service_core::service::test_fixture::ServiceFixture;
use codeterm_service_core::service::AuthenticatedPlanCaller;

const PROVIDER: &str = "curator-hook-fixture";
const SESSION: &str = "curator-own-session";
const NONCE: &str = "curator-own-nonce";

#[derive(Clone, Copy, PartialEq, Eq)]
enum JourneyMode {
    Finish,
    ClosedTab,
    ManualDeadline,
    AutonomousDeadline,
}

async fn journey(mode: JourneyMode) {
    let finish = mode == JourneyMode::Finish;
    let deadline = matches!(
        mode,
        JourneyMode::ManualDeadline | JourneyMode::AutonomousDeadline
    );
    let (mut mux, tab_id) = MultiplexerState::new();
    let workspace = mux.list_workspaces()[0].id.clone();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.role = Some(codeterm_service_core::multiplexer::types::AgentRole::Manager);
    tab.role_profile = Some("curator".into());
    tab.agent_type = Some(PROVIDER.into());
    tab.session_binding_nonce = Some(NONCE.into());
    tab.pty_id = Some("fixture-pty".into());
    codeterm_orchestration::register_orchestration();
    let fixture = ServiceFixture::new(mux);
    let storage = crate::cron_routes::off_runtime_gate::StorageCron::open();
    let mut state = crate::test_support::app_state(&fixture);
    state.cron = storage.cron.clone();
    state.cron_wake = storage.wake.clone();
    assert!(fixture.service.set_ext(state.cron.clone()).is_ok());
    assert!(fixture.service.set_ext(state.cron_wake.clone()).is_ok());
    fixture.service.start_curator_events().unwrap();
    let transcript = fixture
        .temp
        .path()
        .canonicalize()
        .unwrap()
        .join(format!("{SESSION}.jsonl"));
    std::fs::write(&transcript, "").unwrap();
    let manifest = serde_json::json!({
        "id": PROVIDER, "version": "0.1.0", "displayName": "Curator hook fixture"
    })
    .to_string();
    let source = format!(
        r#"module.exports.default = {{
            sessionExists(_cwd, session) {{ return session === {}; }},
            sessionFilePath() {{ return {}; }},
            parseSessionDelta(chunk) {{ return {{ messages: chunk.trim().split('\n').filter(Boolean).map(JSON.parse) }}; }}
        }};"#,
        serde_json::to_string(SESSION).unwrap(),
        serde_json::to_string(&transcript.to_string_lossy()).unwrap(),
    );
    let vm =
        Arc::new(PluginVm::from_source_with(PROVIDER, source, Some(manifest.clone())).unwrap());
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            serde_json::from_str::<PluginManifest>(&manifest).unwrap(),
            vm,
        )));
    let now = fixture.service.curator_now().unwrap();
    let mut plan = Plan::new(
        "Hook journey".into(),
        fixture.temp.path().display().to_string(),
        OrchestratorRef::default(),
    );
    plan.team_id = Some("fixture-team".into());
    plan.mode = codeterm_service_core::plan::PlanMode::Execution;
    plan.control_loop.running = Some(CuratorRun {
        number: 1,
        started_at: now,
        ..Default::default()
    });
    fixture.service.plan_store.save(&mut plan, now).unwrap();
    let mut job = storage.create("Curator hook journey", &workspace);
    job.role = Some("curator".into());
    job.task = plan.id.clone();
    commit(&state.cron, |_| {
        Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
    })
    .unwrap();
    let run = CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: None,
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        cancel_reason: None,
        run_id: "fixture-run".into(),
        started_at: now,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: Some(tab_id.clone()),
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
    };
    commit(&state.cron, |store| {
        store.prepare_record_run(&job.id, run.clone())
    })
    .unwrap();
    state
        .cron
        .lock()
        .register_tab(&tab_id, &job.id, "fixture-run");
    let policy = role_policy::resolve(Some("curator")).unwrap();
    policy
        .spawned(&fixture.service, &job, &tab_id, "fixture-run", now)
        .unwrap();
    fixture
        .service
        .agent_run_pty_map
        .lock()
        .insert(tab_id.clone(), "fixture-pty".into());
    fixture
        .service
        .run_watcher
        .register_cron_for_test(
            fixture.service.clone(),
            "fixture-pty".into(),
            tab_id.clone(),
            job.id.clone(),
            "fixture-run".into(),
            900,
        )
        .unwrap();
    let response = hook_session_start(AxumState(state.clone()), Path(tab_id.clone()), HeaderMap::new(),
        OptionalJson(Some(serde_json::json!({"provider_id":PROVIDER,"session_id":SESSION,"binding_nonce":NONCE,"source":"startup"})))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let claimed = fixture
        .service
        .plan_store
        .get(&plan.id)
        .unwrap()
        .control_loop
        .running
        .unwrap();
    assert_eq!(claimed.session_id.as_deref(), Some(SESSION));
    assert_eq!(claimed.binding_nonce.as_deref(), Some(NONCE));
    let mut caller = AuthenticatedPlanCaller {
        tab_id: Some(tab_id.clone()),
        session_id: None,
        binding_nonce: Some(NONCE.into()),
    };
    caller.binding_nonce = Some("foreign".into());
    assert!(fixture.service.curator_identity(&caller).is_err());
    caller.binding_nonce = Some(NONCE.into());
    caller.session_id = Some("foreign-session".into());
    assert!(fixture.service.curator_identity(&caller).is_err());
    caller.session_id = None;
    if deadline {
        let (owner, team) = {
            let mut mux = fixture.service.mux.write();
            let owner = mux.create_tab(&workspace).unwrap();
            mux.set_orchestrator_role(&owner).unwrap();
            let team = mux.resolve_or_mint_team_for_parent(&owner).unwrap().team_id;
            let tab = mux.get_tab_mut(&owner).unwrap();
            tab.agent_type = Some(PROVIDER.into());
            tab.agent_session_id = Some("owner-session".into());
            tab.agent_session_model = Some("owner-model".into());
            tab.session_binding_nonce = Some("owner-nonce".into());
            tab.reported_session_binding_nonce = Some("owner-nonce".into());
            tab.pty_id = Some("owner-pty".into());
            tab.chat_view = true;
            assert!(codeterm_service_core::service::plan_reconcile::tab_has_live_agent(tab));
            mux.get_tab_mut(&tab_id).unwrap().team_id = Some(team.clone());
            (owner, team)
        };
        let mut job = state.cron.lock().get(&job.id).unwrap().clone();
        job.team_id = Some(team.clone());
        job.protected = true;
        job.oneshot = true;
        commit(&state.cron, |_| {
            Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
        })
        .unwrap();
        fixture
            .service
            .plan_store
            .edit_plan_fixture(&plan.id, now, |plan| {
                plan.mode = codeterm_service_core::plan::PlanMode::Execution;
                plan.team_id = Some(team.clone());
                plan.owner = OrchestratorRef::from_tab(&owner);
                plan.owner.session_id = Some("owner-session".into());
                plan.control_loop.cron_id = Some(job.id.clone());
                Ok(())
            })
            .unwrap();
    } else if finish {
        let (owner, team) = {
            let mut mux = fixture.service.mux.write();
            let owner = mux.create_tab(&workspace).unwrap();
            mux.set_orchestrator_role(&owner).unwrap();
            let team = mux.resolve_or_mint_team_for_parent(&owner).unwrap().team_id;
            let tab = mux.get_tab_mut(&owner).unwrap();
            tab.agent_type = Some(PROVIDER.into());
            tab.agent_session_model = Some("owner-model".into());
            tab.chat_view = true;
            mux.get_tab_mut(&tab_id).unwrap().team_id = Some(team.clone());
            (owner, team)
        };
        let _owner_deliveries =
            fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
        assert!(
            codeterm_service_core::service::plan_reconcile::tab_has_live_agent(
                fixture.service.mux.read().get_tab(&owner).unwrap()
            )
        );
        let mut job = state.cron.lock().get(&job.id).unwrap().clone();
        job.team_id = Some(team.clone());
        job.protected = true;
        job.oneshot = true;
        commit(&state.cron, |_| {
            Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
        })
        .unwrap();
        fixture
            .service
            .plan_store
            .edit_plan_fixture(&plan.id, now, |plan| {
                plan.team_id = Some(team.clone());
                plan.owner = OrchestratorRef::from_tab(&owner);
                plan.owner.session_id = Some("owner-session".into());
                plan.control_loop.cron_id = Some(job.id.clone());
                Ok(())
            })
            .unwrap();
        let service = fixture.service.clone();
        codeterm_service_core::service::blocking::run(move || {
            service.curator_finish(&caller, "NEXT: 2h | bounded fixture\nMOVE: inspect fixture [task_fixture]\nRETRO: + observed fixture [task_fixture]\nASKED: none", 7200, now)
        })
        .await
        .unwrap();
        fixture.service.reconcile_curator_for_test(&plan.id, now);
        let finished = fixture.service.plan_store.get(&plan.id).unwrap();
        assert!(finished.control_loop.running.is_none());
        assert_eq!(finished.control_loop.next_at, Some(now + 7_200_000));
        assert_eq!(
            finished
                .control_loop
                .last_round
                .unwrap()
                .outcome
                .to_string(),
            "done"
        );
    } else {
        assert!(fixture
            .service
            .curator_finish(&caller, "invalid", 7200, now)
            .is_err());
    }
    let (settled, receipt) = std::sync::mpsc::channel();
    let mux = fixture.service.mux.clone();
    let closed_tab = tab_id.clone();
    let listener = fixture.ui.listen("cron-run-finished", move |_| {
        if mux.read().get_tab(&closed_tab).is_none() {
            let _ = settled.send(());
        }
    });
    let deadline_at = now + codeterm_service_core::plan::CURATOR_TIMEOUT_MS;
    if mode == JourneyMode::AutonomousDeadline {
        storage
            .clock
            .advance_ms(codeterm_service_core::plan::CURATOR_TIMEOUT_MS - 1);
        assert!(
            fixture
                .service
                .plan_store
                .get(&plan.id)
                .unwrap()
                .control_loop
                .running
                .is_some(),
            "round must not settle before its exact deadline"
        );
        storage.clock.advance_ms(1);
    } else if mode == JourneyMode::ManualDeadline {
        fixture
            .service
            .reconcile_curator_for_test(&plan.id, deadline_at);
    } else if finish {
        assert!(fixture.service.mux.read().get_tab(&tab_id).is_some());
        let final_message = serde_json::json!({
            "role": "assistant", "uuid": "own-final-answer",
            "blocks": [{"kind": "text", "data": {"text": "Curator fixture completed"}}]
        });
        std::fs::write(&transcript, format!("{final_message}\n")).unwrap();
        fixture.service.run_watcher.observe_provider_turn_end(
            &fixture.service,
            &tab_id,
            NONCE,
            true,
        );
    } else {
        fixture.service.close_tab(&tab_id).unwrap();
    }
    tokio::task::spawn_blocking(move || receipt.recv_timeout(Duration::from_secs(10)))
        .await
        .unwrap()
        .expect("Cron finalizer closed the original tab");
    fixture.ui.unlisten(listener);
    if mode == JourneyMode::ManualDeadline {
        fixture
            .service
            .reconcile_curator_for_test(&plan.id, deadline_at);
    } else if mode == JourneyMode::AutonomousDeadline {
        let cron = state.cron.clone();
        let wake = state.cron_wake.clone();
        let job_id = job.id.clone();
        tokio::task::spawn_blocking(move || {
            let until = std::time::Instant::now() + Duration::from_secs(10);
            loop {
                let observed = wake.observe();
                let armed = cron
                    .lock()
                    .get(&job_id)
                    .is_some_and(|job| job.enabled && job.next_run.is_some());
                if armed {
                    break;
                }
                let remaining = until.saturating_duration_since(std::time::Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "deadline settlement must re-arm the curator cron without an explicit read"
                );
                wake.wait_after(observed, remaining);
            }
        })
        .await
        .unwrap();
    }
    assert!(fixture.service.mux.read().get_tab(&tab_id).is_none());
    let closed = fixture.service.plan_store.get(&plan.id).unwrap();
    assert!(closed.control_loop.running.is_none());
    if finish {
        assert_eq!(closed.control_loop.next_at, Some(now + 7_200_000));
    }
    let round = closed.control_loop.last_round.unwrap();
    assert_eq!(
        round.outcome.to_string(),
        if finish { "done" } else { "partial" }
    );
    let cron_run = state
        .cron
        .lock()
        .get(&job.id)
        .unwrap()
        .last_run
        .clone()
        .unwrap();
    assert_eq!(
        cron_run.status,
        if finish {
            CronRunStatus::Success
        } else {
            CronRunStatus::Failed
        }
    );
    assert_eq!(cron_run.session_id.as_deref(), Some(SESSION));
    if deadline {
        assert_eq!(round.reason, "deadline");
        assert_eq!(closed.control_loop.next_at, Some(deadline_at + 2_700_000));
        let cron = state.cron.lock();
        let job = cron.get(&job.id).unwrap();
        assert!(job.enabled);
        assert_eq!(job.next_run, closed.control_loop.next_at);
        assert!(fixture.service.mux.read().get_tab(&tab_id).is_none());
    } else if !finish {
        assert_eq!(round.reason, "tab_closed");
        assert_eq!(
            state
                .cron
                .lock()
                .get(&job.id)
                .unwrap()
                .last_run
                .as_ref()
                .unwrap()
                .status,
            CronRunStatus::Failed
        );
    }
    fixture
        .service
        .run_watcher
        .mark_completed_externally("fixture-pty");
}

#[tokio::test]
async fn curator_hook_journey_binds_claim_and_finishes_without_session_env() {
    journey(JourneyMode::Finish).await;
}

#[tokio::test]
async fn curator_hook_journey_settles_closed_tab_after_refused_finish() {
    journey(JourneyMode::ClosedTab).await;
}

#[tokio::test]
async fn curator_hook_journey_deadline_settles_partial_closes_and_rearms() {
    journey(JourneyMode::ManualDeadline).await;
}

#[tokio::test]
async fn curator_hook_journey_deadline_settles_autonomously_without_event() {
    journey(JourneyMode::AutonomousDeadline).await;
}

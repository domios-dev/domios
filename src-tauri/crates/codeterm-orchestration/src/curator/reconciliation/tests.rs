use super::*;
use crate::test_fixture::ServiceFixture;
use crate::traits::*;
use codeterm_service_core::cron::store::{
    commit, CronChange, CronRunInfo, CronRunStatus, CronStore, Prepared,
};
use codeterm_service_core::plan::{CuratorFailure, CuratorWindow, PlanMode};
use codeterm_service_core::service::curator_runtime::CuratorTabs;
use codeterm_service_core::service::AuthenticatedPlanCaller;
use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::sync::{mpsc, Barrier};
use std::time::Duration;

const NOW: u64 = 1_700_000_000_000;
const DEADLINE: Duration = Duration::from_secs(3);

mod restart_recovery;
mod scheduler_recovery;
mod status_and_wake;

#[test]
fn session_owned_access_loss_ends_visible_round_and_rearms_its_cron() {
    use codeterm_provider_signals::{ApiErrorKind, SessionObservations};
    use codeterm_service_core::agent::chat_types::RichMessage;

    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let state = service.control_loop_show(&id).unwrap();
    let job_id = state.cron_id.unwrap();
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let tab = {
        let mut mux = service.mux.write();
        let workspace = mux.find_workspace_for_tab(&owner).unwrap();
        let tab = mux.create_tab(&workspace).unwrap();
        mux.link_pty(&tab, "curator-visible-pty".into());
        let current = mux.get_tab_mut(&tab).unwrap();
        current.role_profile = Some("curator".into());
        current.agent_type = Some("provider-neutral".into());
        current.agent_session_id = Some("own-session".into());
        current.session_binding_nonce = Some("own-nonce".into());
        current.reported_session_binding_nonce = Some("own-nonce".into());
        tab
    };
    let mut job = cron.lock().get(&job_id).unwrap().clone();
    job.last_run = Some(CronRunInfo {
        scheduled_occurrence_at: None,
        fired_at: None,
        late_by_ms: None,
        provider: None,
        owner_instance_id: None,
        run_id: "access-loss-run".into(),
        started_at: NOW,
        finished_at: None,
        status: CronRunStatus::Running,
        tab_id: Some(tab.clone()),
        session_id: None,
        cwd: None,
        summary: None,
        report_delivery: None,
        cancel_reason: None,
    });
    commit(&cron, |_| {
        Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
    })
    .unwrap();
    cron.lock().register_tab(&tab, &job_id, "access-loss-run");
    service
        .run_watcher
        .bind_cron_witness_for_test(
            service,
            "curator-visible-pty".into(),
            tab.clone(),
            job_id.clone(),
            "access-loss-run".into(),
        )
        .unwrap();
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.running = Some(codeterm_service_core::plan::CuratorRun {
                number: 1,
                tab_id: Some(tab.clone()),
                run_id: Some("access-loss-run".into()),
                started_at: NOW,
                ..Default::default()
            });
            plan.control_loop.next_at = None;
            Ok(())
        })
        .unwrap();
    service
        .ext::<CuratorTabs>()
        .0
        .write()
        .insert(tab.clone(), id.clone());
    assert!(!service.agent_run_pty_map.lock().contains_key(&tab));
    service.bind_curator_session(&tab).unwrap();
    let watched = service
        .run_watcher
        .cron_launch_exit_eligibility(service, "curator-visible-pty")
        .is_some();
    let observation = |session: &str| RichMessage {
        provider_session_id: Some(session.into()),
        provider_observations: Some(SessionObservations {
            api_error: Some(ApiErrorKind::Authentication),
            ..Default::default()
        }),
        ..Default::default()
    };
    codeterm_service_core::service::provider_signals::apply(
        service,
        &tab,
        "own-session",
        "own-nonce",
        &[observation("foreign")],
    );
    service.reconcile_curator_for_test(&id, NOW + 1);
    assert!(service
        .plan_store
        .get(&id)
        .unwrap()
        .control_loop
        .running
        .is_some());
    let (finished, receipt) = mpsc::sync_channel(1);
    let listener = fixture.ui.listen("cron-run-finished", move |_| {
        let _ = finished.try_send(());
    });
    codeterm_service_core::service::provider_signals::apply(
        service,
        &tab,
        "own-session",
        "own-nonce",
        &[observation("own-session")],
    );
    service.reconcile_curator_for_test(&id, NOW + 2);
    let ended = service.plan_store.get(&id).unwrap().control_loop;
    assert!(
        ended.running.is_none(),
        "access loss must end the round without waiting for its deadline"
    );
    let round = ended.last_round.unwrap();
    assert_eq!(round.outcome, codeterm_types::plan::CuratorOutcome::Failed);
    assert_eq!(round.reason, "provider_access_lost");
    assert_eq!(round.duration_ms, 2);
    assert!(
        watched,
        "the visible lifecycle PTY must own a watcher even without the hidden-run map"
    );
    receipt.recv_timeout(DEADLINE).unwrap();
    assert!(service.mux.read().get_tab(&tab).is_none());
    assert!(service.mux.read().get_tab(&owner).is_some());
    fixture.ui.unlisten(listener);
    assert!(cron.lock().get_tab_owner(&tab).is_none());
    assert_eq!(
        cron.lock()
            .get(&job_id)
            .unwrap()
            .last_run
            .as_ref()
            .unwrap()
            .status,
        CronRunStatus::Failed
    );
    assert!(service
        .run_watcher
        .cron_launch_exit_eligibility(service, "curator-visible-pty")
        .is_none());
    service.reconcile_curator_for_test(&id, NOW + 3);
    let resumed = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(resumed.consecutive_failures, 1);
    assert!(resumed.owner_heartbeat());
    assert!(resumed
        .next_at
        .is_some_and(|next| next > NOW && next <= NOW + 2 + 7_200_000));
    assert_eq!(cron.lock().get(&job_id).unwrap().next_run, resumed.next_at);
    assert!(cron.lock().get(&job_id).unwrap().enabled);
}

#[test]
fn restored_orchestrator_recovers_unbound_fallback_only_while_runtime_is_live() {
    use codeterm_service_core::multiplexer::types::TabBacking;
    use codeterm_service_core::service::agent_runtime::engine;

    let (fixture, id, _) = fixture(false);
    let service = &fixture.service;
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let prepared = {
        let mut mux = service.mux.write();
        let tab = mux.get_tab_mut(&owner).unwrap();
        tab.backing = TabBacking::ChatBackend {
            plugin_id: "provider-neutral".into(),
            session_id: "owner-session".into(),
        };
        tab.pty_id = None;
        tab.restored_from_snapshot = true;
        tab.agent_runtime_state = Some(serde_json::json!({"state":"loaded"}));
        tab.clone()
    };
    assert!(engine::for_tab(&owner).is_none());
    assert!(super::super::scheduling::resolve_mirror(&prepared).is_err());
    let absent = service.control_loop_show(&id).unwrap();
    assert_eq!(
        absent.fallback_reason,
        Some(CuratorFailure::OrchestratorUnbound)
    );
    assert!(absent.owner_heartbeat());

    let live = engine::test_support::live_runtime(&prepared);
    assert!(super::super::scheduling::resolve_mirror(&prepared).is_ok());
    let recovered = service.control_loop_show(&id).unwrap();
    assert_eq!(recovered.fallback_reason, None);
    assert!(!recovered.owner_heartbeat());
    assert!(absent.cron_id.is_none());
    assert!(recovered.cron_id.is_some());
    assert_eq!(absent.next_at, None);
    assert!(recovered.next_at.is_some());

    for reason in [
        CuratorFailure::ProviderUnavailable,
        CuratorFailure::MirrorUnavailable,
        CuratorFailure::ProfileUnavailable,
        CuratorFailure::LaunchFailed,
        CuratorFailure::ConsecutiveFailures,
    ] {
        service
            .plan_store
            .edit_plan_fixture(&id, NOW, |plan| {
                plan.control_loop.fallback_reason = Some(reason);
                Ok(())
            })
            .unwrap();
        assert_eq!(
            service.control_loop_show(&id).unwrap().fallback_reason,
            Some(reason)
        );
    }

    drop(live);
    assert!(super::super::scheduling::resolve_mirror(&prepared).is_err());
    let lost = service.control_loop_show(&id).unwrap();
    assert_eq!(
        lost.fallback_reason,
        Some(CuratorFailure::OrchestratorUnbound)
    );
    assert!(lost.owner_heartbeat());
    // Storage never holds the 7-day counts; show projects them from round rows.
    let mut stored = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(
        stored.counts_7d,
        codeterm_service_core::plan::CuratorCounts::default()
    );
    assert_eq!(stored.status_reason, None);
    assert_eq!(
        lost.status_reason.as_deref(),
        Some("Orchestrator is not connected")
    );
    stored.counts_7d = lost.counts_7d.clone();
    stored.status_reason = lost.status_reason.clone();
    assert_eq!(stored, lost);
}

fn fixture(running_cron: bool) -> (ServiceFixture, String, codeterm_service_core::CronState) {
    fixture_with_clock(
        running_cron,
        codeterm_service_core::cron::clock::MockClock::starting_at(NOW),
    )
}

fn fixture_with_clock(
    running_cron: bool,
    clock: Arc<codeterm_service_core::cron::clock::MockClock>,
) -> (ServiceFixture, String, codeterm_service_core::CronState) {
    let (fixture, id, _, owner) = crate::test_fixture::plan_authority_fixture();
    let service = &fixture.service;
    let owner = owner.tab_id.unwrap();
    let cron = Arc::new(Mutex::new(CronStore::new_with_path_and_clock(
        fixture.temp.path().join("crons.json"),
        clock,
    )));
    assert!(service.set_ext(cron.clone()).is_ok());
    service.agent_registry.register_provider(Box::new(
        codeterm_service_core::agent::test_provider::MockProvider::new("provider-neutral"),
    ));
    service
        .mux
        .write()
        .get_tab_mut(&owner)
        .unwrap()
        .agent_session_model = Some("fixture-model".into());
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.mode = PlanMode::Execution;
            Ok(())
        })
        .unwrap();
    if running_cron {
        let state = service.control_loop_show(&id).unwrap();
        let job_id = state.cron_id.unwrap();
        let mut job = cron.lock().get(&job_id).unwrap().clone();
        job.last_run = Some(CronRunInfo {
            scheduled_occurrence_at: None,
            fired_at: None,
            late_by_ms: None,
            provider: None,
            owner_instance_id: None,
            run_id: "running-round".into(),
            started_at: NOW,
            finished_at: None,
            status: CronRunStatus::Running,
            tab_id: Some(owner.clone()),
            session_id: None,
            cwd: None,
            summary: None,
            report_delivery: None,
            cancel_reason: None,
        });
        commit(&cron, |_| {
            Ok(Prepared::new(CronChange::Patch(job.clone()), ()))
        })
        .unwrap();
        cron.lock().register_tab(&owner, &job_id, "running-round");
    }
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.cron_id = None;
            plan.control_loop.next_at = None;
            Ok(())
        })
        .unwrap();
    fixture.ui.0.lock().clear();
    (fixture, id, cron)
}

#[derive(Clone, Copy, Debug)]
enum Repair {
    Read,
    Event,
    Notification,
}

fn concurrent_repairs(second: Repair, running_cron: bool) {
    let (fixture, id, cron) = fixture(running_cron);
    let service = &fixture.service;
    let before = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(before.next_at, None);
    assert_eq!(before.cron_id, None);
    let (snapshot_tx, snapshot_rx) = mpsc::channel();
    let (contended_tx, contended_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Mutex::new(release_rx);
    let first = AtomicBool::new(true);
    let boundary = service.ext_or_init(test_boundary::Boundary::default);
    *boundary.0.lock() = Some(Arc::new(test_boundary::Probe {
        plan_id: id.clone(),
        snapshot: Arc::new(move || {
            if first.swap(false, Ordering::SeqCst) {
                snapshot_tx.send(()).unwrap();
                release_rx.lock().recv_timeout(DEADLINE).unwrap();
            }
        }),
        contended: Arc::new(move || {
            contended_tx.send(()).unwrap();
        }),
    }));
    let start = Barrier::new(3);
    std::thread::scope(|scope| {
        let read = scope.spawn(|| {
            start.wait();
            service.control_loop_show(&id).unwrap()
        });
        let repair = scope.spawn(|| {
            start.wait();
            match second {
                Repair::Read => {
                    service.control_loop_show(&id).unwrap();
                }
                Repair::Event => service.reconcile_curator_for_test(&id, NOW),
                Repair::Notification => service.clear_notifications(None),
            }
        });
        start.wait();
        let snapshot = snapshot_rx.recv_timeout(DEADLINE);
        let contended = contended_rx.recv_timeout(DEADLINE);
        let _ = release_tx.send(());
        read.join().unwrap();
        repair.join().unwrap();
        assert!(
            snapshot.is_ok(),
            "first snapshot: {second:?}, running={running_cron}"
        );
        assert!(
            contended.is_ok(),
            "second caller contends: {second:?}, running={running_cron}"
        );
    });
    *boundary.0.lock() = None;
    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(
        state.next_at,
        Some(NOW + CuratorWindow::HOST.delay(None) * 1000)
    );
    assert!(state.cron_id.is_some());
    assert_eq!(state.last_round, before.last_round);
    assert_eq!(state.running, before.running);
    let jobs = cron
        .lock()
        .list()
        .iter()
        .filter(|job| job.protected && job.task == id)
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(
        jobs.len(),
        1,
        "no orphan cron: {second:?}, running={running_cron}"
    );
    assert!(jobs[0].enabled);
    assert_eq!(Some(&jobs[0].id), state.cron_id.as_ref());
    assert_eq!(jobs[0].next_run, state.next_at);
    if running_cron {
        assert!(cron.lock().is_job_running(&jobs[0].id));
    }
    let events = fixture.ui.0.lock().clone();
    for _ in 0..3 {
        assert_eq!(service.control_loop_show(&id).unwrap(), state);
    }
    assert_eq!(*fixture.ui.0.lock(), events);
    assert_eq!(
        cron.lock()
            .list()
            .iter()
            .filter(|job| job.protected && job.task == id)
            .count(),
        1
    );
}

#[test]
fn curator_concurrent_read_repairs_publish_one_protected_cron() {
    concurrent_repairs(Repair::Read, false);
}

#[test]
fn curator_event_and_read_repairs_share_the_plan_gate() {
    concurrent_repairs(Repair::Event, false);
}

#[test]
fn curator_notification_and_read_repairs_share_the_plan_gate() {
    concurrent_repairs(Repair::Notification, false);
}

#[test]
fn curator_concurrent_repairs_reuse_the_running_protected_cron() {
    for second in [Repair::Read, Repair::Event, Repair::Notification] {
        concurrent_repairs(second, true);
    }
}

#[test]
fn curator_spawn_keeps_its_tab_index_against_a_reconcile_on_an_older_snapshot() {
    let (mux, tab) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let service = &fixture.service;
    let cron = Arc::new(Mutex::new(CronStore::new_with_path_and_clock(
        fixture.temp.path().join("crons.json"),
        codeterm_service_core::cron::clock::MockClock::starting_at(NOW),
    )));
    assert!(service.set_ext(cron).is_ok());
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let mut plan = codeterm_service_core::plan::Plan::new(
        "Spawn ordering".into(),
        fixture.temp.path().display().to_string(),
        Default::default(),
    );
    plan.team_id = Some("fixture-team".into());
    plan.control_loop.running = Some(codeterm_service_core::plan::CuratorRun {
        number: 1,
        started_at: NOW,
        ..Default::default()
    });
    service.plan_store.save(&mut plan, NOW).unwrap();
    let id = plan.id.clone();
    let (snapshot_tx, snapshot_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Mutex::new(release_rx);
    let (progress_tx, progress_rx) = mpsc::channel();
    let contended_tx = progress_tx.clone();
    let first = AtomicBool::new(true);
    let boundary = service.ext_or_init(test_boundary::Boundary::default);
    *boundary.0.lock() = Some(Arc::new(test_boundary::Probe {
        plan_id: id.clone(),
        snapshot: Arc::new(move || {
            if first.swap(false, Ordering::SeqCst) {
                snapshot_tx.send(()).unwrap();
                release_rx.lock().recv_timeout(DEADLINE).unwrap();
            }
        }),
        contended: Arc::new(move || {
            let _ = contended_tx.send("contended");
        }),
    }));
    std::thread::scope(|scope| {
        let reconcile = scope.spawn(|| service.reconcile_curator_for_test(&id, NOW));
        assert!(snapshot_rx.recv_timeout(DEADLINE).is_ok());
        let spawn = scope.spawn(|| {
            let spawned = service.curator_spawned(&id, &tab, "run", NOW);
            let _ = progress_tx.send("spawned");
            spawned
        });
        let progress = progress_rx.recv_timeout(DEADLINE);
        release_tx.send(()).unwrap();
        reconcile.join().unwrap();
        spawn.join().unwrap().unwrap();
        assert!(progress.is_ok(), "spawn neither finished nor contended");
    });
    *boundary.0.lock() = None;
    assert_eq!(service.ext::<CuratorTabs>().0.read().get(&tab), Some(&id));
    let running = service.plan_store.get(&id).unwrap().control_loop.running;
    assert_eq!(running.unwrap().tab_id.as_deref(), Some(tab.as_str()));
}

#[test]
fn curator_prepare_failure_keeps_fallback_and_rearms_protected_job() {
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    service
        .set_ext(CuratorTabs::default())
        .unwrap_or_else(|_| panic!("runtime"));
    let state = service.control_loop_show(&id).unwrap();
    let job = cron.lock().get(&state.cron_id.unwrap()).unwrap().clone();
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    service
        .mux
        .write()
        .get_tab_mut(&owner)
        .unwrap()
        .agent_session_model = None;
    assert!(
        codeterm_service_core::service::role_policy::resolve(Some("curator"))
            .unwrap()
            .prepare_cron(service, &job, NOW)
            .unwrap()
            .is_none()
    );
    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(
        state.fallback_reason,
        Some(CuratorFailure::MirrorUnavailable)
    );
    assert_eq!(
        state.next_at,
        Some(NOW + CuratorWindow::HOST.delay(None) * 1000)
    );
    let persisted = cron.lock().get(&job.id).unwrap().clone();
    assert!(persisted.enabled);
    assert_eq!(persisted.next_run, state.next_at);
    assert!(state.owner_heartbeat());
}

const PROFILE: &str = "opaque-profile";

fn register_profile_provider(
    service: &codeterm_service_core::service::ServiceContext,
    binary: &str,
) -> String {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    let provider = format!("curator-profile-{}", uuid::Uuid::new_v4());
    let manifest = PluginManifest::from_json_str(
        &serde_json::json!({
            "id":provider,"version":"1.0.0","displayName":"Fixture",
            "capabilities":{"agentProvider":true,
                "chatBackend":{"spawnable":true,"sessionConfig":true,"agentTasks":true},"agentRuntime":{
                "runtime":"stdio-jsonrpc","command":{"binary":"fixture","args":[]},
                "launchProfiles":{PROFILE:{"binary":binary,"args":[]}},
                "requestMethods":{"initialize":["initialize"]},"notificationMethods":[]}},
            "spawn":{"readinessStrategy":{"kind":"fixed_delay","durationMs":0},
                "taskDelivery":"pty_input","verifySubmit":{"kind":"none"}},
            "permissions":{"subprocess":{"allow":["fixture",binary]}}
        })
        .to_string(),
    )
    .unwrap();
    service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(&provider, "module.exports = {};".into()).unwrap()),
        )));
    provider
}

fn start_owner_on_profile(
    service: &codeterm_service_core::service::ServiceContext,
    plan: &str,
    provider: &str,
) {
    let owner = service.plan_store.get(plan).unwrap().owner.tab_id.unwrap();
    let mut mux = service.mux.write();
    let tab = mux.get_tab_mut(&owner).unwrap();
    tab.agent_type = Some(provider.into());
    tab.agent_runtime_config = Some(serde_json::json!({"launchProfile":PROFILE}));
}

/// The catalogue carries a display name; the launch must use the value the agent declared.
#[test]
fn curator_for_a_profile_orchestrator_launches_on_its_profile_and_declared_selection() {
    let (fixture, id, _) = fixture(false);
    let service = &fixture.service;
    let binary = std::env::current_exe().unwrap().display().to_string();
    let provider = register_profile_provider(service, &binary);
    codeterm_service_core::service::agent_runtime::profile_options::seed_catalogue_for_test(
        service,
        &provider,
        PROFILE,
        serde_json::json!({"configOptions":[
            {"id":"model","name":"Model","category":"model","currentValue":"opaque-model",
             "options":[{"value":"opaque-model","name":"Friendly"}]},
            {"id":"effort","name":"Effort","category":"thought_level","currentValue":"low",
             "options":[{"value":"low","name":"Low"}]}
        ]}),
    );
    start_owner_on_profile(service, &id, &provider);
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let tab = {
        let mut mux = service.mux.write();
        let tab = mux.get_tab_mut(&owner).unwrap();
        tab.agent_session_model = Some("Friendly".into());
        tab.reasoning_effort_identity.actual = Some("low".into());
        tab.clone()
    };
    let mirror = service
        .available_mirror(super::super::scheduling::resolve_mirror(&tab).unwrap())
        .unwrap();
    assert_eq!(mirror.provider, provider);
    assert_eq!(mirror.launch_profile.as_deref(), Some(PROFILE));
    assert_eq!(mirror.model, "opaque-model");
    assert_eq!(mirror.effort.as_deref(), Some("low"));
}

fn assert_named_profile_fallback(state: &codeterm_service_core::plan::ControlLoop, code: &str) {
    assert_eq!(
        state.fallback_reason,
        Some(CuratorFailure::ProfileUnavailable)
    );
    assert!(state.owner_heartbeat());
    let round = state.last_round.as_ref().unwrap();
    assert_eq!(
        round.outcome,
        codeterm_types::plan::CuratorOutcome::Fallback
    );
    assert_eq!(round.reason, "profile_unavailable");
    assert!(round.summary.contains(code), "{}", round.summary);
    assert!(round.summary.contains(PROFILE), "{}", round.summary);
}

#[test]
fn curator_fire_on_an_unavailable_profile_falls_back_and_names_the_cause() {
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let state = service.control_loop_show(&id).unwrap();
    let job = cron.lock().get(&state.cron_id.unwrap()).unwrap().clone();
    let provider = register_profile_provider(service, "domios-absent-profile-binary");
    start_owner_on_profile(service, &id, &provider);
    assert!(
        codeterm_service_core::service::role_policy::resolve(Some("curator"))
            .unwrap()
            .prepare_cron(service, &job, NOW)
            .unwrap()
            .is_none()
    );
    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert_named_profile_fallback(&state, "launch_profile_not_installed");
    assert_eq!(
        state.next_at,
        Some(NOW + CuratorWindow::HOST.delay(None) * 1000)
    );
    assert!(cron.lock().get(&job.id).unwrap().enabled);
}

#[test]
fn curator_reconcile_names_an_unavailable_profile_before_any_launch() {
    let (fixture, id, _) = fixture(false);
    let service = &fixture.service;
    let provider = register_profile_provider(service, "domios-absent-profile-binary");
    start_owner_on_profile(service, &id, &provider);
    service.reconcile_curator_for_test(&id, NOW);
    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert_named_profile_fallback(&state, "launch_profile_not_installed");
}

#[test]
fn curator_owner_setting_disables_job_and_agents_cannot_change_it() {
    use codeterm_plan::service_plan::curator::ControlLoopUpdate;
    use codeterm_service_core::plan::ControlLoopMode;
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    let job_id = service.control_loop_show(&id).unwrap().cron_id.unwrap();
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let agent = AuthenticatedPlanCaller {
        tab_id: Some(owner),
        ..Default::default()
    };
    for mode in [
        ControlLoopMode::Curator,
        ControlLoopMode::Heartbeat,
        ControlLoopMode::Off,
    ] {
        assert!(service
            .control_loop_set(
                &id,
                &agent,
                ControlLoopUpdate {
                    mode,
                    heartbeat_interval_secs: None
                },
                NOW
            )
            .is_err());
    }
    let state = service
        .control_loop_set(
            &id,
            &Default::default(),
            ControlLoopUpdate {
                mode: ControlLoopMode::Off,
                heartbeat_interval_secs: None,
            },
            NOW,
        )
        .unwrap();
    assert_eq!(state.mode, ControlLoopMode::Off);
    assert_eq!(state.next_at, None);
    let job = cron.lock().get(&job_id).unwrap().clone();
    assert!(!job.enabled);
    assert_eq!(job.next_run, None);
    service
        .curator_fire_failed(&id, CuratorFailure::LaunchFailed, NOW + 1)
        .unwrap();
    service.reconcile_curator_for_test(&id, NOW + 1);
    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert_eq!(state.mode, ControlLoopMode::Off);
    assert!(!state.owner_heartbeat());
    assert_eq!(state.next_at, None);
    assert!(!cron.lock().get(&job_id).unwrap().enabled);
}

#[test]
fn curator_admission_refusal_releases_the_round_and_arms_the_retry() {
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    let state = service.control_loop_show(&id).unwrap();
    let job = cron.lock().get(&state.cron_id.unwrap()).unwrap().clone();
    let clock = codeterm_service_core::cron::clock::MockClock::starting_at(NOW);
    let now = clock.advance_ms(1);
    service
        .plan_store
        .edit_plan_fixture(&id, now, |plan| {
            plan.control_loop.running = Some(codeterm_service_core::plan::CuratorRun {
                number: 7,
                started_at: now,
                ..Default::default()
            });
            plan.control_loop.next_at = None;
            plan.control_loop.manual_run_requested = false;
            plan.control_loop.consecutive_failures = 1;
            Ok(())
        })
        .unwrap();
    let cause = "This cron job retains an earlier resource owner";
    codeterm_service_core::service::role_policy::resolve(Some("curator"))
        .unwrap()
        .launch_failed(service, &job, cause, now)
        .unwrap();
    service.reconcile_curator_for_test(&id, now);

    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert!(state.running.is_none());
    assert_eq!(state.consecutive_failures, 2);
    assert_eq!(state.fallback_reason, Some(CuratorFailure::LaunchFailed));
    assert_eq!(state.next_at, Some(now + 5_400_000));
    let round = state.last_round.unwrap();
    assert_eq!(round.number, 7);
    assert_eq!(round.summary, cause);
    assert_eq!(cron.lock().get(&job.id).unwrap().next_run, state.next_at);
}

#[test]
fn unbound_curator_waits_without_repeated_prepare_or_commit_and_resumes_once() {
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    let owner = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let initial = service.control_loop_show(&id).unwrap();
    let job_id = initial.cron_id.unwrap();
    let bound = service.mux.read().get_tab(&owner).unwrap().clone();
    service
        .mux
        .write()
        .get_tab_mut(&owner)
        .unwrap()
        .reported_session_binding_nonce = None;
    service.reconcile_curator_for_test(&id, NOW);
    let waiting = service.plan_store.get(&id).unwrap();
    assert_eq!(waiting.control_loop.next_at, None);
    assert_eq!(
        waiting.control_loop.fallback_reason,
        Some(CuratorFailure::OrchestratorUnbound)
    );
    assert!(!cron.lock().get(&job_id).unwrap().enabled);
    assert_eq!(cron.lock().get(&job_id).unwrap().next_run, None);
    let clock = codeterm_service_core::cron::clock::MockClock::starting_at(NOW);
    for delta in [1_000, 60_000, 86_400_000] {
        let now = clock.advance_ms(delta);
        service.reconcile_curator_for_test(&id, now);
        service
            .curator_fire_failed(&id, CuratorFailure::OrchestratorUnbound, now)
            .unwrap();
        assert_eq!(service.plan_store.get(&id).unwrap(), waiting);
        assert!(cron
            .lock()
            .list()
            .iter()
            .all(|job| !job.enabled && job.next_run.is_none()));
    }
    *service.mux.write().get_tab_mut(&owner).unwrap() = bound;
    let now = clock.advance_ms(1);
    service.reconcile_curator_for_test(&id, now);
    let resumed = service.plan_store.get(&id).unwrap();
    assert_eq!(resumed.control_loop.fallback_reason, None);
    assert_eq!(
        resumed.control_loop.cron_id.as_deref(),
        Some(job_id.as_str())
    );
    assert!(resumed.control_loop.next_at.is_some());
    assert_eq!(cron.lock().list().len(), 1);
    assert!(cron.lock().get(&job_id).unwrap().enabled);
    service.reconcile_curator_for_test(&id, now);
    assert_eq!(service.plan_store.get(&id).unwrap(), resumed);
}

#[test]
fn restart_reconcile_cancel_keeps_curator_enabled_without_failure_fallback() {
    use codeterm_service_core::cron::store::{finish_run_with_summary, CronCancelReason};

    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let initial = service.control_loop_show(&id).unwrap();
    let job_id = initial.cron_id.unwrap();

    commit(&cron, |store| {
        store.prepare_record_run(
            &job_id,
            CronRunInfo {
                scheduled_occurrence_at: None,
                fired_at: Some(NOW),
                late_by_ms: None,
                provider: None,
                owner_instance_id: None,
                cancel_reason: None,
                run_id: "restart-orphan".into(),
                started_at: NOW,
                finished_at: None,
                status: CronRunStatus::Running,
                tab_id: None,
                session_id: None,
                cwd: None,
                summary: None,
                report_delivery: None,
            },
        )
    })
    .unwrap();
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.running = Some(codeterm_service_core::plan::CuratorRun {
                number: 1,
                started_at: NOW,
                ..Default::default()
            });
            plan.control_loop.next_at = None;
            Ok(())
        })
        .unwrap();

    finish_run_with_summary(
        &cron,
        &job_id,
        "restart-orphan",
        CronRunStatus::Cancelled,
        "Run cancelled during startup reconciliation: owner tab was not recorded.",
        Some(CronCancelReason::RestartReconcile),
    )
    .unwrap();

    let after_restart = NOW + 60_000;
    service.reconcile_curator_for_test(&id, after_restart);

    let state = service.plan_store.get(&id).unwrap().control_loop;
    assert!(state.running.is_none());
    assert_eq!(state.consecutive_failures, 0);
    assert_eq!(state.fallback_reason, None);
    assert!(!state.owner_heartbeat());
    let expected_next = after_restart + CuratorWindow::HOST.delay(None) * 1000;
    assert_eq!(state.next_at, Some(expected_next));
    let round = state.last_round.expect("restart round recorded");
    assert_eq!(round.outcome, codeterm_types::plan::CuratorOutcome::Partial);
    assert_eq!(round.reason, "restart_reconcile");

    let job = cron.lock().get(&job_id).unwrap().clone();
    assert!(job.enabled);
    assert_eq!(job.next_run, Some(expected_next));
    assert_eq!(job.next_occurrence_at, Some(expected_next));
    assert_eq!(job.schedule, expected_next.to_string());
}

#[test]
fn owner_lifecycle_removes_curator_job_and_resources() {
    for transition in ["archive", "complete", "delete", "team"] {
        let (fixture, id, cron) = fixture(false);
        let service = &fixture.service;
        let wake = codeterm_service_core::CronWake::default();
        assert!(service.set_ext(wake.clone()).is_ok());
        let job_id = service.control_loop_show(&id).unwrap().cron_id.unwrap();
        assert!(
            service.cron_delete(&cron, &wake, &job_id).is_err(),
            "live job is protected"
        );
        let team_id = service.plan_store.get(&id).unwrap().team_id.unwrap();
        let tab = {
            let mut mux = service.mux.write();
            let workspace = mux.team_workspace(&team_id).unwrap();
            mux.create_tab(&workspace).unwrap()
        };
        cron.lock().register_tab(&tab, &job_id, "round");
        let logs = cron.lock().job_logs_dir(&job_id).unwrap();
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("round.log"), "opaque").unwrap();
        match transition {
            "archive" => service.plan_store.archive(&id, NOW + 1).unwrap(),
            "complete" => service
                .plan_store
                .set_mode(&id, PlanMode::Complete, NOW + 1)
                .unwrap(),
            "delete" => service.plan_store.delete(&id).unwrap(),
            "team" => {
                service.mux.write().remove_team(&team_id);
            }
            _ => unreachable!(),
        }
        service.emit_committed_plan_changed(&id);
        assert!(cron.lock().get(&job_id).is_none(), "{transition}: job");
        assert!(
            cron.lock().get_tab_owner(&tab).is_none(),
            "{transition}: ownership"
        );
        assert!(
            service.mux.read().get_tab(&tab).is_none(),
            "{transition}: tab"
        );
        assert!(!logs.exists(), "{transition}: logs");
    }
}

#[test]
fn orphan_sweep_keeps_live_curator() {
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    assert!(service
        .set_ext(codeterm_service_core::CronWake::default())
        .is_ok());
    let live_id = service.control_loop_show(&id).unwrap().cron_id.unwrap();
    let mut orphan = cron.lock().get(&live_id).unwrap().clone();
    orphan.id = "orphan-job".into();
    orphan.name = "curator:missing-plan".into();
    orphan.task = "missing-plan".into();
    commit(&cron, |_| {
        Ok(Prepared::new(CronChange::Create(orphan.clone()), ()))
    })
    .unwrap();
    service.remove_orphan_curator_crons(None).unwrap();
    assert!(cron.lock().get("orphan-job").is_none());
    assert!(cron.lock().get(&live_id).unwrap().protected);
}
#[test]
fn restart_reaps_curator_orphan_and_preserves_its_note() {
    let (fixture, id, _) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let tab = {
        let mut mux = service.mux.write();
        let workspace = mux.team_workspace(&team).unwrap();
        let id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.team_id = Some(team.clone());
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        id
    };
    assert!(!super::super::scheduling::curator_seat_occupied(
        service,
        &Some(team.clone())
    ));
    let pad = service.ensure_agent_pad(&tab).unwrap();
    std::fs::write(pad.path().join("note.md"), "unfinished retro").unwrap();
    service.reconcile_curator_for_test(&id, NOW);
    assert!(service.mux.read().get_tab(&tab).is_none());
    let plan = service.plan_store.get(&id).unwrap();
    let recovered: Vec<_> = plan
        .strides
        .iter()
        .filter(|s| s.kind == "curator_recovery")
        .collect();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].text, "unfinished retro");
    assert!(!super::super::scheduling::curator_seat_occupied(
        service,
        &Some(team)
    ));
}

#[test]
fn finish_without_round_records_note_and_closes_authenticated_tab() {
    let (fixture, id, _) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let tab = {
        let mut mux = service.mux.write();
        let workspace = mux.team_workspace(&team).unwrap();
        let id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&id).unwrap();
        tab.team_id = Some(team.clone());
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab.agent_session_id = Some("session".into());
        tab.session_binding_nonce = Some("nonce".into());
        tab.reported_session_binding_nonce = Some("nonce".into());
        id
    };
    let caller = AuthenticatedPlanCaller {
        tab_id: Some(tab.clone()),
        session_id: Some("session".into()),
        binding_nonce: Some("nonce".into()),
    };
    let (round, pending) = service
        .curator_finish_prepare(&caller, "malformed retro survives", 7200, NOW)
        .unwrap();
    assert_eq!(
        round.reason,
        "round was no longer active; retro recorded, tab closed"
    );
    service.reconcile_curator_for_test(&id, NOW);
    assert!(service.mux.read().get_tab(&tab).is_some());
    let (plan_id, tab_id, close) = pending.unwrap();
    super::super::recovery::record_note(
        service,
        &plan_id,
        &tab_id,
        "malformed retro survives",
        NOW,
    )
    .unwrap();
    service
        .curator_finish_close(&plan_id, &tab_id, close)
        .unwrap();
    assert!(service.mux.read().get_tab(&tab).is_none());
    let plan = service.plan_store.get(&id).unwrap();
    assert!(
        plan.strides
            .iter()
            .filter(|s| s.kind == "curator_recovery" && s.text == "malformed retro survives")
            .count()
            == 1
    );
    assert!(!super::super::scheduling::curator_seat_occupied(
        service,
        &Some(team)
    ));
}

#[test]
fn expired_round_closes_its_tab_and_preserves_note() {
    let (fixture, id, _) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let tab = {
        let mut mux = service.mux.write();
        let workspace = mux.team_workspace(&team).unwrap();
        let tab_id = mux.create_tab(&workspace).unwrap();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.team_id = Some(team);
        tab.role_profile = Some("curator".into());
        tab.agent_type = Some("provider-neutral".into());
        tab_id
    };
    let pad = service.ensure_agent_pad(&tab).unwrap();
    std::fs::write(pad.path().join("note.md"), "deadline retro").unwrap();
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.running = Some(codeterm_service_core::plan::CuratorRun {
                number: 1,
                tab_id: Some(tab.clone()),
                started_at: NOW,
                ..Default::default()
            });
            Ok(())
        })
        .unwrap();
    service.reconcile_curator_for_test(&id, NOW + codeterm_service_core::plan::CURATOR_TIMEOUT_MS);
    assert!(service.mux.read().get_tab(&tab).is_none());
    let plan = service.plan_store.get(&id).unwrap();
    assert!(plan.control_loop.running.is_none());
    assert_eq!(plan.control_loop.last_round.unwrap().reason, "deadline");
    assert!(plan
        .strides
        .iter()
        .any(|s| s.kind == "curator_recovery" && s.text == "deadline retro"));
}

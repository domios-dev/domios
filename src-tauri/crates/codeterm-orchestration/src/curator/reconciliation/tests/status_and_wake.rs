use super::*;
use codeterm_notification_core::contract::NotifyLevel;
use codeterm_service_core::notification::store::{
    Ask, NotificationProvenance, NotificationSeverity,
};
use codeterm_service_core::plan::{CuratorSuspension, PlanStatus};
use codeterm_service_core::service::team_roles::TeamRoleStore;
use codeterm_team_package::{ModelPreference, RoleKind, RoleStart, StartMode};
use codeterm_types::team::role_registration::{PinnedPackage, RoleRegistration};
use std::sync::atomic::AtomicUsize;

struct RoleCleanup(String);
impl Drop for RoleCleanup {
    fn drop(&mut self) {
        let _ = TeamRoleStore::global().forget(&self.0);
    }
}

fn registration(
    team_id: &str,
    kind: RoleKind,
    name: &str,
    start: RoleStart,
    model: Option<ModelPreference>,
) -> RoleRegistration {
    RoleRegistration {
        team_id: team_id.into(),
        kind,
        name: name.into(),
        label: name.into(),
        description: None,
        start,
        package: PinnedPackage {
            name: "fixture/package".into(),
            version: "1.0.0".into(),
        },
        instructions: "fixture-prose".into(),
        model,
        reasoning: None,
        consent_decision_id: None,
        files: Vec::new(),
        skills: Vec::new(),
        specialization: None,
        planning_enabled: true,
        registered_at: 1,
    }
}

#[derive(Debug, Clone, Copy)]
enum TeamCase {
    None,
    MissingInMux,
    LiveWithCurator,
    LiveWithoutCurator,
}

#[derive(Debug, Clone, Copy)]
enum OrchestratorCase {
    Absent,
    Unbound,
    MirrorUnavailable,
    ProviderUnavailable,
    Ready,
}

#[test]
fn enabled_curator_always_reports_running_next_time_or_named_reason_and_run_now_matches() {
    let owner_caller = AuthenticatedPlanCaller::default();
    let plan_modes = [
        PlanMode::Planning,
        PlanMode::Approved,
        PlanMode::Execution,
        PlanMode::Paused,
        PlanMode::Complete,
    ];
    let statuses = [PlanStatus::Active, PlanStatus::Archived];
    let teams = [
        TeamCase::None,
        TeamCase::MissingInMux,
        TeamCase::LiveWithCurator,
        TeamCase::LiveWithoutCurator,
    ];
    let orchestrators = [
        OrchestratorCase::Absent,
        OrchestratorCase::Unbound,
        OrchestratorCase::MirrorUnavailable,
        OrchestratorCase::ProviderUnavailable,
        OrchestratorCase::Ready,
    ];

    let (fixture, id, _cron) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());

    let live_team = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let owner_tab_id = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let saved_owner_tab = service.mux.read().get_tab(&owner_tab_id).unwrap().clone();
    let other_live_team_tabs: Vec<String> = service
        .mux
        .read()
        .team_member_tab_ids(&live_team)
        .into_iter()
        .filter(|tab_id| tab_id != &owner_tab_id)
        .collect();
    let live_ws = service
        .mux
        .read()
        .find_workspace_for_tab(&owner_tab_id)
        .unwrap();

    let no_curator_team = {
        let mut mux = service.mux.write();
        let tab = mux.create_tab(&live_ws).unwrap();
        let minted = mux.resolve_or_mint_team_for_parent(&tab).unwrap().team_id;
        minted
    };
    let _cleanup = RoleCleanup(no_curator_team.clone());
    TeamRoleStore::global()
        .register(registration(
            &no_curator_team,
            RoleKind::Worker,
            "worker",
            RoleStart::Mode(StartMode::OnDemand),
            None,
        ))
        .unwrap();

    for plan_mode in plan_modes {
        for plan_status in statuses.iter() {
            for team_case in teams {
                for reminders_enabled in [true, false] {
                    for human_wait in [false, true] {
                        for orchestrator_case in orchestrators {
                            for workspace_present in [true, false] {
                                // Only exercise missing workspace when the team is otherwise live & eligible.
                                if !workspace_present
                                    && (!matches!(team_case, TeamCase::LiveWithCurator)
                                        || !reminders_enabled
                                        || human_wait
                                        || !matches!(
                                            plan_mode,
                                            PlanMode::Approved | PlanMode::Execution
                                        )
                                        || *plan_status != PlanStatus::Active
                                        || !matches!(orchestrator_case, OrchestratorCase::Ready))
                                {
                                    continue;
                                }

                                service
                                    .ext::<codeterm_service_core::config::ConfigState>()
                                    .lock()
                                    .orchestration
                                    .plan_reminders = reminders_enabled;
                                service.clear_notifications(None);

                                let target_team = match team_case {
                                    TeamCase::None => None,
                                    TeamCase::MissingInMux => Some("team-missing-in-mux".into()),
                                    TeamCase::LiveWithCurator => Some(live_team.clone()),
                                    TeamCase::LiveWithoutCurator => Some(no_curator_team.clone()),
                                };

                                {
                                    let mut mux = service.mux.write();
                                    for other_id in &other_live_team_tabs {
                                        if let Some(other) = mux.get_tab_mut(other_id) {
                                            other.team_id = if workspace_present {
                                                Some(live_team.clone())
                                            } else {
                                                None
                                            };
                                        }
                                    }
                                    let tab = mux.get_tab_mut(&owner_tab_id).unwrap();
                                    *tab = saved_owner_tab.clone();
                                    tab.team_id = if workspace_present {
                                        target_team.clone()
                                    } else {
                                        None
                                    };
                                    match orchestrator_case {
                                        OrchestratorCase::Absent => {}
                                        OrchestratorCase::Unbound => {
                                            tab.agent_session_id = None;
                                        }
                                        OrchestratorCase::MirrorUnavailable => {
                                            tab.agent_session_model = None;
                                        }
                                        OrchestratorCase::ProviderUnavailable => {
                                            tab.agent_type = Some("missing-provider".into());
                                        }
                                        OrchestratorCase::Ready => {}
                                    }
                                }
                                if !workspace_present {
                                    assert_eq!(service.mux.read().team_workspace(&live_team), None);
                                }

                                if human_wait && matches!(team_case, TeamCase::LiveWithCurator) {
                                    service.notif.lock().add_ext(
                                        "Approve deployment?".into(),
                                        None,
                                        NotificationSeverity::Info,
                                        NotificationProvenance {
                                            tab_id: Some(owner_tab_id.clone()),
                                            ..Default::default()
                                        },
                                        Ask::offering(None),
                                        None,
                                        Some(NotifyLevel::ActionNeeded),
                                    );
                                }

                                service
                                    .plan_store
                                    .edit_plan_fixture(&id, NOW, |plan| {
                                        plan.mode = plan_mode.clone();
                                        plan.status = plan_status.clone();
                                        plan.team_id = target_team.clone();
                                        plan.owner.tab_id = match orchestrator_case {
                                            OrchestratorCase::Absent => None,
                                            _ => Some(owner_tab_id.clone()),
                                        };
                                        plan.control_loop.mode =
                                            codeterm_types::plan::ControlLoopMode::Curator;
                                        plan.control_loop.running = None;
                                        plan.control_loop.manual_run_requested = false;
                                        plan.control_loop.fallback_reason = None;
                                        plan.control_loop.schedule_error = None;
                                        plan.control_loop.suspended_reason = None;
                                        plan.control_loop.next_at = None;
                                        plan.control_loop.cron_id = None;
                                        Ok(())
                                    })
                                    .unwrap();

                                let shown = service.control_loop_show(&id).expect(
                                    "control_loop_show must return a named reason instead of failing",
                                );

                                // Invariant: an enabled Curator always has running, next_at, or status_reason.
                                assert!(
                                    shown.running.is_some()
                                        || shown.next_at.is_some()
                                        || shown
                                            .status_reason
                                            .as_deref()
                                            .is_some_and(|text| !text.trim().is_empty()),
                                    "invariant violated for mode={plan_mode:?} status={plan_status:?} reminders={reminders_enabled} human_wait={human_wait} workspace={workspace_present}: {shown:?}"
                                );

                                let expected_ready = reminders_enabled
                                    && *plan_status == PlanStatus::Active
                                    && matches!(
                                        plan_mode,
                                        PlanMode::Approved | PlanMode::Execution
                                    )
                                    && matches!(team_case, TeamCase::LiveWithCurator)
                                    && !human_wait
                                    && matches!(orchestrator_case, OrchestratorCase::Ready)
                                    && workspace_present;

                                if expected_ready {
                                    assert!(shown.next_at.is_some(), "ready state must schedule");
                                    assert!(shown.cron_id.is_some(), "ready state must have cron");
                                    assert_eq!(shown.status_reason, None);
                                } else {
                                    let reason = shown.status_reason.as_deref().unwrap_or_else(|| {
                                        panic!(
                                            "every non-ready state must explain why Curator cannot run: mode={plan_mode:?} status={plan_status:?} team={team_case:?} reminders={reminders_enabled} human_wait={human_wait} orch={orchestrator_case:?} ws={workspace_present} shown={shown:?}"
                                        )
                                    });
                                    if shown.suspended_reason
                                        == Some(CuratorSuspension::WaitingOnHuman)
                                    {
                                        assert!(
                                            reason.contains("Approve deployment?"),
                                            "waiting_on_human must name the pending question: {reason}"
                                        );
                                    }
                                    if !workspace_present {
                                        assert_eq!(
                                            shown.fallback_reason,
                                            Some(CuratorFailure::ScheduleCreateFailed)
                                        );
                                        assert!(reason.contains("Team workspace absent"));
                                    }
                                    let run_err = service
                                        .control_loop_run(&id, &owner_caller, NOW)
                                        .expect_err("Run now must refuse unready Curator state");
                                    assert!(
                                        run_err.contains(reason),
                                        "Run now refusal `{run_err}` must include status_reason `{reason}`"
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn run_now_allows_retry_after_old_fallback_uses_curator_seat_and_clears_refused_request() {
    let (fixture, id, _cron) = fixture(false);
    let service = &fixture.service;
    assert!(service.set_ext(CuratorTabs::default()).is_ok());
    let caller = AuthenticatedPlanCaller::default();
    let team_id = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let owner_tab = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();

    // 1. Old fallback does not block manual Run now once the current checks pass.
    for old_reason in [
        CuratorFailure::LaunchFailed,
        CuratorFailure::ConsecutiveFailures,
        CuratorFailure::ProviderUnavailable,
    ] {
        service
            .plan_store
            .edit_plan_fixture(&id, NOW, |plan| {
                plan.control_loop.fallback_reason = Some(old_reason);
                plan.control_loop.manual_run_requested = false;
                Ok(())
            })
            .unwrap();
        let after = service
            .control_loop_run(&id, &caller, NOW)
            .expect("Run now must succeed once the old failure cause is gone");
        assert_eq!(after.fallback_reason, None);
        assert!(after.manual_run_requested);
        assert_eq!(after.next_at, Some(NOW));
    }

    // 2. curator_fire_refused clears manual_run_requested in both orchestrator-wait and failure branches.
    for reason in [
        CuratorFailure::OrchestratorUnbound,
        CuratorFailure::LaunchFailed,
    ] {
        service
            .plan_store
            .edit_plan_fixture(&id, NOW, |plan| {
                plan.control_loop.manual_run_requested = true;
                Ok(())
            })
            .unwrap();
        service
            .curator_fire_refused(&id, reason, Some("fixture refusal"), NOW)
            .unwrap();
        let stored = service.plan_store.get(&id).unwrap().control_loop;
        assert!(
            !stored.manual_run_requested,
            "manual_run_requested must clear after {reason:?}"
        );
    }

    // 3. Explicit Curator registration model (`curator_seat`) governs both reconcile and Run now.
    let _cleanup = RoleCleanup(team_id.clone());
    service.agent_registry.register_provider(Box::new(
        codeterm_service_core::agent::test_provider::MockProvider::new("curator-provider"),
    ));
    TeamRoleStore::global()
        .register(registration(
            &team_id,
            RoleKind::Manager,
            "curator",
            RoleStart::Schedule {
                schedule: "45m..2h".into(),
            },
            Some(ModelPreference::List(vec![
                "curator-provider:curator-model".into(),
            ])),
        ))
        .unwrap();
    {
        let mut mux = service.mux.write();
        mux.get_tab_mut(&owner_tab).unwrap().agent_type = Some("unavailable-owner-provider".into());
    }
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.control_loop.fallback_reason = None;
            plan.control_loop.manual_run_requested = false;
            plan.control_loop.next_at = None;
            Ok(())
        })
        .unwrap();

    let shown = service.control_loop_show(&id).unwrap();
    assert_eq!(shown.fallback_reason, None);
    assert!(shown.next_at.is_some());
    assert!(shown.cron_id.is_some());

    let manual = service.control_loop_run(&id, &caller, NOW).expect(
        "Run now must honor explicit Curator seat even when Orchestrator provider is unavailable",
    );
    assert_eq!(manual.fallback_reason, None);
    assert!(manual.manual_run_requested);
}

#[test]
fn missing_or_failed_schedule_heals_on_next_event_and_restart() {
    let (fixture, id, cron) = fixture(false);
    let service = &fixture.service;
    let team_id = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let team_tabs = service.mux.read().team_member_tab_ids(&team_id);

    // Detach all Team member tabs so the Team has no workspace and schedule creation fails.
    {
        let mut mux = service.mux.write();
        for tab_id in &team_tabs {
            mux.get_tab_mut(tab_id).unwrap().team_id = None;
        }
    }
    assert_eq!(service.mux.read().team_workspace(&team_id), None);
    let failed = service.control_loop_show(&id).unwrap();
    assert_eq!(
        failed.fallback_reason,
        Some(CuratorFailure::ScheduleCreateFailed)
    );
    assert_eq!(
        failed.schedule_error.as_deref(),
        Some("Team workspace absent")
    );
    assert_eq!(
        failed.status_reason.as_deref(),
        Some("Schedule could not be created: Team workspace absent")
    );
    assert_eq!(failed.next_at, None);
    assert_eq!(failed.cron_id, None);

    // Restore workspace: the next reconcile retries and creates the cron cleanly.
    {
        let mut mux = service.mux.write();
        for tab_id in &team_tabs {
            mux.get_tab_mut(tab_id).unwrap().team_id = Some(team_id.clone());
        }
    }
    let healed = service.control_loop_show(&id).unwrap();
    assert_eq!(healed.fallback_reason, None);
    assert_eq!(healed.schedule_error, None);
    assert_eq!(healed.status_reason, None);
    assert!(healed.next_at.is_some());
    let old_cron_id = healed.cron_id.clone().expect("cron created");

    // Simulate a missing cron job across restart: delete the job and start Curator bootstrap loop.
    commit(&cron, |_| {
        Ok(Prepared::new(
            CronChange::Remove {
                id: old_cron_id.clone(),
                keep_history: false,
            },
            (),
        ))
    })
    .unwrap();
    assert!(cron.lock().get(&old_cron_id).is_none());

    let (reconciled_tx, reconciled_rx) = mpsc::channel();
    let boundary = service.ext_or_init(test_boundary::Boundary::default);
    *boundary.0.lock() = Some(Arc::new(test_boundary::Probe {
        plan_id: id.clone(),
        snapshot: Arc::new(move || {
            let _ = reconciled_tx.send(());
        }),
        contended: Arc::new(|| {}),
    }));
    service.start_curator_events().unwrap();
    reconciled_rx
        .recv_timeout(DEADLINE)
        .expect("restart bootstrap must reconcile active Curator plan");

    // Wait briefly for the post-snapshot commit to land via a second event barrier.
    service.request_curator_reconcile_plan(&id);
    reconciled_rx
        .recv_timeout(DEADLINE)
        .expect("follow-up reconcile completes");

    let after_restart = service.plan_store.get(&id).unwrap().control_loop;
    let new_cron_id = after_restart
        .cron_id
        .expect("restart bootstrap must recreate missing cron");
    assert!(cron.lock().get(&new_cron_id).is_some());
    assert!(after_restart.next_at.is_some());
    assert_eq!(after_restart.fallback_reason, None);
}

#[test]
fn cause_driven_wake_ignores_unrelated_tabs_and_reconciles_plan_owner_and_team() {
    let (fixture, id, _cron) = fixture(false);
    let service = &fixture.service;
    let owner_tab = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    let team_id = service.plan_store.get(&id).unwrap().team_id.unwrap();
    let unrelated_tab = {
        let mut mux = service.mux.write();
        let ws = mux.find_workspace_for_tab(&owner_tab).unwrap();
        let tab = mux.create_tab(&ws).unwrap();
        mux.get_tab_mut(&tab).unwrap().agent_type = Some("provider-neutral".into());
        tab
    };

    // Settle initial cron creation before starting the event loop so bootstrap does not emit a
    // self-triggered plan-changed follow-up reconcile while we check unrelated tab silence.
    assert!(service.control_loop_show(&id).unwrap().cron_id.is_some());

    let count = Arc::new(AtomicUsize::new(0));
    let (tx, rx) = mpsc::channel();
    let count_clone = Arc::clone(&count);
    let boundary = service.ext_or_init(test_boundary::Boundary::default);
    *boundary.0.lock() = Some(Arc::new(test_boundary::Probe {
        plan_id: id.clone(),
        snapshot: Arc::new(move || {
            count_clone.fetch_add(1, Ordering::SeqCst);
            let _ = tx.send(());
        }),
        contended: Arc::new(|| {}),
    }));

    service.start_curator_events().unwrap();
    // Wait for initial bootstrap reconcile.
    rx.recv_timeout(DEADLINE).expect("bootstrap reconcile");
    while rx.try_recv().is_ok() {}
    let after_boot = count.load(Ordering::SeqCst);

    // Unrelated tab session bind, model change, and generic mux-state-changed must NOT reconcile.
    service.set_agent_session_id(&unrelated_tab, Some("unrelated-session".into()));
    service.request_curator_reconcile_for_tab(&unrelated_tab);
    service.events.publish_internal(
        "mux-state-changed",
        serde_json::json!({"cause": "unrelated"}),
    );
    assert!(
        rx.recv_timeout(Duration::from_millis(120)).is_err(),
        "unrelated tab event must not trigger Curator reconcile"
    );
    assert_eq!(count.load(Ordering::SeqCst), after_boot);

    // Owner tab session bind DOES wake Curator reconciliation.
    service.set_agent_session_id(&owner_tab, Some("owner-rebound-session".into()));
    rx.recv_timeout(DEADLINE)
        .expect("owner tab session bind must trigger Curator reconcile");

    // Team-scoped and global cause wakes reconcile the plan.
    service.request_curator_reconcile_for_team(&team_id);
    rx.recv_timeout(DEADLINE)
        .expect("team role/workspace wake must trigger Curator reconcile");

    service.request_curator_reconcile_all();
    rx.recv_timeout(DEADLINE)
        .expect("all-plans wake (plan_reminders toggle) must trigger Curator reconcile");
}

#[test]
fn plan_summary_overlay_exposes_compact_control_loop_with_live_reason() {
    let (fixture, id, _cron) = fixture(false);
    let service = &fixture.service;
    service
        .plan_store
        .edit_plan_fixture(&id, NOW, |plan| {
            plan.mode = PlanMode::Planning;
            plan.control_loop.next_at = Some(NOW + 60_000);
            Ok(())
        })
        .unwrap();

    let mut summaries = service.plan_store.ui_plan_summaries(None).unwrap();
    let summary = summaries
        .iter_mut()
        .find(|entry| entry["id"] == id)
        .expect("plan present in summaries");
    service.overlay_plan_summary_control_loop(summary);

    let loop_obj = summary["control_loop"]
        .as_object()
        .expect("compact control_loop present in PlanSummaryView");
    assert_eq!(loop_obj["mode"], "curator");
    assert_eq!(loop_obj["suspended_reason"], "not_approved");
    assert_eq!(loop_obj["status_reason"], "Plan is not approved yet");
    assert!(loop_obj["next_at"].is_null());
    // Must never embed large control-loop maps into PlanSummaryView.
    assert!(!loop_obj.contains_key("task_states"));
    assert!(!loop_obj.contains_key("agent_states"));
    assert!(!loop_obj.contains_key("save_candidates"));
}

#[test]
fn unreconciled_plan_read_reports_preparing_and_requests_reconcile_once() {
    let (fixture, id, _cron) = fixture(false);
    let service = &fixture.service;
    let mut rx = service.events.subscribe();

    // Even if the owner tab has an invalid launch profile, summary/board reads must not
    // validate profiles on disk; they report "Schedule is being prepared" and trigger one wake.
    let owner_tab = service.plan_store.get(&id).unwrap().owner.tab_id.unwrap();
    service
        .mux
        .write()
        .get_tab_mut(&owner_tab)
        .unwrap()
        .agent_type = Some("unvalidated-on-read-provider".into());

    for _ in 0..3 {
        let mut summaries = service.plan_store.ui_plan_summaries(None).unwrap();
        let summary = summaries
            .iter_mut()
            .find(|entry| entry["id"] == id)
            .expect("plan present in summaries");
        service.overlay_plan_summary_control_loop(summary);
        let loop_obj = summary["control_loop"].as_object().unwrap();
        assert_eq!(loop_obj["status_reason"], "Schedule is being prepared");
        assert!(loop_obj["fallback_reason"].is_null());
        assert!(loop_obj["next_at"].is_null());
    }

    let mut wakes = 0;
    while let Ok(envelope) = rx.try_recv() {
        if let codeterm_events::SystemEvent::Generic { event_type, data } = envelope.event {
            if event_type == "curator-reconcile" && data["plan_id"].as_str() == Some(id.as_str()) {
                wakes += 1;
            }
        }
    }
    assert_eq!(
        wakes, 1,
        "repeated unreconciled reads must request at most one reconcile"
    );

    // Once reconcile runs, the stored fallback reason is persisted and surfaced on read.
    service.reconcile_curator_for_test(&id, NOW);
    let mut summaries = service.plan_store.ui_plan_summaries(None).unwrap();
    let summary = summaries
        .iter_mut()
        .find(|entry| entry["id"] == id)
        .unwrap();
    service.overlay_plan_summary_control_loop(summary);
    assert_eq!(
        summary["control_loop"]["fallback_reason"],
        "provider_unavailable"
    );
    assert_eq!(
        summary["control_loop"]["status_reason"],
        "Orchestrator provider is unavailable"
    );
}

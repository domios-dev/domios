use super::*;

#[test]
fn unbound_or_absent_owner_has_no_timed_wake_and_binding_resumes_once() {
    for failure in [
        CuratorFailure::OrchestratorUnbound,
        CuratorFailure::OrchestratorAbsent,
    ] {
        let clock = codeterm_service_core::cron::clock::MockClock::starting_at(1_000);
        let mut state = ControlLoop::default();
        state.next_at = Some(1_001);
        reconcile_idle_loop(&mut state, Some(failure), Some(900), false, 1_000);
        let waiting = state.clone();
        assert_eq!(waiting.next_at, None);
        for delta in [1_000, 60_000, 86_400_000] {
            let now = clock.advance_ms(delta);
            reconcile_idle_loop(&mut state, Some(failure), Some(900), false, now);
            assert_eq!(state, waiting);
        }
        let now = clock.advance_ms(1);
        reconcile_idle_loop(&mut state, None, Some(900), false, now);
        assert_eq!(state.fallback_reason, None);
        assert_eq!(state.next_at, Some(now + 1_000));
        let resumed = state.clone();
        reconcile_idle_loop(&mut state, None, Some(900), false, now + 1);
        assert_eq!(state, resumed);
    }
}

#[test]
fn occupied_seat_keeps_a_pending_group_close_from_rearming_a_one_second_wake() {
    const NOW: u64 = 1_700_000_000_000;
    let clock = codeterm_service_core::cron::clock::MockClock::starting_at(NOW);
    let deferred = NOW + 2_700_000;
    let mut state = ControlLoop::default();
    state.last_synthesis_group_close_at = Some(100);
    state.next_at = Some(deferred);

    reconcile_idle_loop(&mut state, None, Some(900), true, NOW);
    assert_eq!(state.next_at, Some(deferred));
    let waiting = state.clone();
    for delta in [1_000, 60_000] {
        let now = clock.advance_ms(delta);
        reconcile_idle_loop(&mut state, None, Some(900), true, now);
        assert_eq!(state, waiting, "an occupied seat never re-arms the wake");
    }

    let now = clock.advance_ms(1);
    reconcile_idle_loop(&mut state, None, Some(900), false, now);
    assert_eq!(
        state.next_at,
        Some(now + 1_000),
        "a freed seat runs the group close"
    );
}

#[test]
fn a_curator_round_runs_on_its_registered_pick_and_otherwise_mirrors_the_orchestrator() {
    use codeterm_team_package::{ModelPreference, RoleKind, RoleStart, StartMode};
    use codeterm_types::team::role_registration::{PinnedPackage, RoleRegistration};

    let mirror = Mirror {
        provider: "orchestrator-harness".into(),
        launch_profile: Some("orchestrator-profile".into()),
        model: "orchestrator-model".into(),
        effort: Some("orchestrator-effort".into()),
    };
    let registration = |model: Option<ModelPreference>| RoleRegistration {
        team_id: "team_probe".into(),
        kind: RoleKind::Manager,
        name: "curator".into(),
        label: "curator".into(),
        description: None,
        start: RoleStart::Mode(StartMode::OnDemand),
        package: PinnedPackage {
            name: "fixture/package".into(),
            version: "1.0.0".into(),
        },
        instructions: "fixture-prose".into(),
        model,
        reasoning: Some("picked-effort".into()),
        consent_decision_id: None,
        files: Vec::new(),
        skills: Vec::new(),
        specialization: None,
        planning_enabled: true,
        registered_at: 1,
    };

    let picked = registration(Some(ModelPreference::List(vec![
        "picked-harness:picked-model".into(),
    ])));
    assert_eq!(
        curator_seat(mirror.clone(), Some(&picked)),
        Mirror {
            provider: "picked-harness".into(),
            launch_profile: None,
            model: "picked-model".into(),
            effort: Some("picked-effort".into()),
        }
    );
    assert_eq!(curator_seat(mirror.clone(), None), mirror);
    assert_eq!(
        curator_seat(mirror.clone(), Some(&registration(None))),
        mirror,
        "a registration without a model keeps the Orchestrator mirror"
    );
}

#[test]
fn reconcile_idle_loop_recomputes_past_next_at_and_preserves_manual_run() {
    use codeterm_types::plan::{CURATOR_MAX_DELAY_SECS, CURATOR_MIN_DELAY_SECS};

    const NOW: u64 = 1_700_000_000_000;
    let clock = codeterm_service_core::cron::clock::MockClock::starting_at(NOW);
    let now = clock.advance_ms(3_600_000);
    let mut state = ControlLoop::default();
    state.next_at = Some(NOW);
    reconcile_idle_loop(&mut state, None, None, false, now);
    let next = state.next_at.expect("past-due next_at recomputed");
    assert!(next >= now + CURATOR_MIN_DELAY_SECS * 1000);
    assert!(next <= now + CURATOR_MAX_DELAY_SECS * 1000);

    state.manual_run_requested = true;
    state.next_at = Some(now);
    reconcile_idle_loop(&mut state, None, None, false, now);
    assert_eq!(state.next_at, Some(now));
}

#[test]
fn persisted_failure_rearms_with_capped_backoff_without_postponing_a_due_retry() {
    const NOW: u64 = 1_700_000_000_000;
    let clock = codeterm_service_core::cron::clock::MockClock::starting_at(NOW);
    for (failures, delay_secs) in [(1, 2_700), (2, 5_400), (76, 7_200), (u32::MAX, 7_200)] {
        let now = clock.advance_ms(1);
        let mut state = ControlLoop {
            consecutive_failures: failures,
            fallback_reason: Some(CuratorFailure::ConsecutiveFailures),
            ..Default::default()
        };
        assert_eq!(failure_delay(&state), delay_secs);
        reconcile_idle_loop(&mut state, None, Some(now), false, now);
        let retry = now + delay_secs * 1000;
        assert_eq!(state.next_at, Some(retry));
        let due = clock.advance_ms(delay_secs * 1000);
        reconcile_idle_loop(&mut state, None, Some(now), false, due);
        assert_eq!(state.next_at, Some(retry));
        assert!(state.owner_heartbeat());
    }
}

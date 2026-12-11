use super::*;

#[test]
fn unattributed_close_of_coordinator_reports_missing_attribution() {
    let (mut mux, coordinator) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&coordinator).expect("initial Tab");
    tab.role = Some(AgentRole::Manager);
    tab.role_profile = Some("orchestrator".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);

    let error = fixture
        .service
        .close_tab_guarded(None, &coordinator, false)
        .expect_err("an unattributed close of a coordinator must be refused");

    assert!(error.starts_with(UNATTRIBUTED_CLOSE_REFUSAL_PREFIX));
    assert!(!error.starts_with(SELF_CLOSE_REFUSAL_PREFIX));
    // A Team-less coordinator has no Team close, so the refusal names its exit.
    assert!(error.contains(&format!("domios agent unlink --tab {coordinator}")));
    assert!(fixture.service.mux.read().get_tab(&coordinator).is_some());
}

#[test]
fn unattributed_close_of_team_coordinator_names_the_exact_team_close_command() {
    let (mut mux, coordinator) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&coordinator).expect("initial Tab");
    tab.role = Some(AgentRole::Manager);
    tab.role_profile = Some("orchestrator".into());
    tab.team_id = Some("team_opaque".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);

    let error = fixture
        .service
        .close_tab_guarded(None, &coordinator, false)
        .expect_err("an unattributed close of a Team coordinator stays refused");

    assert!(error.starts_with(UNATTRIBUTED_CLOSE_REFUSAL_PREFIX));
    assert!(error.contains("`domios team close team_opaque`"), "{error}");
    assert!(!error.contains("attributed caller Tab"), "{error}");
    assert!(fixture.service.mux.read().get_tab(&coordinator).is_some());
}

#[test]
fn refused_protected_close_leaves_the_runtime_untouched() {
    static STOPS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    fn count_stop(_: &crate::service::ServiceContext, _: &str) -> Result<(), String> {
        STOPS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
    let (mut mux, general) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&general).expect("initial Tab").protected = true;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    assert!(fixture
        .service
        .register_host_extension(std::sync::Arc::new(super::RuntimeStopOverride(count_stop)))
        .is_ok());

    let error = fixture
        .service
        .close_tab(&general)
        .expect_err("a protected Tab cannot close");

    assert_eq!(error, "Cannot close protected Tab");
    assert_eq!(STOPS.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(fixture.service.mux.read().get_tab(&general).is_some());
}

#[test]
fn orchestrator_is_coordinator() {
    assert!(is_coordinator(
        Some(AgentRole::Manager),
        Some("orchestrator"),
        false,
        false
    ));
}

#[test]
fn plan_owner_is_coordinator() {
    assert!(is_coordinator(Some(AgentRole::Worker), None, true, false));
    assert!(is_coordinator(None, None, true, false));
}

#[test]
fn bound_planner_is_coordinator() {
    assert!(is_coordinator(Some(AgentRole::Worker), None, false, true));
}

#[test]
fn plain_worker_is_not_coordinator() {
    assert!(!is_coordinator(Some(AgentRole::Worker), None, false, false));
    assert!(!is_coordinator(None, None, false, false));
}

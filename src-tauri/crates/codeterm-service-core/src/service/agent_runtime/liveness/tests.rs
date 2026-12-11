use super::*;

#[test]
fn unexpected_stops_back_off_then_exhaust_until_the_window_passes() {
    let mut budget = RestartBudget::default();
    let now = Instant::now();
    let delays: Vec<_> = std::iter::from_fn(|| budget.claim(now))
        .map(|attempt| (attempt.number, attempt.delay.as_secs()))
        .collect();
    assert_eq!(delays, [(1, 0), (2, 5), (3, 20)]);
    assert_eq!(budget.claim(now + WINDOW - Duration::from_secs(1)), None);
    assert_eq!(budget.claim(now + WINDOW).map(|a| a.number), Some(1));
}

#[test]
fn restart_authority_matrix() {
    use RestartCaller::*;
    for caller in [Owner, TargetItself, LocalOrchestrator, TrustedPeer] {
        assert!(may_restart_always_on(caller), "{caller:?}");
    }
    for caller in [OtherAgent, Untrusted] {
        assert!(!may_restart_always_on(caller), "{caller:?}");
    }
}

#[test]
fn only_a_dead_always_on_tab_with_its_saved_thread_regains_launch_authority() {
    assert!(may_revive(true, true, true));
    assert!(!may_revive(false, true, true));
    assert!(!may_revive(true, false, true));
    assert!(!may_revive(true, true, false));
}

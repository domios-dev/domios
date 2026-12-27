use super::*;
use crate::service::agent_runtime::model::ItemCache;

#[test]
fn injected_clock_does_not_infer_a_stall_from_the_hold_deadline() {
    let clock = |seconds| Duration::from_secs(seconds);
    assert!(!should_report_unknown(clock(180), false));
    assert!(!should_report_unknown(clock(196), false));
    assert!(!should_report_unknown(clock(899), false));
    assert!(should_report_unknown(clock(900), false));
    assert!(should_report_unknown(clock(16), true));
}

#[test]
fn late_completion_replaces_unknown_in_the_real_cache_and_removes_the_stop_hint() {
    let mut status = Presentation::new(1, 2, Some("turn".into()), 1_000);
    let mut cache = ItemCache::default();
    let running = cache.reconcile_live(status.row(), 1_000);
    assert_eq!(running.tool_input.as_ref().unwrap()["state"], "running");
    assert!(status.settle(Phase::Unknown, 901_000, true));
    let unknown = cache.reconcile_live(status.row(), 901_000);
    assert_eq!(unknown.id, running.id);
    assert_eq!(unknown.tool_input.as_ref().unwrap()["waiting"], true);
    assert!(status.settle(Phase::Completed, 917_000, false));
    let completed = cache.reconcile_live(status.row(), 917_000);
    assert_eq!(completed.id, running.id);
    assert_eq!(completed.timestamp, running.timestamp);
    assert_eq!(completed.tool_input.as_ref().unwrap()["state"], "completed");
    assert_eq!(completed.tool_input.as_ref().unwrap()["waiting"], false);
    assert_eq!(cache.snapshot().len(), 1);
    assert!(!status.settle(Phase::Unknown, 918_000, true));
}

#[test]
fn hold_expiry_preserves_the_live_presentation_without_reopening_a_request() {
    let mut state = super::super::CompactionState::default();
    state.claim_request(1, "one-request").unwrap();
    let generation = state.begin_compacting(1, None).unwrap();
    assert!(state.expire_compacting(1, generation));
    assert!(!state.is_compacting(1));
    assert_eq!(state.presentation.as_ref().unwrap().phase, Phase::Running);
    assert!(state.claim_request(1, "one-request").is_err());
}

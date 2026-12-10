use super::*;

fn size(width: u32, height: u32) -> Viewport {
    Viewport {
        width,
        height,
        ..Viewport::default()
    }
}

#[test]
fn takeover_rejects_stale_release_and_disconnect() {
    let mut lease = ControlLease::default();
    lease.claim("desktop", 1, 1);
    lease.claim("phone", 2, 2);
    assert!(!lease.owns("desktop", 1, 1));
    assert!(!lease.release("desktop", 1, 1));
    assert!(!lease.disconnect("phone", 1));
    assert!(lease.owns("phone", 2, 2));
    lease.claim("phone", 2, 3);
    assert!(!lease.release("phone", 2, 2));
    assert!(lease.owns("phone", 2, 3));
    assert!(lease.disconnect("phone", 2));
    assert!(lease.holder().is_none());
}

#[test]
fn release_before_takeover_prevents_a_late_claim() {
    let mut lease = ControlLease::default();
    assert!(!lease.release("viewer", 1, 1));
    assert!(!lease.claim("viewer", 1, 1));
    assert!(lease.claim("viewer", 1, 2));
    assert!(!lease.claim("viewer", 1, 1));
    assert!(!lease.release("viewer", 1, 1));
    assert!(lease.owns("viewer", 1, 2));
}

#[test]
fn release_of_newer_intent_also_clears_an_older_holder() {
    let mut lease = ControlLease::default();
    assert!(lease.claim("viewer", 1, 1));
    assert!(lease.release("viewer", 1, 2));
    assert!(!lease.claim("viewer", 1, 2));
    assert!(lease.holder().is_none());
}

#[test]
fn agent_input_refused_until_release() {
    let mut lease = ControlLease::default();
    lease.claim("phone", 7, 1);
    assert_eq!(
        lease.admit_agent("agent", false, None),
        Err("user_has_control: phone".into())
    );
    assert!(lease.release("phone", 7, 1));
    assert_eq!(lease.admit_agent("agent", false, None), Ok(()));
}

#[test]
fn stale_observation_refuses_coordinate_action_per_caller() {
    let mut lease = ControlLease::default();
    lease.observe("first");
    lease.set_current(size(390, 844));
    lease.set_current(lease.canonical());
    assert_eq!(
        lease.admit_agent("first", true, None),
        Err("viewport_changed: re-snapshot before acting".into())
    );
    lease.observe("second");
    assert_eq!(lease.admit_agent("second", true, None), Ok(()));
    assert!(lease.admit_agent("second", true, Some(0)).is_err());
    assert!(lease.admit_agent("first", true, None).is_err());
    lease.observe("first");
    assert_eq!(lease.admit_agent("first", true, None), Ok(()));
}

#[test]
fn temporary_viewport_capture_never_authorizes_current_coordinates() {
    let mut lease = ControlLease::default();
    lease.observe("other");
    lease.invalidate_viewport();
    lease.observe_temporary("agent");
    assert!(lease.admit_agent("other", true, None).is_err());
    assert!(lease.admit_agent("agent", true, None).is_err());
    assert!(lease.admit_agent("agent", true, Some(u64::MAX)).is_err());
    lease.set_current(size(800, 600));
    assert!(lease.admit_agent("agent", true, None).is_err());
}

#[test]
fn canonical_viewport_is_independent_of_viewer_size() {
    let mut lease = ControlLease::default();
    let canonical = size(1200, 800);
    lease.set_canonical(canonical);
    lease.claim("desktop", 1, 1);
    lease.set_current(size(800, 600));
    assert_eq!(lease.canonical(), canonical);
}

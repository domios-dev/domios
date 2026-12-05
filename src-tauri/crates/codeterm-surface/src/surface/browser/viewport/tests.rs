use super::*;

fn size(width: f64, height: f64) -> ViewportRequest {
    ViewportRequest {
        width,
        height,
        dpr: 1.0,
    }
}

#[test]
fn viewers_do_not_change_the_agent_viewport_without_a_claim() {
    let mut model = ViewportOwner::default();
    model.start(Viewport::default());
    model
        .join("desktop".into(), size(1200.0, 800.0), false)
        .unwrap();
    model
        .join("phone".into(), size(390.0, 844.0), false)
        .unwrap();
    assert_eq!(model.owner(), None);
    assert_eq!(model.next_resize(), None);
    assert_eq!(model.request("desktop", size(1200.0, 800.0), false), None);
    assert_eq!(model.current(), Some(Viewport::default()));
}

#[test]
fn only_the_current_owner_can_resize_and_takeover_changes_owner() {
    let mut model = ViewportOwner::default();
    model.start(Viewport::default());
    model
        .join("desktop".into(), size(1200.0, 800.0), false)
        .unwrap();
    model
        .join("phone".into(), size(390.0, 844.0), false)
        .unwrap();
    assert_eq!(
        model.request("desktop", size(1200.0, 800.0), true),
        clamp(size(1200.0, 800.0))
    );
    assert_eq!(model.next_resize(), clamp(size(1200.0, 800.0)));
    assert_eq!(model.request("phone", size(390.0, 844.0), false), None);
    assert_eq!(
        model.request("desktop", size(900.0, 700.0), false),
        clamp(size(900.0, 700.0))
    );
    assert_eq!(model.next_resize(), clamp(size(900.0, 700.0)));
    assert!(model.request("phone", size(390.0, 844.0), true).is_some());
    assert_eq!(model.owner().as_deref(), Some("phone"));
    assert_eq!(model.request("desktop", size(800.0, 600.0), false), None);
    assert_eq!(model.next_resize(), clamp(size(390.0, 844.0)));
    assert_eq!(model.next_resize(), None);
}

#[test]
fn stale_disconnect_cannot_remove_a_reconnected_viewer() {
    let mut model = ViewportOwner::default();
    model.start(Viewport::default());
    let old = model
        .join("viewer".into(), size(800.0, 600.0), false)
        .unwrap();
    let fresh = model
        .join("viewer".into(), size(900.0, 700.0), false)
        .unwrap();
    model.request("viewer", size(900.0, 700.0), true);
    assert!(model.next_resize().is_some());
    assert!(!model.leave("viewer", old));
    assert_eq!(model.owner().as_deref(), Some("viewer"));
    assert!(model.leave("viewer", fresh));
    assert_eq!(model.owner(), None);
    assert_eq!(model.request("viewer", size(800.0, 600.0), false), None);
    model.restore(Viewport::default());
    assert_eq!(model.next_resize(), Some(Viewport::default()));
}

#[test]
fn recursive_invalid_and_unknown_viewers_cannot_claim() {
    assert!(recursive_viewer(Some("page"), Some("page")));
    assert!(!recursive_viewer(Some("page"), Some("other")));
    assert!(!recursive_viewer(None, None));
    let mut model = ViewportOwner::default();
    model.start(Viewport::default());
    assert_eq!(
        model.join("recursive".into(), size(640.0, 480.0), true),
        None
    );
    assert_eq!(
        model.join("invalid".into(), size(f64::NAN, 480.0), false),
        None
    );
    assert_eq!(model.request("recursive", size(640.0, 480.0), true), None);
    assert_eq!(model.request("unknown", size(640.0, 480.0), true), None);
    assert_eq!(model.next_resize(), None);
}

#[test]
fn explicit_agent_viewport_is_retained_until_a_user_claim() {
    let mut model = ViewportOwner::default();
    let agent = clamp(size(390.0, 844.0)).unwrap();
    model.start(Viewport::default());
    model.agent(agent);
    model
        .join("viewer".into(), size(800.0, 600.0), false)
        .unwrap();
    assert_eq!(model.current(), Some(agent));
    assert_eq!(model.next_resize(), None);
    assert!(model.request("viewer", size(800.0, 600.0), true).is_some());
    assert_eq!(model.next_resize(), clamp(size(800.0, 600.0)));
    model.restore(agent);
    assert_eq!(model.next_resize(), Some(agent));
}

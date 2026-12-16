use super::{MinimizedWebviewTracker, VisibilityTransition};

#[test]
fn minimize_and_restore_transitions_are_exact_and_idempotent() {
    let mut tracker = MinimizedWebviewTracker::default();

    // Ordinary non-minimized restores never toggle controller visibility.
    assert_eq!(tracker.on_restore("main"), VisibilityTransition::NoChange);
    assert!(!tracker.is_hidden("main"));
    assert!(!tracker.is_tracked("main"));

    // First minimize hides; repeated minimized messages are no-ops.
    let VisibilityTransition::Hide(hide_gen) = tracker.on_minimize("main") else {
        panic!("expected Hide transition");
    };
    assert!(tracker.is_hidden("main"));
    assert!(tracker.is_current_hide("main", hide_gen));
    assert_eq!(tracker.on_minimize("main"), VisibilityTransition::NoChange);

    // First restore schedules Show; duplicate restore while in flight is a no-op.
    let VisibilityTransition::Show(show_gen) = tracker.on_restore("main") else {
        panic!("expected Show transition");
    };
    assert!(!tracker.is_hidden("main"));
    assert!(tracker.is_tracked("main"));
    assert!(!tracker.is_current_hide("main", hide_gen));
    assert!(tracker.is_current_show("main", show_gen));
    assert_eq!(tracker.on_restore("main"), VisibilityTransition::NoChange);

    // Completing Show clears tracked state; later restores are no-ops.
    tracker.on_show_succeeded("main", show_gen);
    assert!(!tracker.is_tracked("main"));
    assert_eq!(tracker.on_restore("main"), VisibilityTransition::NoChange);
}

#[test]
fn failed_show_remains_tracked_and_retries_on_next_activation() {
    let mut tracker = MinimizedWebviewTracker::default();
    assert!(matches!(
        tracker.on_minimize("main"),
        VisibilityTransition::Hide(_)
    ));

    let VisibilityTransition::Show(first_gen) = tracker.on_restore("main") else {
        panic!("expected first Show transition");
    };
    // Simulate SetIsVisible(true) failure (COM error or dropped dispatch).
    tracker.on_show_failed("main", first_gen);
    assert!(tracker.is_tracked("main"));
    assert!(!tracker.is_current_show("main", first_gen));

    // Next activation/focus/resize retries Show with a fresh generation.
    let VisibilityTransition::Show(retry_gen) = tracker.on_restore("main") else {
        panic!("expected retry Show transition after failure");
    };
    assert_ne!(retry_gen, first_gen);
    assert!(tracker.is_current_show("main", retry_gen));

    // A stale failure callback from first_gen cannot reset retry_gen.
    tracker.on_show_failed("main", first_gen);
    assert!(tracker.is_current_show("main", retry_gen));

    tracker.on_show_succeeded("main", retry_gen);
    assert!(!tracker.is_tracked("main"));
}

#[test]
fn rapid_minimize_during_pending_restore_invalidates_stale_show() {
    let mut tracker = MinimizedWebviewTracker::default();
    assert!(matches!(
        tracker.on_minimize("main"),
        VisibilityTransition::Hide(_)
    ));
    let VisibilityTransition::Show(show_gen) = tracker.on_restore("main") else {
        panic!("expected Show transition");
    };
    let VisibilityTransition::Hide(second_hide_gen) = tracker.on_minimize("main") else {
        panic!("expected second Hide transition");
    };
    assert!(!tracker.is_current_show("main", show_gen));
    assert!(tracker.is_current_hide("main", second_hide_gen));

    // Stale show completion/failure cannot clear or alter the newer minimize state.
    tracker.on_show_succeeded("main", show_gen);
    tracker.on_show_failed("main", show_gen);
    assert!(tracker.is_current_hide("main", second_hide_gen));
}

#[test]
fn hide_cancelled_when_no_longer_iconic_clears_matching_generation_only() {
    let mut tracker = MinimizedWebviewTracker::default();
    let VisibilityTransition::Hide(gen1) = tracker.on_minimize("main") else {
        panic!("expected Hide transition");
    };
    tracker.on_hide_cancelled_not_iconic("main", gen1);
    assert!(!tracker.is_tracked("main"));

    let VisibilityTransition::Hide(gen2) = tracker.on_minimize("main") else {
        panic!("expected Hide transition");
    };
    tracker.on_hide_cancelled_not_iconic("main", gen1);
    assert!(tracker.is_current_hide("main", gen2));
}

#[test]
fn tracks_detached_windows_independently_and_cleans_up_on_destroy() {
    let mut tracker = MinimizedWebviewTracker::default();
    assert!(matches!(
        tracker.on_minimize("main"),
        VisibilityTransition::Hide(_)
    ));
    assert!(matches!(
        tracker.on_minimize("app-window-notes"),
        VisibilityTransition::Hide(_)
    ));

    // Restoring main leaves detached app window minimized.
    let VisibilityTransition::Show(main_show) = tracker.on_restore("main") else {
        panic!("expected main Show transition");
    };
    tracker.on_show_succeeded("main", main_show);
    assert!(!tracker.is_tracked("main"));
    assert!(tracker.is_hidden("app-window-notes"));

    // Closing a minimized detached window drops its tracked state cleanly.
    tracker.forget("app-window-notes");
    assert!(!tracker.is_tracked("app-window-notes"));
    assert_eq!(
        tracker.on_restore("app-window-notes"),
        VisibilityTransition::NoChange
    );
}

use super::{MinimizedWebviewTracker, VisibilityTransition};

#[test]
fn minimize_and_restore_transitions_are_exact_and_idempotent() {
    let mut tracker = MinimizedWebviewTracker::default();

    // Ordinary non-minimized resizes never toggle controller visibility.
    assert_eq!(
        tracker.on_resize("main", false),
        VisibilityTransition::NoChange
    );
    assert!(!tracker.is_hidden("main"));

    // First minimize hides; repeated minimized resizes are no-ops.
    assert_eq!(tracker.on_resize("main", true), VisibilityTransition::Hide);
    assert!(tracker.is_hidden("main"));
    assert_eq!(
        tracker.on_resize("main", true),
        VisibilityTransition::NoChange
    );

    // Restore shows once; subsequent resizes are no-ops.
    assert_eq!(tracker.on_resize("main", false), VisibilityTransition::Show);
    assert!(!tracker.is_hidden("main"));
    assert_eq!(
        tracker.on_resize("main", false),
        VisibilityTransition::NoChange
    );
}

#[test]
fn restore_before_show_prevents_duplicate_show_on_subsequent_resize() {
    let mut tracker = MinimizedWebviewTracker::default();
    assert_eq!(tracker.on_resize("main", true), VisibilityTransition::Hide);

    assert!(tracker.restore_if_hidden("main"));
    assert!(!tracker.is_hidden("main"));
    assert!(!tracker.restore_if_hidden("main"));
    assert_eq!(
        tracker.on_resize("main", false),
        VisibilityTransition::NoChange
    );
}

#[test]
fn tracks_detached_windows_independently_and_cleans_up_on_destroy() {
    let mut tracker = MinimizedWebviewTracker::default();
    assert_eq!(tracker.on_resize("main", true), VisibilityTransition::Hide);
    assert_eq!(
        tracker.on_resize("app-window-notes", true),
        VisibilityTransition::Hide
    );

    // Restoring main leaves detached app window minimized.
    assert_eq!(tracker.on_resize("main", false), VisibilityTransition::Show);
    assert!(!tracker.is_hidden("main"));
    assert!(tracker.is_hidden("app-window-notes"));

    // Closing a minimized detached window drops its tracked state cleanly.
    tracker.forget("app-window-notes");
    assert!(!tracker.is_hidden("app-window-notes"));
    assert_eq!(
        tracker.on_resize("app-window-notes", false),
        VisibilityTransition::NoChange
    );
}

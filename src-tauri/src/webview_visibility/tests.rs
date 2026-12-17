use super::{LockedTracker, MinimizedWebviewTracker, VisibilityTransition};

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

#[test]
fn restore_dispatch_runs_inline_without_holding_tracker_lock() {
    let tracker = LockedTracker::default();
    assert!(matches!(
        tracker.with(|state| state.on_minimize("main")),
        VisibilityTransition::Hide(_)
    ));

    let mut dispatched_gen = None;
    let transition = tracker.restore_and_dispatch("main", |generation| {
        dispatched_gen = Some(generation);
        // Simulate tauri-runtime-wry running `with_webview` inline on the main thread:
        // if the tracker lock were still held across dispatch, `try_with` returns `None`
        // (and `.lock()` would deadlock the UI thread).
        let is_current = tracker
            .try_with(|state| state.is_current_show("main", generation))
            .expect("tracker lock must be released before inline restore dispatch");
        assert!(is_current);
        tracker
            .try_with(|state| state.on_show_succeeded("main", generation))
            .expect("tracker lock must be available when inline restore completes");
    });

    assert_eq!(
        transition,
        VisibilityTransition::Show(dispatched_gen.expect("inline restore dispatch must run"))
    );
    assert!(!tracker.with(|state| state.is_tracked("main")));
}

#[test]
fn rehide_dispatch_runs_inline_without_holding_tracker_lock() {
    let tracker = LockedTracker::default();
    let VisibilityTransition::Hide(hide_gen) = tracker.with(|state| state.on_minimize("main"))
    else {
        panic!("expected Hide transition");
    };

    let mut rehidden_gen = None;
    let dispatched = tracker.rehide_if_minimized_and_dispatch(
        "main",
        || {
            tracker
                .try_with(|state| state.is_hidden("main"))
                .expect("tracker lock must be released before checking iconic state")
        },
        |generation| {
            rehidden_gen = Some(generation);
            let is_current = tracker
                .try_with(|state| state.is_current_hide("main", generation))
                .expect("tracker lock must be released before inline rehide dispatch");
            assert!(is_current);
        },
    );

    assert_eq!(dispatched, Some(hide_gen));
    assert_eq!(rehidden_gen, Some(hide_gen));

    // When the window is no longer iconic, rehide must not dispatch.
    let mut skipped_ran = false;
    let skipped = tracker.rehide_if_minimized_and_dispatch(
        "main",
        || false,
        |_| {
            skipped_ran = true;
        },
    );
    assert_eq!(skipped, None);
    assert!(!skipped_ran);
}

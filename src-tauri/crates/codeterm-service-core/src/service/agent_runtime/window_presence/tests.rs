use super::*;

fn tabs<const N: usize>(names: [&str; N]) -> HashSet<String> {
    names.map(str::to_owned).into()
}

/// Shows or leaves one tab without telling anybody, for tests that check who is told.
pub(in crate::service::agent_runtime) fn set(window: &str, sequence: u64, tab: Option<&str>) {
    let shown = tab.map(str::to_owned).into_iter().collect();
    PRESENCE
        .lock()
        .report(window, sequence, shown, Instant::now());
}

#[test]
fn a_tab_is_left_when_the_last_window_stops_showing_it() {
    let mut presence = Presence::default();
    let now = Instant::now();
    assert!(!presence.shows("a", now), "no window means nobody looks");
    assert!(presence.report("desk", 1, tabs(["a", "b"]), now).is_empty());
    assert!(presence.report("phone", 1, tabs(["a"]), now).is_empty());
    assert_eq!(presence.report("desk", 2, tabs([]), now), ["b"]);
    assert!(presence.shows("a", now));
    assert_eq!(presence.report("phone", 2, tabs([]), now), ["a"]);
    assert!(presence.report("phone", 3, tabs([]), now).is_empty());
}

#[test]
fn a_report_that_arrives_late_changes_nothing() {
    let mut presence = Presence::default();
    let now = Instant::now();
    presence.report("desk", 2, tabs([]), now);
    assert!(presence.report("desk", 1, tabs(["a"]), now).is_empty());
    assert!(!presence.shows("a", now));
}

#[test]
fn a_window_over_the_limit_is_not_counted_and_the_known_ones_go_on() {
    let mut presence = Presence::default();
    let now = Instant::now();
    for index in 0..MAX_WINDOWS {
        presence.report(&format!("window-{index}"), 1, tabs(["a"]), now);
    }
    presence.report("one-more", 1, tabs(["b"]), now);
    assert_eq!(presence.windows.len(), MAX_WINDOWS);
    assert!(!presence.shows("b", now), "its questions are pushed");
    presence.report("window-0", 2, tabs(["b"]), now);
    assert!(presence.shows("b", now));
}

#[test]
fn a_silent_window_is_gone_after_its_lease_and_a_repeat_extends_it() {
    let mut presence = Presence::default();
    let start = Instant::now();
    presence.report("desk", 1, tabs(["a"]), start);
    let repeat = start + LEASE / 2;
    presence.report("desk", 2, tabs(["a"]), repeat);
    let Lease::Until(until) = presence.lapse("desk", start + LEASE) else {
        panic!("the repeat keeps the window");
    };
    assert_eq!(until, repeat + LEASE);
    assert!(
        !presence.shows("a", until),
        "a lapsed window hides nothing, even before it is removed"
    );
    let Lease::Over(left) = presence.lapse("desk", until) else {
        panic!("the window fell silent");
    };
    assert_eq!(left, ["a"]);
    assert!(presence.windows.is_empty());
}

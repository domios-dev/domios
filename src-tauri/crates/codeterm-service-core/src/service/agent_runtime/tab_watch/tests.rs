use super::*;

#[test]
fn a_tab_stays_watched_until_its_last_window_leaves() {
    let tab = "watch-test-two-windows";
    assert!(!is_watched(tab), "no client connected means nobody looks");
    enter(tab);
    enter(tab);
    assert!(!leave(tab));
    assert!(is_watched(tab));
    assert!(leave(tab));
    assert!(!is_watched(tab));
    assert!(!leave(tab), "leaving is reported once");
}

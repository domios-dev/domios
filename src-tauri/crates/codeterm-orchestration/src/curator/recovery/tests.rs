use super::*;

#[test]
fn orphan_rule_keeps_owned_and_provisional_rounds() {
    assert!(is_orphan(None, "old"));
    let mut run = CuratorRun::default();
    assert!(!is_orphan(Some(&run), "new"));
    run.tab_id = Some("new".into());
    assert!(!is_orphan(Some(&run), "new"));
    assert!(is_orphan(Some(&run), "old"));
}

#[test]
fn orphan_finish_requires_the_exact_session_and_nonce() {
    assert!(binding_matches(
        Some("session"),
        Some("nonce"),
        Some("nonce"),
        Some("session"),
        Some("nonce")
    ));
    assert!(!binding_matches(
        Some("session"),
        Some("nonce"),
        Some("nonce"),
        Some("other"),
        Some("nonce")
    ));
    assert!(!binding_matches(
        Some("session"),
        Some("nonce"),
        Some("other"),
        Some("session"),
        Some("nonce")
    ));
    assert!(!binding_matches(
        Some("session"),
        Some("nonce"),
        Some("nonce"),
        Some("session"),
        None
    ));
}

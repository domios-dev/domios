use super::*;

#[test]
fn orphan_rule() {
    assert!(orphan(None, true));
    assert!(orphan(
        Some((&PlanStatus::Archived, &PlanMode::Execution)),
        true
    ));
    assert!(orphan(
        Some((&PlanStatus::Active, &PlanMode::Complete)),
        true
    ));
    assert!(orphan(
        Some((&PlanStatus::Active, &PlanMode::Execution)),
        false
    ));
    assert!(!orphan(
        Some((&PlanStatus::Active, &PlanMode::Execution)),
        true
    ));
}

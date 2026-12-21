use crate::store::UsageSource;
use crate::{UsageSample, UsageStore};

#[test]
fn usage_details_roundtrip() {
    let store = UsageStore::open_in_memory().unwrap();
    let details = serde_json::json!({
        "limits": [{"label":"Weekly · Fable","percent":47,"critical":true,"is_active":true}],
        "dollar_credits": [{"remaining_dollars":250,"resets_at":1793836800000_i64}],
        "extra_usage": {"enabled":false,"settings_url":"https://example.invalid/settings/usage"}
    });
    let mut sample = UsageSample::empty("fixture", "opaque", 1_000_000_000_000);
    sample.session_pct = Some(17.0);
    sample.usage_details = Some(details.clone());
    store.insert_snapshot(&sample).unwrap();
    let latest = store.get_latest("fixture", None).unwrap().unwrap();
    assert_eq!(latest.usage_details, Some(details));
    let mut absent = UsageSample::empty("fixture", "opaque", 1_000_000_000_001);
    absent.session_pct = Some(17.0);
    store.insert_snapshot(&absent).unwrap();
    assert!(store
        .get_latest("fixture", None)
        .unwrap()
        .unwrap()
        .usage_details
        .is_none());
}

#[test]
fn usage_details_respect_complete_vs_partial_sources() {
    let store = UsageStore::open_in_memory().unwrap();
    let details = serde_json::json!({
        "limits": [{"kind":"weekly_scoped","label":"Weekly · Fable","percent":47}]
    });
    let mut plan = UsageSample::empty("fixture", "opaque", 1_000_000_000_000);
    plan.session_pct = Some(17.0);
    plan.usage_details = Some(details.clone());
    store
        .insert_snapshot_from(&plan, UsageSource::Plan)
        .unwrap();

    let mut turn = UsageSample::empty("fixture", "opaque", 1_000_000_000_001);
    turn.session_pct = Some(21.0);
    store
        .insert_snapshot_from(&turn, UsageSource::Turn)
        .unwrap();
    assert_eq!(
        store
            .get_latest("fixture", None)
            .unwrap()
            .unwrap()
            .usage_details,
        Some(details.clone()),
        "a Turn event without details must not clear Plan details"
    );

    let mut plan_cleared = UsageSample::empty("fixture", "opaque", 1_000_000_000_002);
    plan_cleared.session_pct = Some(22.0);
    store
        .insert_snapshot_from(&plan_cleared, UsageSource::Plan)
        .unwrap();
    assert!(
        store
            .get_latest("fixture", None)
            .unwrap()
            .unwrap()
            .usage_details
            .is_none(),
        "a newer Plan snapshot without details clears stale Plan details"
    );

    let mut runtime_side = UsageSample::empty("fixture-rt", "opaque", 1_000_000_000_000);
    runtime_side.usage_details = Some(details.clone());
    store.insert_runtime_snapshot(&runtime_side).unwrap();
    let mut runtime_main = UsageSample::empty("fixture-rt", "opaque", 1_000_000_000_001);
    runtime_main.session_pct = Some(30.0);
    store.insert_runtime_snapshot(&runtime_main).unwrap();
    assert_eq!(
        store
            .get_latest("fixture-rt", None)
            .unwrap()
            .unwrap()
            .usage_details,
        Some(details),
        "a Runtime main-window event keeps prior Runtime side-limit details"
    );
}

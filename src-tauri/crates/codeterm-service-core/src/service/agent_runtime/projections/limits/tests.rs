use super::*;
fn merge(
    previous: Option<Reading<Vec<RuntimeRateLimit>>>,
    incoming: Vec<RuntimeRateLimit>,
    at: u64,
) -> Reading<Vec<RuntimeRateLimit>> {
    super::merge(previous, incoming, at, false).unwrap()
}

fn window(name: &str, reset: Option<u64>) -> RuntimeRateLimit {
    RuntimeRateLimit {
        window: name.into(),
        used_percent: 42.0,
        resets_at: reset,
        window_minutes: Some(300),
    }
}

#[test]
fn partial_windows_and_credit_only_updates_preserve_known_resets() {
    let first = merge(
        None,
        vec![window("primary", Some(500)), window("secondary", Some(900))],
        100,
    );
    let partial = merge(Some(first), vec![window("primary", None)], 200);
    assert_eq!(partial.value[0].resets_at, Some(500));
    assert_eq!(partial.value[1].resets_at, Some(900));
    let credits = merge(Some(partial), vec![], 300);
    assert_eq!(credits.captured_at, 200);
    assert_eq!(credits.value.len(), 2);
    assert_eq!(credits.value[0].resets_at, Some(500));
}

#[test]
fn authoritative_reset_replaces_only_its_window_and_old_events_cannot_revert_it() {
    let first = merge(
        None,
        vec![
            window("primary", Some(900)),
            window("secondary", Some(1000)),
        ],
        100,
    );
    let newer = merge(Some(first), vec![window("primary", Some(600))], 300);
    let older = merge(Some(newer), vec![window("primary", Some(800))], 200);
    assert_eq!(older.value[0].resets_at, Some(600));
    assert_eq!(older.value[1].resets_at, Some(1000));
}

#[test]
fn expired_windows_are_dropped_without_inventing_a_new_cycle() {
    let first = merge(
        None,
        vec![window("primary", Some(500)), window("secondary", None)],
        100,
    );
    let expired = merge(Some(first), vec![], 500);
    assert_eq!(expired.value.len(), 1);
    assert_eq!(expired.value[0].window, "secondary");
    let first = merge(None, vec![window("primary", Some(900))], 100);
    let replaced = merge(Some(first), vec![window("primary", Some(200))], 300);
    let partial = merge(Some(replaced), vec![window("primary", None)], 400);
    assert_eq!(partial.value[0].resets_at, None);
}

#[test]
fn accumulated_windows_keep_the_runtime_resource_bound() {
    let first = merge(
        None,
        (0..8)
            .map(|index| window(&index.to_string(), Some(900)))
            .collect(),
        100,
    );
    assert!(super::merge(
        Some(first.clone()),
        vec![window("overflow", Some(1000))],
        200,
        false
    )
    .is_err());
    let replaced = merge(Some(first), vec![window("new", Some(1000))], 900);
    assert_eq!(replaced.value.len(), 1);
    assert_eq!(replaced.value[0].window, "new");
}

#[test]
fn a_models_limit_is_named_by_its_real_window() {
    assert_eq!(scoped_label("Large", None), "Weekly · Large");
    assert_eq!(scoped_label("Large", Some(10_080)), "Weekly · Large");
    assert_eq!(scoped_label("Large#primary", Some(300)), "5-hour · Large");
    assert_eq!(scoped_label("Large#primary", Some(1440)), "1-day · Large");
    assert_eq!(scoped_label("Large#primary", None), "Large");
}

#[test]
fn many_model_limits_leave_room_for_the_account_windows() {
    let models = |from: usize| {
        (from..from + 6)
            .map(|index| window(&format!("model:{index}"), Some(900)))
            .collect::<Vec<_>>()
    };
    let held = merge(Some(merge(None, models(0), 100)), models(6), 200);
    let held = merge(
        Some(held),
        vec![window("primary", Some(500)), window("secondary", Some(900))],
        300,
    );
    assert_eq!(held.value.len(), 8);
}

#[test]
fn complete_snapshot_replaces_dropped_account_windows_without_touching_model_or_credit_updates() {
    let mut primary_short = window("primary", Some(500));
    primary_short.window_minutes = Some(300);
    let mut secondary_week = window("secondary", Some(900));
    secondary_week.window_minutes = Some(10_080);
    let model = window("model:Spark", Some(950));
    let first = super::merge(None, vec![primary_short, secondary_week, model], 100, true).unwrap();

    // Primary switches to the weekly window alone: stale secondary is dropped, model limit stays,
    // and the old 5h reset is not carried onto the 7d window.
    let mut primary_week = window("primary", None);
    primary_week.used_percent = 10.0;
    primary_week.window_minutes = Some(10_080);
    let weekly_only = super::merge(Some(first), vec![primary_week], 200, true).unwrap();
    assert_eq!(weekly_only.value.len(), 2);
    let primary = weekly_only
        .value
        .iter()
        .find(|w| w.window == "primary")
        .unwrap();
    assert_eq!(primary.window_minutes, Some(10_080));
    assert_eq!(primary.resets_at, None);
    assert!(weekly_only.value.iter().any(|w| w.window == "model:Spark"));

    // Side-limit-only and empty credit-only updates leave the account window intact.
    let side_only = super::merge(
        Some(weekly_only),
        vec![window("model:Other", Some(990))],
        300,
        true,
    )
    .unwrap();
    assert!(side_only.value.iter().any(|w| w.window == "primary"));
    let credit_only = super::merge(Some(side_only), vec![], 400, true).unwrap();
    assert!(credit_only.value.iter().any(|w| w.window == "primary"));
}

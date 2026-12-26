use super::*;
fn merge(
    previous: Option<Reading<Vec<RuntimeRateLimit>>>,
    incoming: Vec<RuntimeRateLimit>,
    at: u64,
) -> Reading<Vec<RuntimeRateLimit>> {
    super::merge(previous, incoming, at).unwrap()
}

fn window(name: &str, reset: Option<u64>) -> RuntimeRateLimit {
    RuntimeRateLimit {
        window: name.into(),
        used_percent: 42.0,
        resets_at: reset,
        window_minutes: match name {
            "primary" => Some(300),
            "secondary" => Some(10_080),
            _ => None,
        },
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
        200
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
fn live_merge_replaces_same_length_class_when_weekly_moves_between_slots() {
    let old_primary_weekly = RuntimeRateLimit {
        window: "primary".into(),
        used_percent: 10.0,
        resets_at: Some(900),
        window_minutes: Some(10_080),
    };
    let new_secondary_weekly = RuntimeRateLimit {
        window: "secondary".into(),
        used_percent: 14.0,
        resets_at: Some(1000),
        window_minutes: Some(10_080),
    };
    let first = merge(None, vec![old_primary_weekly], 100);
    let updated = merge(Some(first), vec![new_secondary_weekly], 200);
    assert_eq!(updated.value.len(), 1);
    assert_eq!(updated.value[0].window, "secondary");
    assert_eq!(updated.value[0].used_percent, 14.0);
    let refs: Vec<&RuntimeRateLimit> = updated.value.iter().collect();
    let (session, weekly) = select_session_and_weekly(&refs);
    assert!(session.is_none());
    assert_eq!(weekly.map(|w| w.used_percent), Some(14.0));
}

#[test]
fn live_merge_keeps_both_for_claude_session_only_then_weekly_only_events() {
    let session_only = RuntimeRateLimit {
        window: "primary".into(),
        used_percent: 22.0,
        resets_at: Some(500),
        window_minutes: Some(300),
    };
    let weekly_only = RuntimeRateLimit {
        window: "secondary".into(),
        used_percent: 48.0,
        resets_at: Some(900),
        window_minutes: Some(10_080),
    };
    let first = merge(None, vec![session_only], 100);
    let both = merge(Some(first), vec![weekly_only], 200);
    assert_eq!(both.value.len(), 2);
    let refs: Vec<&RuntimeRateLimit> = both.value.iter().collect();
    let (session, weekly) = select_session_and_weekly(&refs);
    assert_eq!(session.map(|w| w.used_percent), Some(22.0));
    assert_eq!(weekly.map(|w| w.used_percent), Some(48.0));
}

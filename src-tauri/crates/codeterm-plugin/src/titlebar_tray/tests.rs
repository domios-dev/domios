use serde_json::json;

use super::*;

#[test]
fn null_snapshot_is_hidden() {
    let snapshot = sanitize_snapshot(json!(null)).expect("null is hidden");
    assert!(!snapshot.visible);
    assert_eq!(snapshot.tone, TrayTone::Idle);
    assert!(snapshot.items.is_empty());
    assert!(snapshot.metrics.is_empty());
    assert!(snapshot.actions.is_empty());
}

#[test]
fn valid_snapshot_preserves_fields() {
    let snapshot = sanitize_snapshot(json!({
        "visible": true,
        "badge": "14G",
        "tone": "active",
        "tooltip": "Local models running",
        "title": "Inference",
        "subtitle": "2 models loaded",
        "metrics": [{ "label": "VRAM", "value": "14.2 / 24 GB" }],
        "items": [{
            "id": "m1",
            "title": "Qwen3 32B",
            "detail": "4-bit · 14.2 GB",
            "tone": "active",
            "actions": [{ "id": "unload", "label": "Unload", "tone": "warning" }]
        }],
        "actions": [{ "id": "stop_all", "label": "Stop all", "tone": "error" }]
    }))
    .expect("valid snapshot");

    assert!(snapshot.visible);
    assert_eq!(snapshot.badge.as_deref(), Some("14G"));
    assert_eq!(snapshot.tone, TrayTone::Active);
    assert_eq!(snapshot.title.as_deref(), Some("Inference"));
    assert_eq!(snapshot.subtitle.as_deref(), Some("2 models loaded"));
    assert_eq!(snapshot.metrics.len(), 1);
    assert_eq!(snapshot.items.len(), 1);
    assert_eq!(snapshot.items[0].actions.len(), 1);
    assert_eq!(snapshot.actions.len(), 1);
}

#[test]
fn sanitize_enforces_array_and_string_bounds() {
    let metrics: Vec<_> = (0..12)
        .map(|i| json!({ "label": format!("metric-{i}-{}", "x".repeat(60)), "value": "v".repeat(80) }))
        .collect();
    let item_actions: Vec<_> = (0..7)
        .map(|i| json!({ "id": format!("act-{i}"), "label": "a".repeat(70) }))
        .collect();
    let items: Vec<_> = (0..22)
        .map(|i| {
            json!({
                "id": format!("item-{i}"),
                "title": "t".repeat(120),
                "detail": "d".repeat(220),
                "actions": item_actions
            })
        })
        .collect();
    let footer_actions: Vec<_> = (0..6)
        .map(|i| json!({ "id": format!("foot-{i}"), "label": format!("Action {i}") }))
        .collect();

    let snapshot = sanitize_snapshot(json!({
        "badge": "b".repeat(40),
        "tooltip": "p".repeat(300),
        "title": "h".repeat(150),
        "subtitle": "s".repeat(200),
        "metrics": metrics,
        "items": items,
        "actions": footer_actions
    }))
    .expect("bounded snapshot");

    assert_eq!(
        snapshot.badge.as_deref().map(str::len),
        Some(MAX_TRAY_BADGE_CHARS)
    );
    assert_eq!(
        snapshot.tooltip.as_deref().map(str::len),
        Some(MAX_TRAY_TOOLTIP_CHARS)
    );
    assert_eq!(
        snapshot.title.as_deref().map(str::len),
        Some(MAX_TRAY_TITLE_CHARS)
    );
    assert_eq!(
        snapshot.subtitle.as_deref().map(str::len),
        Some(MAX_TRAY_SUBTITLE_CHARS)
    );
    assert_eq!(snapshot.metrics.len(), MAX_TRAY_METRICS);
    assert_eq!(
        snapshot.metrics[0].label.chars().count(),
        MAX_TRAY_LABEL_CHARS
    );
    assert_eq!(
        snapshot.metrics[0].value.chars().count(),
        MAX_TRAY_METRIC_VALUE_CHARS
    );
    assert_eq!(snapshot.items.len(), MAX_TRAY_ITEMS);
    assert_eq!(
        snapshot.items[0].title.chars().count(),
        MAX_TRAY_TITLE_CHARS
    );
    assert_eq!(
        snapshot.items[0]
            .detail
            .as_deref()
            .map(|s| s.chars().count()),
        Some(MAX_TRAY_DETAIL_CHARS)
    );
    assert_eq!(snapshot.items[0].actions.len(), MAX_TRAY_ITEM_ACTIONS);
    assert_eq!(snapshot.actions.len(), MAX_TRAY_FOOTER_ACTIONS);
}

#[test]
fn sanitize_normalizes_shared_sdk_tone_aliases() {
    for (raw_tone, expected) in [
        ("default", TrayTone::Idle),
        ("muted", TrayTone::Idle),
        ("idle", TrayTone::Idle),
        ("ok", TrayTone::Active),
        ("accent", TrayTone::Active),
        ("active", TrayTone::Active),
        ("warn", TrayTone::Warning),
        ("warning", TrayTone::Warning),
        ("danger", TrayTone::Error),
        ("error", TrayTone::Error),
    ] {
        let snapshot = sanitize_snapshot(json!({
            "tone": raw_tone,
            "items": [{
                "id": "i1",
                "title": "Item",
                "tone": raw_tone,
                "actions": [{ "id": "a1", "label": "Run", "tone": raw_tone }]
            }],
            "actions": [{ "id": "f1", "label": "Footer", "tone": raw_tone }]
        }))
        .expect("tone alias must parse");

        assert_eq!(snapshot.tone, expected, "root tone for {raw_tone}");
        assert_eq!(
            snapshot.items[0].tone,
            Some(expected),
            "item tone for {raw_tone}"
        );
        assert_eq!(
            snapshot.items[0].actions[0].tone,
            Some(expected),
            "item action tone for {raw_tone}"
        );
        assert_eq!(
            snapshot.actions[0].tone,
            Some(expected),
            "footer action tone for {raw_tone}"
        );
    }
}

#[test]
fn sanitize_rejects_malformed_payloads() {
    for bad in [
        json!(42),
        json!("not-an-object"),
        json!([]),
        json!({ "visible": "yes" }),
        json!({ "tone": "purple" }),
        json!({ "badge": 123 }),
        json!({ "metrics": "bad" }),
        json!({ "items": "bad" }),
        json!({ "actions": {} }),
        json!({ "items": [{ "id": "", "title": "x" }] }),
        json!({ "metrics": [{ "label": "VRAM", "value": "   " }] }),
    ] {
        let err = sanitize_snapshot(bad).expect_err("malformed snapshot must fail closed");
        assert!(matches!(err, TrayError::Malformed(_)));
    }
}

#[test]
fn validate_action_args_enforces_non_empty_bounded_ids() {
    assert_eq!(
        validate_action_args("  stop ", Some(" model-1 ")).expect("valid args"),
        ("stop".to_string(), Some("model-1".to_string()))
    );
    assert!(matches!(
        validate_action_args("   ", None),
        Err(TrayError::InvalidInput(_))
    ));
    assert!(matches!(
        validate_action_args(&"a".repeat(MAX_TRAY_ID_CHARS + 1), None),
        Err(TrayError::InvalidInput(_))
    ));
    assert!(matches!(
        validate_action_args("stop", Some("  ")),
        Err(TrayError::InvalidInput(_))
    ));
    assert!(matches!(
        validate_action_args("stop", Some(&"i".repeat(MAX_TRAY_ID_CHARS + 1))),
        Err(TrayError::InvalidInput(_))
    ));
}

#[test]
fn normalize_refresh_ms_clamps_bounds() {
    assert_eq!(normalize_refresh_ms(None), DEFAULT_TRAY_REFRESH_MS);
    assert_eq!(normalize_refresh_ms(Some(0)), MIN_TRAY_REFRESH_MS);
    assert_eq!(normalize_refresh_ms(Some(500)), MIN_TRAY_REFRESH_MS);
    assert_eq!(normalize_refresh_ms(Some(5_000)), 5_000);
    assert_eq!(normalize_refresh_ms(Some(999_999)), MAX_TRAY_REFRESH_MS);
}

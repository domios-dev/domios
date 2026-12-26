use super::*;
use crate::args::usage::{CompareArgs, FairnessCli, OverviewArgs, OverviewGroupByCli};

#[test]
fn overview_request_defaults_provider_model_and_machine_scope() {
    let body = overview_request_body(&OverviewArgs {
        from: "2026-11-01".into(),
        to: "2026-11-28".into(),
        tz: "Europe/Moscow".into(),
        bucket: None,
        group_by: OverviewGroupByCli::ProviderModel,
        provider: None,
        role: None,
    })
    .unwrap();
    assert_eq!(body["group_by"], "provider_model");
    assert_eq!(body["bucket"], "day");
    assert_eq!(body["range"]["tz"], "Europe/Moscow");
    assert_eq!(body["scope"]["kind"], "machine");
    assert_eq!(body["scope"]["includes_mesh_peers"], false);
    assert!(body["filters"]
        .as_object()
        .map(|o| o.is_empty())
        .unwrap_or(false));
}

#[test]
fn overview_request_maps_task_kind_group_by() {
    let body = overview_request_body(&OverviewArgs {
        from: "2026-11-01".into(),
        to: "2026-11-28".into(),
        tz: "UTC".into(),
        bucket: None,
        group_by: OverviewGroupByCli::TaskKind,
        provider: None,
        role: None,
    })
    .unwrap();
    assert_eq!(body["group_by"], "task_kind");
}

#[test]
fn overview_request_auto_week_bucket_and_filters() {
    let body = overview_request_body(&OverviewArgs {
        from: "2026-01-01".into(),
        to: "2026-03-01".into(),
        tz: "UTC".into(),
        bucket: None,
        group_by: OverviewGroupByCli::Role,
        provider: Some("grok".into()),
        role: Some("orchestrator".into()),
    })
    .unwrap();
    assert_eq!(body["bucket"], "week");
    assert_eq!(body["group_by"], "role");
    assert_eq!(body["filters"]["providers"], serde_json::json!(["grok"]));
    assert_eq!(
        body["filters"]["roles"],
        serde_json::json!(["orchestrator"])
    );
}

#[test]
fn overview_parent_sums_and_no_invented_dollars() {
    let groups = vec![serde_json::json!({
        "key": {"dimension": "provider", "id": "grok"},
        "label": "grok",
        "totals": {"new_input": 30, "generated": 6, "read_from_cache": 0, "turns": 3},
        "task_metrics": {"tasks": 2},
        "children": [
            {
                "key": {"dimension": "model", "id": "grok-4.5", "provider": "grok"},
                "label": "grok-4.5",
                "totals": {"new_input": 20, "generated": 4, "read_from_cache": 0, "turns": 2},
                "task_metrics": {"tasks": 1},
                "children": []
            },
            {
                "key": {"dimension": "model", "id": "grok-4.7", "provider": "grok"},
                "label": "grok-4.7",
                "totals": {"new_input": 10, "generated": 2, "read_from_cache": 0, "turns": 1},
                "task_metrics": {"tasks": 1},
                "children": []
            }
        ]
    })];
    parents_equal_child_sums(&groups).unwrap();
    let snapshot = serde_json::json!({
        "money": {"state": "not_recorded"},
        "tokens": {
            "groups": groups,
            "normalized_groups": [{
                "key": {"dimension": "provider", "id": "grok"},
                "totals": {"new_input": 15.0, "generated": 3.0, "read_from_cache": 0.0, "turns": 1.5},
                "task_metrics": {"tasks": 2},
                "children": []
            }]
        }
    });
    assert_eq!(snapshot["money"]["state"], "not_recorded");
    assert!(snapshot["tokens"]["groups"].as_array().unwrap().len() == 1);
    assert!(
        snapshot["tokens"]["normalized_groups"]
            .as_array()
            .unwrap()
            .len()
            == 1
    );
    assert!(snapshot.get("dollars").is_none());
    assert!(snapshot.get("cost_usd").is_none());
}

#[test]
fn compare_request_defaults_all_roles_and_providers_and_machine_scope() {
    let body = compare_request_body(&CompareArgs {
        from: "2026-11-01".into(),
        to: "2026-11-28".into(),
        tz: "UTC".into(),
        fairness: FairnessCli::SameTaskId,
        task_class_tag: None,
        task_class_section: None,
        plan: Some("pl_rqm8ca".into()),
        task_ids: vec!["task_a".into()],
        provider: None,
        role: None,
    })
    .unwrap();
    assert_eq!(body["fairness"], "same_task_id");
    assert!(body["filters"]["providers"].is_null());
    assert!(body["filters"]["roles"].is_null());
    assert_eq!(body["scope"]["kind"], "machine");
    assert_eq!(body["scope"]["includes_mesh_peers"], false);
    assert_eq!(body["plan_id"], "pl_rqm8ca");
    assert_eq!(body["task_ids"], serde_json::json!(["task_a"]));
}

#[test]
fn compare_request_requires_class_for_same_task_class() {
    let err = compare_request_body(&CompareArgs {
        from: "2026-11-01".into(),
        to: "2026-11-28".into(),
        tz: "UTC".into(),
        fairness: FairnessCli::SameTaskClass,
        task_class_tag: None,
        task_class_section: None,
        plan: None,
        task_ids: vec![],
        provider: None,
        role: None,
    })
    .unwrap_err();
    assert!(err.contains("task-class"));
}

#[test]
fn latest_renders_runtime_token_counters_and_all_normalized_windows() {
    let value = serde_json::json!({"runtime_usage":[{
        "tab_id":"own",
        "token_usage":{"value":{"input_tokens":12,"output_tokens":3,"cache_read_tokens":4,"used_tokens":15,"window_tokens":100}},
        "rate_limits":{"value":[{"window":"short","usedPercent":12.5},{"window":"extra","usedPercent":97.0}]}
    }]});
    assert_eq!(runtime_usage_lines(&value), vec![
        "tab own: input_tokens=12  output_tokens=3  cache_read_tokens=4  used_tokens=15  window_tokens=100",
        "tab own: short 12%  reset —",
        "tab own: extra 97%  reset —",
    ]);
}

#[test]
fn legacy_and_missing_runtime_counters_add_no_lines() {
    assert!(
        runtime_usage_lines(&serde_json::json!({"session_pct":10,"weekly_pct":20})).is_empty()
    );
    assert!(runtime_usage_lines(&serde_json::json!({"runtime_usage":[{"tab_id":"own","token_usage":null,"rate_limits":null}]})).is_empty());
}

#[test]
fn latest_lines_omit_absent_session_or_weekly_window() {
    assert_eq!(
        latest_lines(&serde_json::json!({"session_pct": null, "weekly_pct": 10.0})),
        vec!["weekly:  10%  reset —"]
    );
    assert_eq!(
        latest_lines(&serde_json::json!({"session_pct": 15.0, "weekly_pct": null})),
        vec!["session: 15%  reset —"]
    );
    assert_eq!(
        latest_lines(&serde_json::json!({"session_pct": 15.0, "weekly_pct": 10.0})),
        vec!["session: 15%  reset —", "weekly:  10%  reset —"]
    );
    assert_eq!(
        latest_lines(&serde_json::json!({"session_pct": null, "weekly_pct": null})),
        vec!["session: —  reset —", "weekly:  —  reset —"]
    );
}

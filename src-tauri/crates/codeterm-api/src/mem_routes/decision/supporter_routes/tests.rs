use super::*;
use codeterm_service_core::service::supporter::{
    Action, ActionRecord, SupporterRuntime, VerdictKind,
};

#[test]
fn supporter_feed_api_bounded_and_team_filtered() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = SupporterRuntime::new(dir.path().into());
    let team = Arc::new(parking_lot::Mutex::new("team_aabbccdd".to_owned()));
    let lookup = team.clone();
    runtime.attach_visibility(
        Arc::new(move |_| Some(lookup.lock().clone())),
        Arc::new(|_| {}),
    );
    for index in 0..110 {
        *team.lock() = if index % 2 == 0 {
            "team_aabbccdd"
        } else {
            "team_11223344"
        }
        .to_owned();
        runtime.action(ActionRecord {
            kind: VerdictKind::TabState,
            tab: Some("tab"),
            label: "other",
            confidence: 0.9,
            action: Action::WeakHint,
            reason: "launch_ready",
            asked: None,
        });
    }
    let query = Query::<SupporterFeedQuery>::try_from_uri(
        &"/api/supporter/activity?limit=999&team_id=team_aabbccdd"
            .parse()
            .unwrap(),
    )
    .unwrap()
    .0;
    let filtered = feed_snapshot(&runtime, query).unwrap();
    let entries = filtered["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 55);
    assert!(entries
        .iter()
        .all(|entry| entry["team_id"] == "team_aabbccdd"));
    let all = feed_snapshot(
        &runtime,
        SupporterFeedQuery {
            limit: Some(usize::MAX),
            team_id: None,
            memory_only: false,
        },
    )
    .unwrap();
    assert_eq!(all["entries"].as_array().unwrap().len(), 100);
    let empty = feed_snapshot(
        &runtime,
        SupporterFeedQuery {
            limit: Some(0),
            team_id: None,
            memory_only: false,
        },
    )
    .unwrap();
    assert_eq!(empty["entries"], json!([]));
    assert!(Query::<SupporterFeedQuery>::try_from_uri(
        &"/api/supporter/activity?limit=invalid".parse().unwrap()
    )
    .is_err());
}

#[test]
fn supporter_feed_api_applies_memory_filter_before_limit() {
    let dir = tempfile::tempdir().unwrap();
    let memory = json!({ "time": 1, "kind": "rerank" });
    let tab_check = json!({
        "time": 2, "kind": "tab_state", "label": "other", "reason": "no_adapter"
    });
    let heartbeat = json!({ "time": 3, "kind": "heartbeat", "action": "wake" });
    std::fs::write(
        dir.path().join("journal.jsonl"),
        format!("{memory}\n{tab_check}\n{heartbeat}\n"),
    )
    .unwrap();
    let runtime = SupporterRuntime::new(dir.path().into());
    let query = Query::<SupporterFeedQuery>::try_from_uri(
        &"/api/supporter/activity?limit=1&memory_only=true"
            .parse()
            .unwrap(),
    )
    .unwrap()
    .0;
    let filtered = feed_snapshot(&runtime, query).unwrap();
    let entries = filtered["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["kind"], "rerank");
    assert_eq!(entries[0]["label"], "relevance_scored");
    assert_eq!(runtime.feed(1, None).unwrap()[0]["kind"], "heartbeat");
}

#[test]
fn supporter_feed_api_redacts_untrusted_journal_fields() {
    let dir = tempfile::tempdir().unwrap();
    let secret = "sk-private-opaque-token";
    let screen = "private shell output\nrequest body";
    let record = json!({ "time": 1700000000, "team_id": "team_aabbccdd", "tab": secret, "kind": "tab_state",
        "label": screen, "confidence": 0.9, "action": secret, "reason": screen, "screen": screen,
        "token": secret, "body": screen, "distribution": { "choice": secret }, "budget": { "reached": false, "screen": screen } });
    let mut verdict = record.clone();
    verdict["kind"] = json!("rerank");
    verdict["action"] = json!("verdict");
    verdict["question_count"] = json!(10);
    std::fs::write(
        dir.path().join("journal.jsonl"),
        format!("{record}\n{verdict}\nmalformed\n"),
    )
    .unwrap();
    let runtime = SupporterRuntime::new(dir.path().into());
    let value = feed_snapshot(
        &runtime,
        SupporterFeedQuery {
            limit: None,
            team_id: None,
            memory_only: false,
        },
    )
    .unwrap();
    let text = value.to_string();
    assert!(!text.contains(secret));
    assert!(!text.contains(screen));
    assert_eq!(value["entries"][0]["label"], "redacted");
    assert_eq!(value["entries"][0]["action"], "notify_only");
    assert_eq!(value["entries"][0]["reason"], "redacted");
    assert!(value["entries"][0].get("distribution").is_none());
    assert_eq!(value["entries"].as_array().unwrap().len(), 2);
    for entry in value["entries"].as_array().unwrap() {
        assert!(entry.get("distribution").is_none());
        assert!(entry.get("tab").is_none());
        assert_eq!(entry["tab_id"], Value::Null);
    }
}

#[test]
fn supporter_spend_status_exposes_today_month_and_credit_state() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = SupporterRuntime::new(dir.path().into());
    let price = codeterm_decision::DecisionPricing {
        display_name: "Fixture".into(),
        input_usd_per_million: 0.5,
        output_usd_per_million: 0.5,
    };
    runtime.record_spend(
        "fixture",
        Some(&price),
        &Ok(codeterm_decision::DecisionResponse {
            answers: Default::default(),
            usage: Some(codeterm_decision::DecisionUsage {
                input_tokens: 1_000_000,
                output_tokens: 0,
            }),
        }),
    );
    let spend = serde_json::json!(spend_snapshot(&runtime, "fixture", Some(&price)));
    assert_eq!(spend["today"]["estimated_usd"], 0.5);
    assert_eq!(spend["month"]["estimated_usd"], 0.5);
    let unpriced = serde_json::json!(spend_snapshot(&runtime, "fixture", None));
    assert_eq!(unpriced["today"]["estimated_usd"], Value::Null);
    assert_eq!(unpriced["month"]["estimated_usd"], Value::Null);
}

#[test]
fn supporter_feed_omits_closed_team_entries() {
    let dir = tempfile::tempdir().unwrap();
    let closed_entry = json!({
        "time": 1700000001,
        "team_id": "team_24eda595",
        "kind": "tab_state",
        "label": "other",
        "action": "notify_only",
        "reason": "other"
    });
    let live_entry = json!({
        "time": 1700000002,
        "team_id": "team_6d379ed3",
        "kind": "tab_state",
        "label": "ready_idle",
        "action": "notify_only",
        "reason": "launch_ready"
    });
    let global_entry = json!({
        "time": 1700000003,
        "kind": "rerank"
    });
    std::fs::write(
        dir.path().join("journal.jsonl"),
        format!("{closed_entry}\n{live_entry}\n{global_entry}\n"),
    )
    .unwrap();
    let runtime = SupporterRuntime::new(dir.path().into());
    let live: std::collections::HashSet<String> =
        ["team_6d379ed3".to_string()].into_iter().collect();

    let closed_query = feed_snapshot_for_live_teams(
        &runtime,
        SupporterFeedQuery {
            limit: Some(50),
            team_id: Some("team_24eda595".into()),
            memory_only: false,
        },
        Some(&live),
    )
    .unwrap();
    assert_eq!(closed_query["entries"], json!([]));

    let all_query = feed_snapshot_for_live_teams(
        &runtime,
        SupporterFeedQuery {
            limit: Some(50),
            team_id: None,
            memory_only: false,
        },
        Some(&live),
    )
    .unwrap();
    let entries = all_query["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert!(entries
        .iter()
        .all(|entry| entry.get("team_id").and_then(Value::as_str) != Some("team_24eda595")));

    // Newer closed-Team entries must not truncate older live entries under `limit`.
    let trailing_closed = (1700000010..1700000015)
        .map(|ts| {
            json!({
                "time": ts,
                "team_id": "team_24eda595",
                "kind": "tab_state",
                "label": "other",
                "action": "notify_only",
                "reason": "other"
            })
            .to_string()
        })
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(
        dir.path().join("journal.jsonl"),
        format!("{live_entry}\n{global_entry}\n{trailing_closed}\n"),
    )
    .unwrap();
    let bounded = feed_snapshot_for_live_teams(
        &runtime,
        SupporterFeedQuery {
            limit: Some(2),
            team_id: None,
            memory_only: false,
        },
        Some(&live),
    )
    .unwrap();
    let bounded_entries = bounded["entries"].as_array().unwrap();
    assert_eq!(bounded_entries.len(), 2);
    assert!(bounded_entries
        .iter()
        .all(|entry| entry.get("team_id").and_then(Value::as_str) != Some("team_24eda595")));
}

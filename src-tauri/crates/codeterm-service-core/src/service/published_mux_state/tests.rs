use super::*;
use serde::Serializer;
use serde_json::json;
use std::sync::mpsc;
use std::time::Duration;

fn status_snapshot(generation: u64) -> serde_json::Value {
    json!({"generation": generation, "workspaces": [], "tabs": {
        "a": {"id": "a", "title": "A", "agent_state": {"state": "working"}},
        "b": {"id": "b", "title": "B", "agent_state": null}
    }, "tab_statuses": {"a": "Working", "b": "Idle"}})
}

#[test]
fn status_delta_uses_last_published_generation_and_carries_removals() {
    let initial = status_snapshot(1);
    let published = PublishedMuxState::new(1, &initial).unwrap();
    assert!(published
        .publish_change(10, &status_snapshot(10))
        .unwrap()
        .is_none());
    let mut next = status_snapshot(20);
    next["tabs"]["a"]["agent_state"] = json!({"state": "idle"});
    next["tab_statuses"].as_object_mut().unwrap().remove("a");
    assert_eq!(
        published.publish_change(20, &next).unwrap(),
        Some(json!({
            "generation": 20, "base_generation": 1,
            "status_deltas": {"a": {"status": null, "agent_state": {"state": "idle"}}}
        }))
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&published.read()).unwrap(),
        next
    );
    assert!(published.publish_change(19, &initial).unwrap().is_none());
}

#[test]
fn status_delta_ignores_last_active_at_ms_churn_alongside_status_transition() {
    let mut initial = status_snapshot(1);
    initial["tabs"]["a"]["last_active_at_ms"] = json!(1_000);
    let published = PublishedMuxState::new(1, &initial).unwrap();
    let mut next = status_snapshot(2);
    next["tabs"]["a"]["last_active_at_ms"] = json!(2_500);
    next["tabs"]["a"]["agent_state"] = json!({"state": "idle"});
    next["tab_statuses"]["a"] = json!("Idle");
    assert_eq!(
        published.publish_change(2, &next).unwrap(),
        Some(json!({
            "generation": 2,
            "base_generation": 1,
            "status_deltas": {"a": {"status": "Idle", "agent_state": {"state": "idle"}}}
        }))
    );
}

#[test]
fn any_structural_change_falls_back_to_refetch_including_mixed_status_batches() {
    for (field, value) in [
        ("title", json!("renamed")),
        ("cwd", json!("/changed")),
        (
            "backing",
            json!({"kind": "chatBackend", "plugin_id": "p", "session_id": "s"}),
        ),
    ] {
        let initial = status_snapshot(1);
        let published = PublishedMuxState::new(1, &initial).unwrap();
        let mut next = status_snapshot(3);
        next["tabs"]["a"][field] = value;
        next["tab_statuses"]["a"] = json!("Idle");
        assert_eq!(
            published.publish_change(3, &next).unwrap(),
            Some(json!({"generation": 3}))
        );
    }
    for field in ["tabs", "workspaces", "teams", "focused_tab_id"] {
        let initial = status_snapshot(1);
        let published = PublishedMuxState::new(1, &initial).unwrap();
        let mut next = status_snapshot(4);
        next[field] = json!(null);
        assert_eq!(
            published.publish_change(4, &next).unwrap(),
            Some(json!({"generation": 4}))
        );
    }
}

#[test]
fn live_tab_field_changes_and_removals_emit_compact_tab_deltas_without_status_deltas() {
    let encodings = || JSON_ENCODINGS.with(|count| count.get());
    let mut initial = status_snapshot(1);
    initial["tabs"]["a"]["pending_prompt"] = json!({"kind": "attention"});
    initial["tabs"]["a"]["provider_signals"] = json!({"background": {"running": {}}});
    let published = PublishedMuxState::new(1, &initial).unwrap();
    published.read();
    let before = encodings();

    let mut next = initial.clone();
    next["generation"] = json!(2);
    next["tabs"]["a"]["context"] = json!({"used_tokens": 1200, "limit_tokens": 200_000});
    next["tabs"]["a"]["provider_signals"] = json!({"background": {"running": {"bg-1": "running"}}});
    next["tabs"]["a"]
        .as_object_mut()
        .unwrap()
        .remove("pending_prompt");
    next["tab_statuses"]["a"] = json!("Idle");

    let frame = published.publish_frame(2, &next).unwrap().unwrap();
    assert!(
        !frame.ticker_only,
        "live tab field changes are durable desk state"
    );
    assert_eq!(
        encodings(),
        before,
        "tab_deltas must defer full snapshot encoding"
    );
    assert!(
        frame.event.get("status_deltas").is_none(),
        "older pages must not misread tab_deltas as a complete status_deltas frame"
    );
    assert_eq!(
        frame.event,
        json!({
            "generation": 2,
            "base_generation": 1,
            "tab_deltas": {
                "a": {
                    "fields": {
                        "context": {"used_tokens": 1200, "limit_tokens": 200_000},
                        "provider_signals": {"background": {"running": {"bg-1": "running"}}}
                    },
                    "removed": ["pending_prompt"],
                    "status": "Idle"
                }
            }
        })
    );

    // Clearing context without touching status emits removed only and omits status.
    let mut cleared = next.clone();
    cleared["generation"] = json!(3);
    cleared["tabs"]["a"]
        .as_object_mut()
        .unwrap()
        .remove("context");
    let frame2 = published.publish_frame(3, &cleared).unwrap().unwrap();
    assert!(!frame2.ticker_only);
    assert_eq!(
        frame2.event,
        json!({
            "generation": 3,
            "base_generation": 2,
            "tab_deltas": {
                "a": {
                    "removed": ["context"]
                }
            }
        })
    );
}

#[test]
fn first_read_has_a_complete_snapshot_and_shares_its_buffer() {
    let initial = json!({ "generation": 1, "tabs": {} });
    let published = PublishedMuxState::new(1, &initial).unwrap();
    let first = published.read();
    let second = published.read();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&first).unwrap(),
        initial
    );
    assert_eq!(first.as_ptr(), second.as_ptr());
}

#[test]
fn silent_emits_reuse_the_published_payload_without_json_encoding() {
    let published = PublishedMuxState::new(1, &status_snapshot(1)).unwrap();
    let first = published.read();
    let initial_encodings = JSON_ENCODINGS.with(|count| count.get());
    for generation in 2..100 {
        assert!(published
            .publish_change(generation, &status_snapshot(generation))
            .unwrap()
            .is_none());
        assert_eq!(published.read().as_ptr(), first.as_ptr());
    }
    assert_eq!(JSON_ENCODINGS.with(|count| count.get()), initial_encodings);
    let mut changed = status_snapshot(100);
    changed["tabs"]["a"]["title"] = json!("Changed");
    assert!(published.publish_change(100, &changed).unwrap().is_some());
    assert_eq!(
        JSON_ENCODINGS.with(|count| count.get()),
        initial_encodings + 1
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&published.read()).unwrap(),
        changed
    );
}

#[test]
fn working_ticker_frames_defer_encoding_and_are_ticker_only() {
    let encodings = || JSON_ENCODINGS.with(|count| count.get());
    let ticking = |generation: u64, elapsed: u64, last_active: u64| {
        let mut snapshot = status_snapshot(generation);
        snapshot["tabs"]["a"]["agent_state"] = json!({
            "state": "working", "status_line": format!("Working {elapsed}ms"), "elapsed_ms": elapsed
        });
        snapshot["tabs"]["a"]["last_active_at_ms"] = json!(last_active);
        snapshot
    };
    let published = PublishedMuxState::new(1, &ticking(1, 1_000, 7)).unwrap();
    published.read();
    let before = encodings();
    let frame = published
        .publish_frame(2, &ticking(2, 2_000, 7))
        .unwrap()
        .unwrap();
    assert!(frame.ticker_only);
    assert_eq!(
        frame.event["status_deltas"]["a"]["agent_state"]["elapsed_ms"],
        2_000
    );
    assert_eq!(encodings(), before);
    assert!(published.read_encoded().is_none());
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&published.read()).unwrap(),
        ticking(2, 2_000, 7)
    );
    assert_eq!(published.read_versioned().0, 2);
    assert_eq!(
        published.read_encoded().map(|(generation, _)| generation),
        Some(2)
    );
    assert_eq!(encodings(), before + 1);

    let activity = published
        .publish_frame(3, &ticking(3, 3_000, 8))
        .unwrap()
        .unwrap();
    assert!(!activity.ticker_only);
    let mut outcome = ticking(4, 3_000, 8);
    outcome["tabs"]["a"]["agent_state"] =
        json!({"state": "idle", "phase": "interrupted", "elapsed_ms": 3_000});
    assert!(
        !published
            .publish_frame(4, &outcome)
            .unwrap()
            .unwrap()
            .ticker_only
    );
}

#[test]
fn activity_on_any_tab_or_an_empty_delta_is_not_ticker_only() {
    let snapshot = |generation: u64, elapsed: u64, b_active: u64| {
        let mut snapshot = status_snapshot(generation);
        snapshot["tabs"]["a"]["agent_state"] = json!({"state": "working", "elapsed_ms": elapsed});
        snapshot["tabs"]["b"]["last_active_at_ms"] = json!(b_active);
        snapshot
    };
    let published = PublishedMuxState::new(1, &snapshot(1, 1_000, 7)).unwrap();

    let other_tab_active = published
        .publish_frame(2, &snapshot(2, 2_000, 8))
        .unwrap()
        .unwrap();
    assert_eq!(
        other_tab_active.event["status_deltas"]
            .as_object()
            .map(|tabs| tabs.keys().cloned().collect::<Vec<_>>()),
        Some(vec!["a".to_string()])
    );
    assert!(!other_tab_active.ticker_only);

    let only_activity = published
        .publish_frame(3, &snapshot(3, 2_000, 9))
        .unwrap()
        .unwrap();
    assert_eq!(only_activity.event["status_deltas"], json!({}));
    assert!(!only_activity.ticker_only);
}

#[test]
fn already_fenced_emits_never_serialize_the_offered_snapshot() {
    struct Unexpected;
    impl Serialize for Unexpected {
        fn serialize<S: Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
            panic!("a fenced snapshot must not be serialized")
        }
    }
    let published = PublishedMuxState::new(20, &status_snapshot(20)).unwrap();
    for generation in [1, 19, 20] {
        assert!(published
            .publish_change(generation, &Unexpected)
            .unwrap()
            .is_none());
    }
    assert_eq!(published.read_versioned().0, 20);
}

struct PausedSnapshot {
    entered: mpsc::Sender<()>,
    release: mpsc::Receiver<()>,
    value: serde_json::Value,
}

impl Serialize for PausedSnapshot {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.entered.send(()).unwrap();
        self.release.recv_timeout(Duration::from_secs(2)).unwrap();
        self.value.serialize(serializer)
    }
}

#[test]
fn rebuild_does_not_block_readers_and_late_old_completion_cannot_roll_back() {
    let published = Arc::new(PublishedMuxState::new(1, &json!({ "generation": 1 })).unwrap());
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let worker_state = published.clone();
    let worker = std::thread::spawn(move || {
        worker_state
            .publish(
                2,
                &PausedSnapshot {
                    entered: entered_tx,
                    release: release_rx,
                    value: json!({ "generation": 2 }),
                },
            )
            .unwrap()
    });
    entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(published.read(), r#"{"generation":1}"#);
    assert!(published
        .publish(3, &json!({ "generation": 3, "title": "newest" }))
        .unwrap());
    release_tx.send(()).unwrap();
    assert!(!worker.join().unwrap());
    assert_eq!(published.read(), r#"{"generation":3,"title":"newest"}"#);
}

#[test]
fn unchanged_snapshot_is_silent_and_changed_snapshot_publishes_at_once() {
    let published =
        PublishedMuxState::new(1, &json!({ "generation": 1, "title": "first" })).unwrap();
    assert!(!published
        .publish(2, &json!({ "generation": 2, "title": "first" }))
        .unwrap());
    assert_eq!(
        published.read_versioned(),
        (
            1,
            Bytes::from_static(br#"{"generation":1,"title":"first"}"#)
        )
    );
    assert!(published
        .publish(51, &json!({ "generation": 51, "title": "second" }))
        .unwrap());
    assert_eq!(
        published.read_versioned(),
        (
            51,
            Bytes::from_static(br#"{"generation":51,"title":"second"}"#)
        )
    );
}

#[test]
fn silent_newer_generation_still_fences_an_older_late_publication() {
    let published = PublishedMuxState::new(1, &json!({ "generation": 1, "title": "a" })).unwrap();
    assert!(!published
        .publish(3, &json!({ "generation": 3, "title": "a" }))
        .unwrap());
    assert!(!published
        .publish(2, &json!({ "generation": 2, "title": "stale" }))
        .unwrap());
    assert_eq!(published.read(), r#"{"generation":1,"title":"a"}"#);
}

#[test]
fn equal_multiplexer_snapshot_is_silent_and_rename_publishes() {
    use crate::multiplexer::state::MultiplexerState;
    use codeterm_types::pty::TabStatus;

    let (mut state, first) = MultiplexerState::new();
    let workspace = state.list_workspaces()[0].id.clone();
    let mut tabs = vec![first];
    for _ in 0..12 {
        tabs.push(state.create_tab(&workspace).unwrap());
    }
    let snapshot = |state: &MultiplexerState| {
        let mut snapshot = state.snapshot();
        snapshot.tab_statuses = tabs
            .iter()
            .map(|tab| (tab.clone(), TabStatus::Working))
            .collect();
        snapshot
    };
    let initial = snapshot(&state);
    let published = PublishedMuxState::new(initial.generation, &initial).unwrap();
    let unchanged = snapshot(&state);
    assert!(!published.publish(unchanged.generation, &unchanged).unwrap());
    state.rename_tab(&tabs[3], "Renamed").unwrap();
    let renamed = snapshot(&state);
    assert!(published.publish(renamed.generation, &renamed).unwrap());
    assert_eq!(published.read_versioned().0, renamed.generation);
}

#[test]
fn serialization_failure_keeps_the_previous_snapshot() {
    struct Failed;
    impl Serialize for Failed {
        fn serialize<S: Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
            Err(serde::ser::Error::custom("opaque failure"))
        }
    }
    let published = PublishedMuxState::new(1, &json!({ "generation": 1 })).unwrap();
    assert!(published.publish(2, &Failed).is_err());
    assert_eq!(published.read(), r#"{"generation":1}"#);
}

#[test]
fn versioned_read_pairs_generation_with_the_same_published_body() {
    let published = PublishedMuxState::new(4, &json!({"generation": 4})).unwrap();
    let (generation, json) = published.read_versioned();
    assert_eq!(generation, 4);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&json).unwrap()["generation"],
        generation
    );
    assert!(published
        .publish(5, &json!({"generation": 5, "title": "changed"}))
        .unwrap());
    let (generation, json) = published.read_versioned();
    assert_eq!(generation, 5);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&json).unwrap()["generation"],
        generation
    );
}

#[test]
fn status_delta_stays_compact_for_snapshots_with_hoisted_runtime_assets() {
    use crate::multiplexer::state::MultiplexerState;
    use codeterm_types::pty::TabStatus;

    let (mut state, first) = MultiplexerState::new();
    let workspace = state.list_workspaces()[0].id.clone();
    let second = state.create_tab(&workspace).unwrap();
    for id in [&first, &second] {
        let tab = state.get_tab_mut(id).unwrap();
        tab.agent_type = Some("fixture-runtime".into());
        tab.agent_runtime_state = Some(json!({
            "state": "loaded",
            "epoch": 1,
            "iconSvg": "<svg><path d=\"M0 0\"/></svg>",
            "controls": {
                "commands": [{"name": "plan", "description": "Plan work"}],
                "configOptions": [{"id": "model", "name": "Model", "currentValue": "m1", "options": [{"value": "m1", "name": "M1"}]}]
            }
        }));
    }
    let snap = |state: &MultiplexerState, status: TabStatus| {
        let mut s = state.snapshot();
        s.tab_statuses.insert(first.clone(), status);
        s.tab_statuses.insert(second.clone(), TabStatus::Idle);
        s
    };
    let initial = snap(&state, TabStatus::Idle);
    let published = PublishedMuxState::new(initial.generation, &initial).unwrap();
    let next = snap(&state, TabStatus::Working);
    let delta = published
        .publish_change(next.generation, &next)
        .unwrap()
        .unwrap();
    assert_eq!(delta["base_generation"], initial.generation);
    assert!(delta.get("status_deltas").is_some());
    assert_eq!(delta["status_deltas"][&first]["status"], "Working");

    // Mutating a per-tab configOption currentValue emits a compact tab_delta carrying only the
    // changed tab and its referenced hoisted runtime_assets (omitting status_deltas for older pages).
    state.get_tab_mut(&first).unwrap().agent_runtime_state = Some(json!({
        "state": "loaded",
        "epoch": 1,
        "iconSvg": "<svg><path d=\"M0 0\"/></svg>",
        "controls": {
            "commands": [{"name": "plan", "description": "Plan work"}],
            "configOptions": [{"id": "model", "name": "Model", "currentValue": "m2", "options": [{"value": "m1", "name": "M1"}, {"value": "m2", "name": "M2"}]}]
        }
    }));
    let changed = snap(&state, TabStatus::Working);
    let signal = published
        .publish_change(changed.generation, &changed)
        .unwrap()
        .unwrap();
    assert_eq!(signal["generation"], changed.generation);
    assert_eq!(signal["base_generation"], next.generation);
    assert!(signal.get("status_deltas").is_none());
    let tab_deltas = signal["tab_deltas"].as_object().unwrap();
    assert_eq!(tab_deltas.len(), 1);
    assert!(tab_deltas.contains_key(&first));
    assert_eq!(
        tab_deltas[&first]["fields"]["agent_runtime_state"]["controls"]["configOptionValues"],
        json!(["m2"])
    );
    assert!(signal["runtime_assets"]["icons"].is_object());
    assert!(signal["runtime_assets"]["commands"].is_object());
    assert!(signal["runtime_assets"]["configOptions"].is_object());
}

#[test]
fn publish_frame_compares_snapshot_once_per_rcu_pass() {
    let calls = || EQUAL_EXCEPT_CALLS.with(|count| count.get());
    let initial = status_snapshot(1);
    let published = PublishedMuxState::new(1, &initial).unwrap();

    let before = calls();
    assert!(published
        .publish_frame(2, &status_snapshot(2))
        .unwrap()
        .is_none());
    assert_eq!(
        calls() - before,
        1,
        "unchanged publish must compare full snapshot once, not twice"
    );

    let mut next = status_snapshot(3);
    next["tabs"]["a"]["agent_state"] = json!({"state": "idle"});
    next["tab_statuses"]["a"] = json!("Idle");
    let before = calls();
    assert!(published.publish_frame(3, &next).unwrap().is_some());
    assert_eq!(
        calls() - before,
        1,
        "changed publish must compare full snapshot once, not twice"
    );
}

use codeterm_types::pty::AgentLiveState;
use serde_json::{json, Map, Value};

/// Per-tab fields that change while agents work without altering desk structure.
const LIVE_TAB_FIELDS: &[&str] = &[
    "agent_state",
    "last_active_at_ms",
    "last_opened_at_ms",
    "context",
    "provider_signals",
    "context_epoch_archives",
    "agent_runtime_state",
    "agent_runtime_config",
    "agent_runtime_questions",
    "structured_runtime_mode",
    "agent_session_id",
    "agent_session_name",
    "agent_session_model",
    "agent_planned_model",
    "agent_requested_model",
    "agent_provider_resolved_model",
    "model_fallback",
    "model_identity_mismatch",
    "pending_model_selection",
    "pending_model_switch_observation",
    "reasoning_effort_identity",
    "agent_booting",
    "boot_stage",
    "boot_failure_reason",
    "provisional_launch",
    "pending_prompt",
    "pending_prompt_kind",
    "pending_prompt_text_entry",
    "pending_prompt_link",
    "pending_delivery",
    "lost_turn",
    "turn_resume",
    "permission_auto_confirm",
    "permission_auto_confirmations",
    "auto_approve",
    "has_checklist",
    "focus_requested",
    "frozen",
    "slept_at_ms",
    "sleep_reason",
    "shell_command_state",
    "description",
];

fn is_live_tab_field(key: &str) -> bool {
    LIVE_TAB_FIELDS.contains(&key)
}

pub(super) fn equal_except(a: &Value, b: &Value, ignored: &[&str]) -> bool {
    match (a.as_object(), b.as_object()) {
        (Some(a), Some(b)) => {
            a.iter()
                .filter(|(key, _)| !ignored.contains(&key.as_str()))
                .all(|(key, value)| b.get(key) == Some(value))
                && b.keys()
                    .filter(|key| !ignored.contains(&key.as_str()))
                    .all(|key| a.contains_key(key))
        }
        _ => a == b,
    }
}

/// The client event for a change, plus `Some(ticker_only)` when clients can apply it
/// as a delta; `None` means clients refetch the whole state.
pub(super) fn frame(
    base: u64,
    before: &Value,
    generation: u64,
    after: &Value,
) -> (Value, Option<bool>) {
    match diff_tabs(before, after) {
        None => (json!({"generation": generation}), None),
        Some(TabDiff::StatusOnly(tabs)) => {
            // Activity churn on any tab, even one absent from the delta, is desk state.
            let ticker_only = !tabs.is_empty()
                && before.get("tab_statuses") == after.get("tab_statuses")
                && same_last_activity(before, after)
                && tabs.keys().all(|id| same_durable_state(before, after, id));
            (
                json!({"generation": generation, "base_generation": base, "status_deltas": tabs}),
                Some(ticker_only),
            )
        }
        Some(TabDiff::LiveTabs {
            tabs,
            runtime_assets,
        }) => {
            // Omit `status_deltas` so older pages treat this frame as a full refresh.
            let mut event = json!({
                "generation": generation,
                "base_generation": base,
                "tab_deltas": tabs,
            });
            if !runtime_assets.is_empty() {
                event["runtime_assets"] = Value::Object(runtime_assets);
            }
            (event, Some(false))
        }
    }
}

enum TabDiff {
    StatusOnly(Map<String, Value>),
    LiveTabs {
        tabs: Map<String, Value>,
        runtime_assets: Map<String, Value>,
    },
}

struct ChangedTab<'a> {
    id: &'a str,
    new_tab: &'a Map<String, Value>,
    status_changed: bool,
    new_status: Option<&'a Value>,
    fields: Map<String, Value>,
    removed: Vec<String>,
}

fn tab<'a>(state: &'a Value, id: &str) -> Option<&'a Value> {
    state.get("tabs")?.get(id)
}

fn same_last_activity(before: &Value, after: &Value) -> bool {
    let Some(tabs) = after.get("tabs").and_then(Value::as_object) else {
        return false;
    };
    tabs.iter().all(|(id, new)| {
        tab(before, id)
            .is_some_and(|old| old.get("last_active_at_ms") == new.get("last_active_at_ms"))
    })
}

fn same_durable_state(before: &Value, after: &Value, id: &str) -> bool {
    let durable = |state: &Value| {
        serde_json::from_value::<AgentLiveState>(tab(state, id)?.get("agent_state")?.clone())
            .ok()
            .map(|state| state.durable())
    };
    durable(before).is_some_and(|old| Some(old) == durable(after))
}

/// Unchanged tabs keep their prior asset refs; reject a delta if any existing asset key changed value.
fn runtime_assets_compatible(before: &Value, after: &Value) -> bool {
    let Some(old_assets) = before.get("runtime_assets").and_then(Value::as_object) else {
        return true;
    };
    let Some(new_assets) = after.get("runtime_assets").and_then(Value::as_object) else {
        return true;
    };
    old_assets.iter().all(|(bucket, old_entries)| {
        let Some(old_entries) = old_entries.as_object() else {
            return false;
        };
        let Some(new_entries) = new_assets.get(bucket).and_then(Value::as_object) else {
            return true;
        };
        old_entries.iter().all(|(key, old_val)| {
            new_entries
                .get(key)
                .is_none_or(|new_val| new_val == old_val)
        })
    })
}

fn copy_asset(
    bucket: &str,
    ref_key: Option<&str>,
    source: &Map<String, Value>,
    target: &mut Map<String, Value>,
) {
    let Some(key) = ref_key else {
        return;
    };
    let Some(value) = source
        .get(bucket)
        .and_then(Value::as_object)
        .and_then(|entries| entries.get(key))
    else {
        return;
    };
    let dest = target
        .entry(bucket.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Some(map) = dest.as_object_mut() {
        map.entry(key.to_owned()).or_insert_with(|| value.clone());
    }
}

fn collect_runtime_state_assets(
    state: &Value,
    source: &Map<String, Value>,
    target: &mut Map<String, Value>,
) {
    let Some(obj) = state.as_object() else {
        return;
    };
    copy_asset(
        "icons",
        obj.get("iconRef").and_then(Value::as_str),
        source,
        target,
    );
    copy_asset(
        "authentication",
        obj.get("authenticationRef").and_then(Value::as_str),
        source,
        target,
    );
    if let Some(controls) = obj.get("controls").and_then(Value::as_object) {
        copy_asset(
            "commands",
            controls.get("commandsRef").and_then(Value::as_str),
            source,
            target,
        );
        copy_asset(
            "modes",
            controls.get("modesRef").and_then(Value::as_str),
            source,
            target,
        );
        copy_asset(
            "configOptions",
            controls.get("configOptionsRef").and_then(Value::as_str),
            source,
            target,
        );
        copy_asset(
            "serviceTierAvailability",
            controls
                .get("serviceTierAvailabilityRef")
                .and_then(Value::as_str),
            source,
            target,
        );
    }
}

fn collect_runtime_config_assets(
    config: &Value,
    source: &Map<String, Value>,
    target: &mut Map<String, Value>,
) {
    let Some(obj) = config.as_object() else {
        return;
    };
    copy_asset(
        "serviceTierAvailability",
        obj.get("serviceTierAvailabilityRef")
            .and_then(Value::as_str),
        source,
        target,
    );
}

fn diff_tabs(before: &Value, after: &Value) -> Option<TabDiff> {
    if !equal_except(
        before,
        after,
        &["generation", "tab_statuses", "tabs", "runtime_assets"],
    ) {
        return None;
    }
    let old_tabs = before.get("tabs")?.as_object()?;
    let new_tabs = after.get("tabs")?.as_object()?;
    if old_tabs.len() != new_tabs.len() {
        return None;
    }
    let assets_changed = before.get("runtime_assets") != after.get("runtime_assets");
    if assets_changed && !runtime_assets_compatible(before, after) {
        return None;
    }

    let old_statuses = before.get("tab_statuses").and_then(Value::as_object);
    let new_statuses = after.get("tab_statuses").and_then(Value::as_object);
    let mut only_status_fields = true;
    let mut changed_tabs = Vec::new();

    for (id, new_tab_val) in new_tabs {
        let old_tab_val = old_tabs.get(id)?;
        let old_obj = old_tab_val.as_object()?;
        let new_obj = new_tab_val.as_object()?;
        let old_status = old_statuses.and_then(|statuses| statuses.get(id));
        let new_status = new_statuses.and_then(|statuses| statuses.get(id));
        let status_changed = old_status != new_status;
        let mut fields = Map::new();
        let mut removed = Vec::new();

        for (key, new_val) in new_obj {
            if old_obj.get(key) == Some(new_val) {
                continue;
            }
            if !is_live_tab_field(key) {
                return None;
            }
            if key != "last_active_at_ms" {
                if key != "agent_state" {
                    only_status_fields = false;
                }
                fields.insert(key.clone(), new_val.clone());
            }
        }
        for key in old_obj.keys() {
            if new_obj.contains_key(key) {
                continue;
            }
            if !is_live_tab_field(key) {
                return None;
            }
            if key != "last_active_at_ms" {
                if key != "agent_state" {
                    only_status_fields = false;
                }
                removed.push(key.clone());
            }
        }
        if status_changed || !fields.is_empty() || !removed.is_empty() {
            changed_tabs.push(ChangedTab {
                id: id.as_str(),
                new_tab: new_obj,
                status_changed,
                new_status,
                fields,
                removed,
            });
        }
    }

    if assets_changed && changed_tabs.is_empty() {
        return None;
    }

    if only_status_fields && !assets_changed {
        let mut status_map = Map::new();
        for changed in changed_tabs {
            status_map.insert(
                changed.id.to_owned(),
                json!({
                    "status": changed.new_status,
                    "agent_state": changed.new_tab.get("agent_state"),
                }),
            );
        }
        return Some(TabDiff::StatusOnly(status_map));
    }

    let mut tabs = Map::new();
    let mut runtime_assets = Map::new();
    let after_assets = after.get("runtime_assets").and_then(Value::as_object);
    for changed in changed_tabs {
        if let Some(assets) = after_assets {
            if let Some(state) = changed.fields.get("agent_runtime_state") {
                collect_runtime_state_assets(state, assets, &mut runtime_assets);
            }
            if let Some(config) = changed.fields.get("agent_runtime_config") {
                collect_runtime_config_assets(config, assets, &mut runtime_assets);
            }
        }
        let mut entry = Map::new();
        if !changed.fields.is_empty() {
            entry.insert("fields".into(), Value::Object(changed.fields));
        }
        if !changed.removed.is_empty() {
            entry.insert(
                "removed".into(),
                Value::Array(changed.removed.into_iter().map(Value::String).collect()),
            );
        }
        if changed.status_changed {
            entry.insert(
                "status".into(),
                changed.new_status.cloned().unwrap_or(Value::Null),
            );
        }
        tabs.insert(changed.id.to_owned(), Value::Object(entry));
    }
    Some(TabDiff::LiveTabs {
        tabs,
        runtime_assets,
    })
}

use codeterm_types::pty::AgentLiveState;
use serde_json::{json, Map, Value};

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

/// The client event for a change, plus `Some(ticker_only)` when it is a status
/// delta; `None` means clients refetch the whole state.
pub(super) fn frame(
    base: u64,
    before: &Value,
    generation: u64,
    after: &Value,
) -> (Value, Option<bool>) {
    let Some(tabs) = status_changes(before, after) else {
        return (json!({"generation": generation}), None);
    };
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

fn status_changes(before: &Value, after: &Value) -> Option<Map<String, Value>> {
    if !equal_except(before, after, &["generation", "tab_statuses", "tabs"]) {
        return None;
    }
    let old_tabs = before.get("tabs")?.as_object()?;
    let new_tabs = after.get("tabs")?.as_object()?;
    if old_tabs.len() != new_tabs.len() {
        return None;
    }
    let mut changes = Map::new();
    for (id, tab) in new_tabs {
        let old_tab = old_tabs.get(id)?;
        if !equal_except(old_tab, tab, &["agent_state", "last_active_at_ms"]) {
            return None;
        }
        let old_status = before
            .get("tab_statuses")
            .and_then(|statuses| statuses.get(id));
        let status = after
            .get("tab_statuses")
            .and_then(|statuses| statuses.get(id));
        if old_status != status || old_tab.get("agent_state") != tab.get("agent_state") {
            changes.insert(
                id.clone(),
                json!({"status": status, "agent_state": tab.get("agent_state")}),
            );
        }
    }
    Some(changes)
}

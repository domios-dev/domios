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
    let ticker_only = before.get("tab_statuses") == after.get("tab_statuses")
        && tabs.keys().all(|id| ticker_only_tab(before, after, id));
    (
        json!({"generation": generation, "base_generation": base, "status_deltas": tabs}),
        Some(ticker_only),
    )
}

fn ticker_only_tab(before: &Value, after: &Value, id: &str) -> bool {
    let tab = |state: &Value| state.get("tabs").and_then(|tabs| tabs.get(id)).cloned();
    let (Some(old), Some(new)) = (tab(before), tab(after)) else {
        return false;
    };
    let durable = |tab: &Value| {
        serde_json::from_value::<AgentLiveState>(tab.get("agent_state")?.clone())
            .ok()
            .map(|state| state.durable())
    };
    old.get("last_active_at_ms") == new.get("last_active_at_ms")
        && durable(&old).is_some_and(|old| Some(old) == durable(&new))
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

use crate::multiplexer::types::Tab;
use crate::service::{MuxEmitCause, ServiceContext};
use codeterm_plugin::agent_runtime::RuntimeContext;
use codeterm_types::agent::background_work::{
    BackgroundWorkKind, BackgroundWorkObservation, BackgroundWorkState,
};
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiveBackgroundStatus {
    Running,
    Completed,
    Killed,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RuntimeBackgroundUpdate {
    id: String,
    alias_ids: Vec<String>,
    status: LiveBackgroundStatus,
    kind: Option<BackgroundWorkKind>,
    label: Option<String>,
    run_identity: Option<String>,
    output_path: Option<String>,
}

fn str_field<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256
}

fn parse_status(raw: &str) -> Option<LiveBackgroundStatus> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "running" | "started" | "pending" | "pending_init" | "pendinginit" | "in_progress"
        | "inprogress" => Some(LiveBackgroundStatus::Running),
        "completed" | "finished" | "done" => Some(LiveBackgroundStatus::Completed),
        "failed" | "error" | "errored" => Some(LiveBackgroundStatus::Failed),
        "stopped" | "killed" | "cancelled" | "canceled" | "interrupted" | "shutdown" | "closed" => {
            Some(LiveBackgroundStatus::Killed)
        }
        "unknown" | "notfound" | "not_found" | "not found" => Some(LiveBackgroundStatus::Unknown),
        // Unrecognized or non-terminal state words (e.g. Codex "interacted",
        // "paused", or future states) change nothing; running marks end on a
        // known terminal/unknown state or at the latest when the process exits.
        _ => None,
    }
}

fn parse_kind(raw: Option<&str>) -> Option<BackgroundWorkKind> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "shell" | "terminal" | "bash" | "command" | "local_bash" | "monitor" => {
            Some(BackgroundWorkKind::Shell)
        }
        "subagent" | "agent" | "local_agent" | "remote_agent" | "in_process_teammate" => {
            Some(BackgroundWorkKind::Subagent)
        }
        _ => None,
    }
}

fn authority_matches(
    input: &Map<String, Value>,
    nonce_key: &str,
    epoch_key: &str,
    context: &RuntimeContext,
) -> bool {
    if let Some(nonce) = str_field(input, nonce_key) {
        if nonce != context.binding_nonce {
            return false;
        }
    }
    if let Some(epoch) = input.get(epoch_key).and_then(Value::as_u64) {
        if epoch != context.epoch {
            return false;
        }
    }
    true
}

fn extract_runtime_update(
    context: &RuntimeContext,
    item: &ChatMsg,
) -> Option<RuntimeBackgroundUpdate> {
    let input = item.tool_input.as_ref()?.as_object()?;
    if item.tool_name.as_deref() == Some("background_task") {
        if !authority_matches(
            input,
            "background_binding_nonce",
            "background_runtime_epoch",
            context,
        ) {
            return None;
        }
        let id = str_field(input, "background_task_id")
            .or_else(|| {
                item.tool_background_task_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
            })
            .filter(|id| valid_id(id))?;
        let status = parse_status(str_field(input, "background_status")?)?;
        if status == LiveBackgroundStatus::Running
            && input
                .get("background_is_backgrounded")
                .and_then(Value::as_bool)
                == Some(false)
        {
            return None;
        }
        let alias_ids = str_field(input, "background_agent_id")
            .filter(|alias| valid_id(alias) && *alias != id)
            .map(str::to_owned)
            .into_iter()
            .collect();
        let label = str_field(input, "background_label")
            .or_else(|| str_field(input, "background_description"))
            .or_else(|| str_field(input, "background_command"))
            .map(str::to_owned);
        let run_identity = str_field(input, "background_run_token")
            .or_else(|| str_field(input, "background_tool_use_id"))
            .filter(|id| valid_id(id))
            .map(str::to_owned);
        let output_path = str_field(input, "background_output_path").map(str::to_owned);
        return Some(RuntimeBackgroundUpdate {
            id: id.to_owned(),
            alias_ids,
            status,
            kind: parse_kind(str_field(input, "background_kind")),
            label,
            run_identity,
            output_path,
        });
    }

    if item.tool_kind.as_deref() == Some("agent")
        && item.tool_name.as_deref() == Some("agent_activity")
    {
        if input
            .get("background_is_backgrounded")
            .and_then(Value::as_bool)
            == Some(false)
        {
            return None;
        }
        if !authority_matches(
            input,
            "agent_binding_nonce",
            "agent_runtime_epoch",
            context,
        ) {
            return None;
        }
        if let Some(parent) = str_field(input, "agent_parent_thread_id") {
            if context.thread_id.as_deref() != Some(parent) {
                return None;
            }
        }
        let id = str_field(input, "background_task_id")
            .or_else(|| str_field(input, "agent_id"))
            .or_else(|| str_field(input, "agent_call_id"))
            .filter(|id| valid_id(id))?;
        let status = parse_status(str_field(input, "agent_state")?)?;
        let mut alias_ids = Vec::new();
        for key in ["agent_id", "agent_call_id"] {
            if let Some(alias) = str_field(input, key).filter(|alias| valid_id(alias) && *alias != id)
            {
                if !alias_ids.iter().any(|existing| existing == alias) {
                    alias_ids.push(alias.to_owned());
                }
            }
        }
        let label = str_field(input, "agent_description")
            .or_else(|| str_field(input, "agent_type"))
            .or_else(|| str_field(input, "agent_path"))
            .map(str::to_owned);
        let run_identity = str_field(input, "background_run_token")
            .or_else(|| str_field(input, "background_tool_use_id"))
            .filter(|id| valid_id(id))
            .map(str::to_owned);
        return Some(RuntimeBackgroundUpdate {
            id: id.to_owned(),
            alias_ids,
            status,
            kind: Some(BackgroundWorkKind::Subagent),
            label,
            run_identity,
            output_path: None,
        });
    }

    None
}

fn apply_update(
    roster: &mut codeterm_types::agent::background_work::BackgroundRoster,
    update: &RuntimeBackgroundUpdate,
) {
    let label = update.label.as_deref().unwrap_or("");
    let state = match update.status {
        LiveBackgroundStatus::Running => BackgroundWorkState::Running,
        LiveBackgroundStatus::Completed => BackgroundWorkState::Completed,
        LiveBackgroundStatus::Killed => BackgroundWorkState::Killed,
        LiveBackgroundStatus::Failed => BackgroundWorkState::Failed,
        LiveBackgroundStatus::Unknown => {
            roster.mark_unknown(&update.id, label);
            for alias in &update.alias_ids {
                roster.mark_unknown(alias, label);
            }
            return;
        }
    };
    roster.observe(
        &BackgroundWorkObservation {
            id: update.id.clone(),
            state,
            kind: update.kind,
            label: update.label.clone(),
            tool_use_id: update.run_identity.clone(),
            output_path: update.output_path.clone(),
        },
        label,
    );
    if !matches!(state, BackgroundWorkState::Running) {
        for alias in &update.alias_ids {
            if roster.running.contains_key(alias) {
                roster.observe(
                    &BackgroundWorkObservation {
                        id: alias.clone(),
                        state,
                        kind: update.kind,
                        label: update.label.clone(),
                        tool_use_id: update.run_identity.clone(),
                        output_path: None,
                    },
                    label,
                );
            }
        }
    }
}

/// Applies live runtime background-task and background-subagent chat items into
/// the tab's canonical `provider_signals.background` roster so every guard shares
/// the same live truth the chat UI shows.
pub(crate) fn observe_runtime_item(
    svc: &ServiceContext,
    context: &RuntimeContext,
    item: &ChatMsg,
) -> bool {
    let Some(update) = extract_runtime_update(context, item) else {
        return false;
    };
    let changed = {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(&context.tab_id).filter(|tab| {
            tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
                && tab.agent_session_id == context.thread_id
        }) else {
            return false;
        };
        let before = tab.provider_signals.background.clone();
        apply_update(&mut tab.provider_signals.background, &update);
        before != tab.provider_signals.background
    };
    if changed {
        svc.emit_state_changed(MuxEmitCause::BackgroundWork);
        super::super::provider_update::background_work_changed(svc, &context.tab_id);
        svc.wake_user_owner_on_state_change(&context.tab_id);
    }
    changed
}

/// Clears running background-work marks when a runtime process exits or retires
/// so a gone process never blocks guards forever.
pub(crate) fn invalidate_runtime_session(
    svc: &ServiceContext,
    tab_id: &str,
    thread_id: Option<&str>,
    binding_nonce: &str,
) -> bool {
    let changed = {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(tab_id).filter(|tab| {
            tab.session_binding_nonce.as_deref() == Some(binding_nonce)
                && thread_id.is_none_or(|thread| tab.agent_session_id.as_deref() == Some(thread))
        }) else {
            return false;
        };
        let before = tab.provider_signals.background.clone();
        tab.provider_signals.background.invalidate();
        before != tab.provider_signals.background
    };
    if changed {
        svc.emit_state_changed(MuxEmitCause::BackgroundWork);
        super::super::provider_update::background_work_changed(svc, tab_id);
        svc.wake_user_owner_on_state_change(tab_id);
    }
    changed
}

fn verified_runtime_processes(tab: &Tab) -> Option<&Vec<Value>> {
    let state = tab.agent_runtime_state.as_ref()?;
    if state.get("state").and_then(Value::as_str) != Some("loaded") {
        return None;
    }
    let (Some(session_id), Some(nonce)) = (
        tab.agent_session_id.as_deref(),
        tab.session_binding_nonce.as_deref(),
    ) else {
        return None;
    };
    let roster = state.get("backgroundProcesses")?;
    let matching_session = roster.get("rootThreadId").and_then(Value::as_str) == Some(session_id)
        && roster.get("bindingNonce").and_then(Value::as_str) == Some(nonce)
        && state.get("epoch").is_some()
        && roster.get("epoch") == state.get("epoch");
    matching_session
        .then(|| roster.get("processes").and_then(Value::as_array))
        .flatten()
        .filter(|processes| !processes.is_empty())
}

pub fn has_active_runtime_background_processes(tab: &Tab) -> bool {
    verified_runtime_processes(tab).is_some()
}

pub fn runtime_background_process_items(tab: &Tab) -> Vec<String> {
    let Some(processes) = verified_runtime_processes(tab) else {
        return Vec::new();
    };
    processes
        .iter()
        .filter_map(|entry| {
            let process_id = entry
                .get("processId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty());
            if process_id.is_some_and(|id| tab.provider_signals.background.running.contains_key(id))
            {
                return None;
            }
            let command = entry
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|cmd| !cmd.is_empty());
            Some(match (process_id, command) {
                (Some(id), Some(cmd)) => format!("{id}: {cmd}"),
                (Some(id), None) => id.to_owned(),
                (None, Some(cmd)) => cmd.to_owned(),
                (None, None) => "background process".to_owned(),
            })
        })
        .collect()
}

fn clean_display_label(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= 80 {
        return Some(collapsed);
    }
    let truncated: String = collapsed.chars().take(77).collect();
    Some(format!("{}...", truncated.trim_end()))
}

pub fn active_labels_for_tab(tab: &Tab) -> Vec<String> {
    let mut labels = Vec::new();
    for (id, label) in &tab.provider_signals.background.running {
        if let Some(clean) = clean_display_label(label) {
            labels.push(clean);
        } else {
            let fallback = match tab.provider_signals.background.kinds.get(id) {
                Some(BackgroundWorkKind::Subagent) => "a background agent",
                _ => "a background command",
            };
            labels.push(fallback.to_owned());
        }
    }
    if let Some(processes) = verified_runtime_processes(tab) {
        for entry in processes {
            let process_id = entry
                .get("processId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty());
            if process_id
                .is_some_and(|id| tab.provider_signals.background.running.contains_key(id))
            {
                continue;
            }
            let label = entry
                .get("command")
                .and_then(Value::as_str)
                .and_then(clean_display_label)
                .unwrap_or_else(|| "a background process".to_owned());
            labels.push(label);
        }
    }
    labels
}

pub fn active_items_for_tab(tab: &Tab) -> Vec<String> {
    let mut items = tab.provider_signals.background.items();
    items.extend(runtime_background_process_items(tab));
    items
}

pub fn has_active_for_tab(tab: &Tab) -> bool {
    !tab.provider_signals.background.running.is_empty()
        || has_active_runtime_background_processes(tab)
}

pub fn active_items(svc: &ServiceContext, tab_id: &str) -> Vec<String> {
    svc.mux
        .read()
        .get_tab(tab_id)
        .map(active_items_for_tab)
        .unwrap_or_default()
}

pub fn has_active(svc: &ServiceContext, tab_id: &str) -> bool {
    svc.mux
        .read()
        .get_tab(tab_id)
        .is_some_and(has_active_for_tab)
}

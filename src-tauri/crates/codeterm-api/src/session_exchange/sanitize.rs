use serde_json::{Map, Value};

use codeterm_service_core::session::store::LEAF_SESSION_ID_KEY;

mod typed;

pub(super) struct SanitizedPlanRows;

impl codeterm_service_core::service::plan::PlanExportEncoder for SanitizedPlanRows {
    fn encode<T: serde::Serialize>(
        &self,
        record: &T,
    ) -> Result<Value, codeterm_service_core::service::plan::PlanError> {
        sanitize_record(record).map_err(codeterm_service_core::service::plan::PlanError::Io)
    }
}

#[cfg(test)]
pub(super) fn sanitize_plan(plan: &codeterm_types::plan::Plan) -> Result<Value, String> {
    sanitize_record(plan)
}

fn sanitize_record(record: &impl serde::Serialize) -> Result<Value, String> {
    sanitize_typed(record, typed::Sanitizer::default())
}

pub(super) fn sanitize_desk(
    snapshot: &codeterm_service_core::session::store::SessionSnapshot,
) -> Result<Value, String> {
    sanitize_typed(snapshot, typed::Sanitizer::desk())
}

fn sanitize_typed(
    record: &impl serde::Serialize,
    sanitizer: typed::Sanitizer,
) -> Result<Value, String> {
    let safe = record
        .serialize(sanitizer)
        .map_err(|error| error.to_string())?;
    let raw = serde_json::to_value(record).map_err(|error| error.to_string())?;
    if serde_json::to_vec(&raw)
        .map_err(|error| error.to_string())?
        .len()
        != serde_json::to_vec(&safe)
            .map_err(|error| error.to_string())?
            .len()
    {
        return Err("Typed sanitization changed the serialized size".into());
    }
    Ok(safe)
}

const KEYS: &str = "version timestamp workspaces active_workspace_id teams id name tabs active_tab_id cwd provisioned_cwd protected sort_order task_keys next_sequence issued description split_tree type purpose icon utility_created_at created_at_ms close_restore shell_profile tab_id title title_level agent_type agent_type_locked agent_session_id agent_identity role role_profile team_id parent_tab_id spawned_by_tab_id report_target_tab_id report_target_mesh_peer ownership remote_origin_peer_id can_spawn depth chat_view auto_approve permission_auto_confirm audience agent_session_model agent_planned_model agent_requested_model agent_provider_resolved_model model_fallback model_identity_mismatch chatbackend_plugin_id chatbackend_session_id surface watcher pending_delivery orientation ratio children agent_runtime_state agent_runtime_config agent_runtime_questions session_binding_nonce reported_session_binding_nonce agent_state turn_resume boot_stage boot_failure_reason reasoning_effort restorable_launch context_epochs prior_session_bindings task_binding roleless_tracked managed lifecycle_epoch lifecycle_operation_id plan_id task_id attempt_id spawn_handle bound_at failed_provider structured_runtime_mode context_files context_skills worker_restart captured requested_model model requested_reasoning_effort resolved_reasoning_effort args agent_name identity_instructions permission_bypass_requested host_approval_choice selected_session_mode runtime_launch_options provider_id binding_nonce mode additional_directories network_access excluded_commands personality temp_dir settings systemPrompt effort state epoch reason active_turn_started_at_ms last_turn_duration_ms session_id start_epoch actual actual_source requested source manager_tab_id manager_name manager_closed lifecycle created_at workspace_id provider messages total seq content text thinking toolName toolInput toolResult toolUseId toolFlowId blocks data kind role status nextCursor threadId turnId items openItems index cursors turns stage questions objective goal format sanitized histories measurements snapshot prompt_bytes identity_bytes leaf_bytes history_bytes history_pages record_type page_size";
const IDS: &[&str] = &[
    "id",
    "tab_id",
    "workspace_id",
    "active_workspace_id",
    "active_tab_id",
    "team_id",
    "parent_tab_id",
    "spawned_by_tab_id",
    "report_target_tab_id",
    "manager_tab_id",
    "executor_tab_id",
    "orchestrator_tab_id",
    "reporter_tab_id",
    "agent_session_id",
    "session_id",
    "plan_id",
    "task_id",
    "attempt_id",
    "spawn_handle",
    "assigned_tab_id",
    "parent_task_id",
    "depends_on",
    "section_ids",
    "toolFlowId",
    "threadId",
    "turnId",
    "binding_nonce",
    "session_binding_nonce",
    "reported_session_binding_nonce",
];
const METADATA: &[&str] = &[
    "version",
    "agent_type",
    "provider",
    "provider_id",
    "chatbackend_plugin_id",
    "role",
    "role_profile",
    "purpose",
    "audience",
    "orientation",
    "shell_profile",
    "title_level",
    "model",
    "agent_session_model",
    "agent_requested_model",
    "agent_planned_model",
    "agent_provider_resolved_model",
    "requested_model",
    "effort",
    "mode",
    "lifecycle",
    "mimeType",
    "requested_reasoning_effort",
    "resolved_reasoning_effort",
    "actual",
    "actual_source",
    "planning_state",
    "priority",
    "paused_from_mode",
    "remote_dispatch_state",
    "taken_by_role",
    "author",
    "checkpoint_refusal",
    "refusal",
    "scope",
    "stage",
    "status",
    "backing_kind",
    "placement",
    "execution_intent",
    "continuation",
    "interruption",
    "qa_state",
    "review_stage",
    "structured_runtime_mode",
    "host_approval_choice",
    "selected_session_mode",
    "boot_stage",
    "type",
    "kind",
    "state",
];

pub(super) fn filler(text: &str) -> String {
    text.chars()
        .map(|character| match character {
            '"' | '\\' => '\\',
            '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => '\n',
            '\u{0}'..='\u{1f}' => '\u{0}',
            _ => match character.len_utf8() {
                1 => 'x',
                2 => '¢',
                3 => '□',
                _ => '🟦',
            },
        })
        .collect()
}

fn opaque(key: &str) -> bool {
    matches!(
        key,
        "toolInput" | "toolResult" | "data" | "context_files" | "ownership"
    )
}

fn private_key(field: &str, result: &Map<String, Value>) -> Result<String, String> {
    let mut characters: Vec<char> = filler(field).chars().collect();
    let positions: Vec<_> = characters
        .iter()
        .enumerate()
        .filter(|(_, c)| **c != '\\' && !c.is_control())
        .map(|(index, c)| {
            let (start, count) = match c.len_utf8() {
                1 => (u32::from(b'a'), 26),
                2 => (0x100, 256),
                3 => (0x2500, 1024),
                _ => (0x1f400, 1024),
            };
            (index, start, count)
        })
        .collect();
    for &(index, start, count) in &positions {
        characters[index] = char::from_u32(start + count - 1).expect("Filler scalar range");
    }
    loop {
        let key = characters.iter().collect::<String>();
        if !result.contains_key(&key) {
            return Ok(key);
        }
        let mut advanced = false;
        for &(index, start, count) in positions.iter().rev() {
            let current = u32::from(characters[index]);
            if current > start {
                characters[index] = char::from_u32(current - 1).expect("Filler scalar range");
                advanced = true;
                break;
            }
            characters[index] = char::from_u32(start + count - 1).expect("Filler scalar range");
        }
        if !advanced {
            return Err("Opaque key inventory exceeds same-size filler capacity".into());
        }
    }
}

#[derive(Clone, Copy)]
enum SchemaLocation {
    None,
    History,
    Transcript,
    Plan,
    ControlLoop,
    CuratorRound,
    Other,
}

impl SchemaLocation {
    fn child(self, field: &str) -> Self {
        match (self, field) {
            (Self::None, _) => Self::None,
            (Self::History, "transcript") => Self::Transcript,
            (Self::Plan, "control_loop") => Self::ControlLoop,
            (Self::ControlLoop, "last_round") => Self::CuratorRound,
            _ => Self::Other,
        }
    }

    fn preserves_enum(self, key: &str, value: &Value) -> bool {
        use codeterm_types::plan::{
            CuratorAsked, CuratorFailure, CuratorOutcome, CuratorSuspension,
        };

        match (self, key) {
            (Self::Transcript, "source") => value.as_str() == Some("host_chatbackend_log"),
            (Self::Transcript, "failure_code") => matches!(
                value.as_str(),
                Some("invalid_binding" | "missing" | "unreadable" | "incomplete")
            ),
            (Self::CuratorRound, "asked") => {
                serde_json::from_value::<CuratorAsked>(value.clone()).is_ok()
            }
            (Self::CuratorRound, "outcome") => {
                serde_json::from_value::<CuratorOutcome>(value.clone()).is_ok()
            }
            (Self::ControlLoop, "fallback_reason") => {
                serde_json::from_value::<CuratorFailure>(value.clone()).is_ok()
            }
            (Self::ControlLoop, "suspended_reason") => {
                serde_json::from_value::<CuratorSuspension>(value.clone()).is_ok()
            }
            _ => false,
        }
    }
}

fn walk(value: &Value, key: &str, private: bool, schema: SchemaLocation) -> Result<Value, String> {
    Ok(match value {
        Value::String(text) => {
            let preserve = !private
                && (IDS.contains(&key)
                    || key == LEAF_SESSION_ID_KEY
                    || METADATA.contains(&key)
                    || schema.preserves_enum(key, value));
            Value::String(if preserve { text.clone() } else { filler(text) })
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| walk(item, key, private, schema))
                .collect::<Result<_, _>>()?,
        ),
        Value::Object(object) => {
            let mut result = Map::new();
            let is_known = |field: &str| {
                !private
                    && (!matches!(schema, SchemaLocation::None)
                        || KEYS
                            .split_whitespace()
                            .chain([LEAF_SESSION_ID_KEY])
                            .any(|key| key == field))
            };
            let fields = object
                .iter()
                .filter(|(field, _)| is_known(field))
                .chain(object.iter().filter(|(field, _)| !is_known(field)));
            for (field, value) in fields {
                let known = is_known(field);
                let safe_field = if known {
                    field.clone()
                } else {
                    private_key(field, &result)?
                };
                if result.contains_key(&safe_field) {
                    return Err("Sanitization cannot preserve distinct opaque object keys at their original size".into());
                }
                result.insert(
                    safe_field,
                    walk(
                        value,
                        field,
                        private || opaque(field) || !known,
                        if value.is_string() {
                            schema
                        } else {
                            schema.child(field)
                        },
                    )?,
                );
            }
            Value::Object(result)
        }
        Value::Number(number) if private => {
            let raw = number.to_string();
            let masked: String = raw
                .chars()
                .map(|c| if c.is_ascii_digit() { '1' } else { c })
                .collect();
            let value: Value =
                serde_json::from_str(&masked).map_err(|_| "Cannot mask numeric secret")?;
            if serde_json::to_vec(&value).map_err(|e| e.to_string())?.len() != raw.len() {
                return Err("Cannot preserve numeric secret's serialized size".into());
            }
            value
        }
        _ => value.clone(),
    })
}

fn runtime_json(field: &str, raw: &Value) -> Result<Value, String> {
    let Some(object) = raw.as_object() else {
        return walk(raw, "", true, SchemaLocation::None);
    };
    let known = |key: &str| match field {
        "agent_runtime_config" => key == "systemPrompt",
        "agent_runtime_state" => matches!(key, "state" | "epoch" | "reason"),
        _ => false,
    };
    let mut safe = Map::new();
    for (key, value) in object {
        if known(key) {
            let preserve = match (key.as_str(), value) {
                ("state", Value::String(state)) => matches!(
                    state.as_str(),
                    "loaded" | "unloaded" | "loading" | "degraded" | "refused" | "unavailable"
                ),
                ("epoch", Value::Number(_)) => true,
                _ => false,
            };
            let value = walk(value, key, !preserve, SchemaLocation::None)?;
            safe.insert(key.clone(), value);
        }
    }
    for (key, value) in object {
        if !known(key) {
            let key = private_key(key, &safe)?;
            safe.insert(key, walk(value, "", true, SchemaLocation::None)?);
        }
    }
    Ok(Value::Object(safe))
}

#[cfg(test)]
pub(super) fn sanitize(value: &Value) -> Result<Value, String> {
    let safe = walk(value, "", false, SchemaLocation::None)?;
    if serde_json::to_vec(value).map_err(|e| e.to_string())?.len()
        != serde_json::to_vec(&safe).map_err(|e| e.to_string())?.len()
    {
        return Err("Sanitization changed the serialized size".into());
    }
    Ok(safe)
}

#[cfg(test)]
mod tests;

pub(super) fn sanitize_plans(value: &Value) -> Result<Value, String> {
    walk(value, "", false, SchemaLocation::Plan)
}

pub(super) fn sanitize_histories(value: &Value) -> Result<Value, String> {
    walk(value, "", false, SchemaLocation::History)
}

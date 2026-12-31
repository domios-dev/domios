use std::collections::HashMap;
use std::io::Read;

use codeterm_types::agent::chat_types::{ChatAttachment, ChatMsg};
use serde_json::{json, Value};

use super::cli_notices::{
    interruption_in, is_cut_off, is_task_notification, task_notification_label, Interruption,
};

const HEAD_BYTES: u64 = 262_144;
const MAX_TOOL_RESULT_CHARS: usize = 32_768;

fn is_image_display_metadata(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with("[Image: original ")
        && trimmed.contains(", displayed at ")
        && trimmed.ends_with(']')
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn summarize_tool(name: &str, input: &Value) -> (String, Option<String>) {
    let lower = name.to_ascii_lowercase();
    let kind = match lower.as_str() {
        "read" | "glob" | "grep" | "ls" | "webfetch" | "websearch" | "notebookread" => "read",
        "edit" | "write" | "multiedit" | "notebookedit" => "edit",
        "bash" | "bashoutput" | "killshell" => "command",
        "agent" | "task" => "agent",
        _ => "generic",
    };
    let raw_arg = non_empty_str(input.get("command"))
        .or_else(|| non_empty_str(input.get("file_path")))
        .or_else(|| non_empty_str(input.get("path")))
        .or_else(|| non_empty_str(input.get("pattern")))
        .or_else(|| non_empty_str(input.get("url")))
        .or_else(|| non_empty_str(input.get("description")));
    let args = raw_arg.map(|s| {
        let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
        collapsed.chars().take(140).collect()
    });
    (kind.to_owned(), args)
}

fn extract_tool_result_text(content: Option<&Value>) -> String {
    let raw = match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|entry| match entry {
                Value::String(s) => s.clone(),
                Value::Object(obj) => obj
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| entry.to_string()),
                _ => entry.to_string(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::Object(_)) => content.map(Value::to_string).unwrap_or_default(),
        _ => String::new(),
    };
    if raw.chars().count() > MAX_TOOL_RESULT_CHARS {
        let truncated: String = raw.chars().take(MAX_TOOL_RESULT_CHARS).collect();
        format!("{truncated}\n[truncated]")
    } else {
        raw
    }
}

pub(super) fn stored_history_available_from_head(session_id: &str, head: &str) -> bool {
    if session_id.trim().is_empty() || head.trim().is_empty() {
        return false;
    }
    let mut matched = false;
    for line in head.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let sid = non_empty_str(value.get("sessionId"))
            .or_else(|| non_empty_str(value.get("session_id")));
        if let Some(found) = sid {
            if found != session_id {
                return false;
            }
            matched = true;
        }
    }
    matched
}

pub(super) fn runtime_stored_history_available(cwd: &str, session_id: &str) -> bool {
    let Some(path) = super::sessions::session_file_path(cwd, session_id) else {
        return false;
    };
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = Vec::new();
    if file.take(HEAD_BYTES).read_to_end(&mut buf).is_err() {
        return false;
    }
    let head = String::from_utf8_lossy(&buf);
    stored_history_available_from_head(session_id, &head)
}

fn is_command_text(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with("<local-command-") || text.starts_with("<command-")
}

/// Native twin of `withQueuedPrompt` in the plugin's `sdk-host/transcriptRecords.mjs`.
fn with_queued_prompt(mut raw: Value) -> Value {
    let attachment = &raw["attachment"];
    let mode = &attachment["commandMode"];
    let prompt = &attachment["prompt"];
    let has_prompt = prompt.as_str().is_some_and(|text| !text.is_empty())
        || prompt.as_array().is_some_and(|blocks| !blocks.is_empty());
    if raw["type"] != "attachment"
        || attachment["type"] != "queued_command"
        || !(mode.is_null() || mode == "prompt")
        || !has_prompt
    {
        return raw;
    }
    let message = json!({ "role": "user", "content": prompt });
    let sent_as = non_empty_str(attachment.get("source_uuid")).map(str::to_owned);
    let named_mode = !mode.is_null();
    if let Some(record) = raw.as_object_mut() {
        record.remove("attachment");
        record.insert("type".into(), "user".into());
        record.insert("message".into(), message);
        if named_mode {
            record.insert("promptSource".into(), "queued".into());
        }
        if let Some(uuid) = sent_as {
            record.insert("uuid".into(), uuid.into());
        }
    }
    raw
}

/// Native twin of `unansweredTurnReplies` in the plugin's `sdk-host/transcriptRecords.mjs`.
#[derive(Default)]
struct UnansweredTurnReplies {
    commands: std::collections::HashSet<String>,
}

impl UnansweredTurnReplies {
    fn hides(&mut self, raw: &Value) -> bool {
        let kind = raw["type"].as_str();
        let content = &raw["message"]["content"];
        let command = kind == Some("system")
            || kind == Some("user")
                && match content {
                    Value::String(text) => is_command_text(text),
                    Value::Array(blocks) => blocks
                        .iter()
                        .any(|block| block["text"].as_str().is_some_and(is_command_text)),
                    _ => false,
                };
        if command {
            self.commands
                .extend(raw["uuid"].as_str().map(str::to_owned));
            return false;
        }
        let message = &raw["message"];
        kind == Some("assistant")
            && message["model"] == "<synthetic>"
            && raw["isApiErrorMessage"] == false
            && raw["error"].is_null()
            && message["usage"]["input_tokens"] == 0
            && message["usage"]["output_tokens"] == 0
            && !raw["parentUuid"]
                .as_str()
                .is_some_and(|parent| self.commands.contains(parent))
    }
}

fn interrupted_row(
    id: String,
    seq: i64,
    interruption: &Interruption,
    timestamp: Option<String>,
) -> ChatMsg {
    ChatMsg {
        id,
        seq,
        kind: "system".into(),
        system_subtype: Some("turn_interrupted".into()),
        tool_input: interruption
            .reason
            .as_ref()
            .map(|reason| json!({ "reason": reason })),
        timestamp,
        ..Default::default()
    }
}

#[derive(Default)]
struct PositionedRows {
    rows: Vec<ChatMsg>,
    offset: Option<u64>,
    ordinal: u32,
    beginnings: HashMap<String, codeterm_types::agent::delivery::SourceRecord>,
}
impl std::ops::Deref for PositionedRows {
    type Target = Vec<ChatMsg>;
    fn deref(&self) -> &Self::Target {
        &self.rows
    }
}
impl std::ops::DerefMut for PositionedRows {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.rows
    }
}
impl PositionedRows {
    fn push(&mut self, mut row: ChatMsg) {
        if let Some(offset) = self.offset {
            let ordinal = self.ordinal;
            self.ordinal += 1;
            row.source_record = self.beginnings.get(&row.id).cloned().or_else(|| {
                Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                    incarnation: String::new(),
                    record_start: offset,
                    record_row: ordinal,
                })
            });
        }
        if let Some(source) = &row.source_record {
            self.beginnings.insert(row.id.clone(), source.clone());
        }
        self.rows.push(row);
    }
}

pub(super) fn runtime_stored_records(
    session: &str,
    window: &crate::jsonl_window::records::RecordWindow,
) -> Result<Vec<ChatMsg>, String> {
    project(
        session,
        window.records.iter().map(|record| {
            let mut value = record.value.clone();
            if record.oversized
                && value.get("message").is_none()
                && value.get("attachment").is_none()
            {
                value["type"] = json!("oversized_record");
                if value.get("uuid").is_none() {
                    value["uuid"] = json!(format!("oversized-{}", record.offset));
                }
            }
            (record.row, Some(record.offset), value)
        }),
    )
}

pub(super) fn runtime_stored_history(
    session_id: &str,
    records: &str,
) -> Result<Vec<ChatMsg>, String> {
    project(
        session_id,
        records.lines().enumerate().filter_map(|(idx, line)| {
            serde_json::from_str::<Value>(line.trim())
                .ok()
                .map(|raw| (idx, None, raw))
        }),
    )
}

fn project(
    session_id: &str,
    records: impl IntoIterator<Item = (usize, Option<u64>, Value)>,
) -> Result<Vec<ChatMsg>, String> {
    let mut rows = PositionedRows::default();
    let mut tool_index_by_id: HashMap<String, usize> = HashMap::new();
    let mut block_cursor_by_msg: HashMap<String, usize> = HashMap::new();
    let mut seen_uuid_block_by_msg: HashMap<(String, String), usize> = HashMap::new();
    let mut seq: i64 = 0;
    let mut child_ordinal: u64 = 0;
    let mut unanswered = UnansweredTurnReplies::default();

    for (idx, offset, raw) in records {
        rows.offset = offset;
        rows.ordinal = 0;
        // A prompt queued during a turn is a person's text, whatever it says.
        let written = raw["type"] == "user";
        let raw = with_queued_prompt(raw);
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let record_sid =
            non_empty_str(obj.get("sessionId")).or_else(|| non_empty_str(obj.get("session_id")));
        if let Some(found) = record_sid {
            if found != session_id {
                return Err("Stored session identity differs".into());
            }
        }
        if obj.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || obj.get("isMeta").and_then(Value::as_bool) == Some(true)
            || unanswered.hides(&raw)
        {
            continue;
        }

        let base_id = non_empty_str(obj.get("uuid"))
            .map(str::to_owned)
            .unwrap_or_else(|| format!("hist-{idx}"));
        let timestamp = non_empty_str(obj.get("timestamp")).map(str::to_owned);
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");

        if kind == "system" {
            let subtype = obj.get("subtype").and_then(Value::as_str);
            if subtype == Some("compact_boundary") {
                seq += 1;
                rows.push(ChatMsg {
                    id: base_id,
                    seq,
                    kind: "system".into(),
                    system_subtype: Some("compact_boundary".into()),
                    content: "Context compacted".into(),
                    timestamp,
                    ..Default::default()
                });
            } else if subtype == Some("api_error") {
                if let Some(error) = obj.get("error").and_then(Value::as_str) {
                    seq += 1;
                    rows.push(ChatMsg {
                        id: base_id,
                        seq,
                        kind: "system".into(),
                        system_subtype: Some("api_error".into()),
                        content: error.to_owned(),
                        timestamp,
                        ..Default::default()
                    });
                }
            }
            continue;
        }

        if kind == "user" {
            let msg = obj.get("message").and_then(Value::as_object).unwrap_or(obj);
            if obj.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
                let text = msg.get("content").and_then(Value::as_str).unwrap_or("");
                if !text.trim().is_empty() {
                    seq += 1;
                    rows.push(ChatMsg {
                        id: base_id,
                        seq,
                        kind: "system".into(),
                        system_subtype: Some("compact_summary".into()),
                        content: text.to_owned(),
                        collapsed: true,
                        timestamp,
                        ..Default::default()
                    });
                }
                continue;
            }
            let interruption = msg
                .get("content")
                .filter(|_| written)
                .and_then(|content| interruption_in(&raw, content));
            if let Some(interruption) = interruption
                .as_ref()
                .filter(|found| found.beside_block.is_none())
            {
                seq += 1;
                rows.push(interrupted_row(base_id, seq, interruption, timestamp));
                continue;
            }
            if let Some(content) = msg.get("content").and_then(Value::as_str) {
                if is_task_notification(&raw, content) {
                    seq += 1;
                    rows.push(ChatMsg {
                        id: base_id,
                        seq,
                        kind: "status".into(),
                        system_subtype: Some("task_notification".into()),
                        content: task_notification_label(content),
                        timestamp,
                        ..Default::default()
                    });
                    continue;
                }
                if content.is_empty() || is_image_display_metadata(content) {
                    continue;
                }
                seq += 1;
                rows.push(ChatMsg {
                    id: base_id,
                    seq,
                    kind: "user".into(),
                    content: content.to_owned(),
                    timestamp,
                    ..Default::default()
                });
                continue;
            }
            let Some(blocks) = msg.get("content").and_then(Value::as_array) else {
                continue;
            };
            let mut text_parts = Vec::new();
            let mut user_ordinal = None;
            let mut attachments = Vec::new();
            let mut image_index = 0usize;
            let skipped = interruption.as_ref().and_then(|found| found.beside_block);
            for (index, block) in blocks.iter().enumerate() {
                rows.ordinal = index as u32;
                if Some(index) == skipped {
                    rows.ordinal += 1;
                    continue;
                }
                let Some(block_obj) = block.as_object() else {
                    rows.ordinal += 1;
                    continue;
                };
                match block_obj.get("type").and_then(Value::as_str) {
                    Some("tool_result") => {
                        if let Some(tool_use_id) =
                            block_obj.get("tool_use_id").and_then(Value::as_str)
                        {
                            let is_err =
                                block_obj.get("is_error").and_then(Value::as_bool) == Some(true);
                            let row_idx = match tool_index_by_id.get(tool_use_id) {
                                Some(&row_idx) => {
                                    rows.ordinal += 1;
                                    row_idx
                                }
                                None => {
                                    // The call is in an earlier window; the chat joins them by tool id.
                                    seq += 1;
                                    rows.push(ChatMsg {
                                        id: format!("{tool_use_id}:result"),
                                        seq,
                                        kind: "tool_result".into(),
                                        tool_id: Some(tool_use_id.to_owned()),
                                        timestamp: timestamp.clone(),
                                        ..Default::default()
                                    });
                                    let last = rows.len() - 1;
                                    let id = rows[last].id.clone();
                                    rows[last].source_record = None;
                                    rows.beginnings.remove(&id);
                                    last
                                }
                            };
                            let target = &mut rows[row_idx];
                            if is_cut_off(&raw, is_err) {
                                target.tool_status = Some("interrupted".into());
                                target.tool_interrupted = Some(true);
                                target.tool_error = Some(false);
                            } else {
                                target.tool_result =
                                    Some(extract_tool_result_text(block_obj.get("content")));
                                target.tool_error = Some(is_err);
                                target.tool_status =
                                    Some(if is_err { "error" } else { "completed" }.into());
                            }
                            target.tool_pairing = Some("paired".into());
                        } else {
                            rows.ordinal += 1;
                        }
                    }
                    Some("text") => {
                        if let Some(text) = block_obj.get("text").and_then(Value::as_str) {
                            if !is_image_display_metadata(text) {
                                if user_ordinal.is_none() {
                                    user_ordinal = Some(rows.ordinal);
                                    rows.ordinal += 1;
                                }
                                text_parts.push(text);
                            } else {
                                rows.ordinal += 1;
                            }
                        } else {
                            rows.ordinal += 1;
                        }
                    }
                    Some("image") => {
                        if user_ordinal.is_none() {
                            user_ordinal = Some(rows.ordinal);
                            rows.ordinal += 1;
                        }
                        image_index += 1;
                        let mime = block_obj
                            .get("source")
                            .and_then(|s| s.get("media_type"))
                            .and_then(Value::as_str)
                            .unwrap_or("image/png");
                        attachments.push(ChatAttachment {
                            id: format!("{base_id}:img:{image_index}"),
                            mime_type: mime.to_owned(),
                            ..Default::default()
                        });
                    }
                    Some("document") => {
                        if user_ordinal.is_none() {
                            user_ordinal = Some(rows.ordinal);
                            rows.ordinal += 1;
                        }
                        image_index += 1;
                        let mime = block_obj
                            .get("source")
                            .and_then(|s| s.get("media_type"))
                            .and_then(Value::as_str)
                            .unwrap_or("application/pdf");
                        attachments.push(ChatAttachment {
                            id: format!("{base_id}:doc:{image_index}"),
                            mime_type: mime.to_owned(),
                            ..Default::default()
                        });
                    }
                    _ => {
                        rows.ordinal += 1;
                    }
                }
            }
            let next_ordinal = blocks.len() as u32;
            rows.ordinal = user_ordinal.unwrap_or(rows.ordinal);
            let content = text_parts.join("\n").trim().to_owned();
            if !content.is_empty() || !attachments.is_empty() {
                seq += 1;
                rows.push(ChatMsg {
                    id: base_id.clone(),
                    seq,
                    kind: "user".into(),
                    content,
                    attachments: (!attachments.is_empty()).then_some(attachments),
                    timestamp: timestamp.clone(),
                    ..Default::default()
                });
            }
            rows.ordinal = rows.ordinal.max(next_ordinal);
            if let Some(interruption) = &interruption {
                seq += 1;
                let id = format!("{base_id}:interrupted");
                rows.push(interrupted_row(id, seq, interruption, timestamp));
            }
            continue;
        }

        if kind == "assistant" {
            let raw_msg = obj.get("message").and_then(Value::as_object);
            let msg = raw_msg.unwrap_or(obj);
            let msg_id = raw_msg.and_then(|m| non_empty_str(m.get("id")));
            let raw_uuid = non_empty_str(obj.get("uuid"));
            if let Some(content) = msg.get("content").and_then(Value::as_str) {
                if !content.is_empty() {
                    seq += 1;
                    rows.push(ChatMsg {
                        id: msg_id
                            .map(|id| format!("{id}:text:0"))
                            .unwrap_or_else(|| base_id.clone()),
                        seq,
                        kind: "assistant".into(),
                        content: content.to_owned(),
                        timestamp,
                        ..Default::default()
                    });
                }
                continue;
            }
            let Some(blocks) = msg.get("content").and_then(Value::as_array) else {
                continue;
            };
            let single_block_idx = if let Some(mid) = msg_id {
                if blocks.len() == 1 {
                    let api_idx = obj
                        .get("apiBlockIndex")
                        .and_then(Value::as_u64)
                        .and_then(|v| usize::try_from(v).ok());
                    let idx = if let Some(api_idx) = api_idx {
                        api_idx
                    } else if let Some(found) = raw_uuid.and_then(|uuid| {
                        seen_uuid_block_by_msg
                            .get(&(mid.to_owned(), uuid.to_owned()))
                            .copied()
                    }) {
                        found
                    } else {
                        *block_cursor_by_msg.get(mid).unwrap_or(&0)
                    };
                    if let Some(uuid) = raw_uuid {
                        seen_uuid_block_by_msg.insert((mid.to_owned(), uuid.to_owned()), idx);
                    }
                    let cursor = block_cursor_by_msg.entry(mid.to_owned()).or_insert(0);
                    *cursor = (*cursor).max(idx + 1);
                    Some(idx)
                } else if blocks.len() > 1 {
                    let cursor = block_cursor_by_msg.entry(mid.to_owned()).or_insert(0);
                    *cursor = (*cursor).max(blocks.len());
                    None
                } else {
                    None
                }
            } else {
                None
            };
            for (b, block) in blocks.iter().enumerate() {
                rows.ordinal = b as u32;
                let Some(block_obj) = block.as_object() else {
                    continue;
                };
                let block_idx = single_block_idx.unwrap_or(b);
                match block_obj.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        let thought = block_obj
                            .get("thinking")
                            .and_then(Value::as_str)
                            .or_else(|| block_obj.get("text").and_then(Value::as_str))
                            .unwrap_or("");
                        if !thought.is_empty() {
                            seq += 1;
                            rows.push(ChatMsg {
                                id: match msg_id {
                                    Some(mid) => format!("{mid}:thinking:{block_idx}"),
                                    None => format!("{base_id}:thinking:{b}"),
                                },
                                seq,
                                kind: "thinking".into(),
                                content: thought.to_owned(),
                                collapsed: true,
                                timestamp: timestamp.clone(),
                                ..Default::default()
                            });
                        }
                    }
                    Some("text") => {
                        if let Some(text) = block_obj
                            .get("text")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            seq += 1;
                            let id = match msg_id {
                                Some(mid) => format!("{mid}:text:{block_idx}"),
                                None if b == 0 && blocks.len() == 1 => base_id.clone(),
                                None => format!("{base_id}:text:{b}"),
                            };
                            rows.push(ChatMsg {
                                id,
                                seq,
                                kind: "assistant".into(),
                                content: text.to_owned(),
                                timestamp: timestamp.clone(),
                                ..Default::default()
                            });
                        }
                    }
                    Some("tool_use") => {
                        let (Some(tool_id), Some(tool_name)) = (
                            block_obj.get("id").and_then(Value::as_str),
                            block_obj.get("name").and_then(Value::as_str),
                        ) else {
                            continue;
                        };
                        let input = block_obj.get("input").cloned().unwrap_or_else(|| json!({}));
                        let (tool_kind, tool_args) = summarize_tool(tool_name, &input);
                        seq += 1;
                        let row = if tool_kind == "agent" {
                            child_ordinal += 1;
                            let mut meta = serde_json::Map::new();
                            meta.insert("agent_ordinal".into(), json!(child_ordinal));
                            meta.insert("agent_state".into(), json!("completed"));
                            if let Some(desc) = input.get("description").and_then(Value::as_str) {
                                meta.insert("agent_description".into(), json!(desc));
                            }
                            if let Some(model) = input.get("model").and_then(Value::as_str) {
                                meta.insert("agent_model".into(), json!(model));
                            }
                            ChatMsg {
                                id: tool_id.to_owned(),
                                seq,
                                kind: "tool_call".into(),
                                content: String::new(),
                                tool_id: Some(tool_id.to_owned()),
                                tool_kind: Some("agent".into()),
                                tool_name: Some("agent_activity".into()),
                                tool_status: Some("completed".into()),
                                tool_args,
                                tool_input: Some(Value::Object(meta)),
                                collapsed: true,
                                timestamp: timestamp.clone(),
                                ..Default::default()
                            }
                        } else {
                            ChatMsg {
                                id: tool_id.to_owned(),
                                seq,
                                kind: "tool_call".into(),
                                content: String::new(),
                                tool_id: Some(tool_id.to_owned()),
                                tool_kind: Some(tool_kind),
                                tool_name: Some(tool_name.to_owned()),
                                tool_status: Some("completed".into()),
                                tool_args,
                                tool_input: Some(input),
                                collapsed: true,
                                timestamp: timestamp.clone(),
                                ..Default::default()
                            }
                        };
                        let row_idx = rows.len();
                        tool_index_by_id.insert(tool_id.to_owned(), row_idx);
                        rows.push(row);
                    }
                    _ => {}
                }
            }
        }
    }

    Ok(rows.rows)
}

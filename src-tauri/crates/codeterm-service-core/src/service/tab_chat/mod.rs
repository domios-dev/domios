//! Per-tab JSONL chat tailers — UI-mode streaming pipeline.
//!
//! When a user flips a tab into UI mode the API caller starts a
//! `Tailer` keyed on `tab_id`. The tailer polls the session JSONL
//! through the provider plugin and emits delta messages via a
//! [`DeltaSink`]. The tailer keeps a byte-offset bookmark so each
//! poll only carries new content.
//!
//! All provider-specific logic (where the JSONL lives, how to parse
//! it) lives in plugins — this module only orchestrates
//! start/stop and shuttles the bytes through.

pub mod chatbackend_history;
pub mod closed_transcript;
mod content;
pub mod context_window;
pub(crate) mod file_events;
pub mod fork_history;
pub mod history_gap;
pub(crate) mod host_changes;
pub mod host_context;
pub mod host_page_edge;
pub mod host_pty_transcript;
pub mod host_reader;
pub mod host_visits;
pub mod jsonl_kernel;
pub mod raw_text_sink;
mod reader_scope;
pub mod registry;
pub(crate) mod restore_notice;
pub use restore_notice::snapshot as restore_notice_snapshot;
pub mod results;
pub mod resume;
pub mod resume_cursor;
pub mod row_cache;
mod runtime_snapshot;
pub mod runtime_stored;
pub mod session_segments;
pub mod session_window;
pub mod snapshot_flight;
mod snapshot_rows;
pub mod snapshot_source;
mod store_signal;
pub mod store_watch;
mod stored_snapshot;
pub mod structured_poller;
pub mod structured_sink;
pub mod tail_cache;
pub mod tailer;
mod timestamp;
pub(crate) mod visible_rows;

pub use registry::ChatRegistry;
pub use store_watch::{spawn_store_watch, StoreWatchConfig};
pub use structured_poller::{spawn_structured_poller, StructuredPollConfig};
pub use tailer::{
    spawn_raw_tailer, spawn_tailer, DeltaSink, RawTailConfig, RawTextSink, TailConfig, TailerHandle,
};

#[cfg(test)]
mod command_tests;
#[cfg(test)]
mod tailer_tests;

use crate::agent::chat_types::{
    ChatAttachment, ChatMsg, ChatTimelineMarker, InteractiveElement, RichMessage,
};
use content::{attachment_from_image, extract_tool_result_text};

pub const LIVE_CHAT_POLL_INTERVAL_MS: u64 = 100;

pub fn live_chat_poll_interval() -> std::time::Duration {
    std::time::Duration::from_millis(LIVE_CHAT_POLL_INTERVAL_MS)
}

/// Populate `msg.interactive` from the provider's capability. Called at every
/// provider-in-scope tail/snapshot/backfill site so both wire shapes carry it.
pub fn enrich_interactive(
    msg: &mut RichMessage,
    provider: &dyn crate::agent::provider::AgentProvider,
) {
    if msg.role == "user"
        && !msg.blocks.is_empty()
        && msg.blocks.iter().all(|block| block.kind == "text")
    {
        if let Some(commands) = provider.model_switch_commands() {
            let mut record = serde_json::json!({"type": commands.transcript.record_type});
            let mut content = &mut record;
            for key in &commands.transcript.content_path {
                content = &mut content[key];
            }
            *content = serde_json::Value::Array(
                msg.blocks
                    .iter()
                    .map(|block| {
                        let mut data = block.data.clone();
                        data["type"] = serde_json::Value::String(block.kind.clone());
                        data
                    })
                    .collect(),
            );
            if commands.transcript.is_command_record(&record) {
                msg.blocks.clear();
            }
        }
    }
    msg.interactive = if provider.supports_prompt_answers() {
        provider.parse_interactive_events(msg)
    } else {
        Vec::new()
    };
}

fn get_optional_string(data: &serde_json::Value, key: &str) -> Option<String> {
    data.get(key)
        .and_then(|value| value.as_str())
        .map(String::from)
}

/// Detect a single wrapping local-command XML tag, mirroring the desktop
/// `extractSingleXmlTag`. Returns (tag, inner body) on a full-string match.
fn extract_local_command(content: &str) -> Option<(String, String)> {
    let trimmed = content.trim();
    const TAGS: [&str; 5] = [
        "local-command-caveat",
        "local-command-stdout",
        "command-name",
        "command-message",
        "command-args",
    ];
    for tag in TAGS {
        let open = format!("<{tag}>");
        let close = format!("</{tag}>");
        if trimmed.starts_with(&open) && trimmed.ends_with(&close) {
            let body = &trimmed[open.len()..trimmed.len() - close.len()];
            return Some((tag.to_string(), body.to_string()));
        }
    }
    None
}

/// System provenance for an `isMeta` row, mirroring the desktop `metaSubtype`.
fn meta_subtype(content: &str) -> String {
    if content
        .trim_start()
        .starts_with("Base directory for this skill:")
    {
        "skill_context".to_string()
    } else {
        "meta".to_string()
    }
}

fn strip_ansi(s: &str) -> String {
    // Minimal CSI/SGR stripper for local-command stdout bodies.
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                while let Some(&n) = chars.peek() {
                    chars.next();
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Batch position of one parsed row: `ordinal` is its `seq`; `offset` names the
/// row only when its provider supplied no record anchor.
#[derive(Clone, Copy, Debug)]
pub struct RowOrigin {
    pub offset: u64,
    pub ordinal: usize,
}

impl RowOrigin {
    pub fn at(offset: u64, ordinal: usize) -> Self {
        Self { offset, ordinal }
    }
}

/// A uuid-less row is named by its own record start, so every read of the
/// session (snapshot, window, live, backfill) yields the same id.
fn record_id_base(rich: &RichMessage) -> Option<String> {
    rich.record_start
        .map(|start| format!("rec-{start}-{}", rich.record_row))
}

/// Flatten a row parsed from a session byte range.
pub fn rich_to_chat_msgs_at(rich: &RichMessage, origin: RowOrigin) -> Vec<ChatMsg> {
    let base =
        record_id_base(rich).unwrap_or_else(|| format!("{}-{}", origin.offset, origin.ordinal));
    flatten_rich(rich, &base, origin.ordinal as i64)
}

/// Flatten every row of one parsed range that began at `start_offset`.
pub fn rich_rows_to_chat_msgs(rows: &[RichMessage], start_offset: u64) -> Vec<ChatMsg> {
    rows.iter()
        .enumerate()
        .flat_map(|(i, r)| rich_to_chat_msgs_at(r, RowOrigin::at(start_offset, i)))
        .collect()
}

/// Flatten a live-delta row; `seq` is its position in the stream.
pub fn rich_to_chat_msgs_live(rich: &RichMessage, seq: usize) -> Vec<ChatMsg> {
    let base = record_id_base(rich).unwrap_or_else(|| seq.to_string());
    flatten_rich(rich, &base, seq as i64)
}

/// Unanchored flatten for callers with no session byte range; ids and `seq`
/// mean nothing outside that batch (send-evidence content extraction only).
pub fn rich_to_chat_msgs(rich: &RichMessage, base_id: usize) -> Vec<ChatMsg> {
    flatten_rich(rich, &base_id.to_string(), base_id as i64)
}

fn flatten_rich(rich: &RichMessage, fallback_base: &str, seq: i64) -> Vec<ChatMsg> {
    let mut out = apply_capabilities(
        rich,
        rich_to_chat_msgs_blocks(rich, fallback_base),
        fallback_base,
    );
    for m in &mut out {
        m.seq = seq;
        m.source_record = rich.record_start.map(|record_start| {
            codeterm_types::agent::delivery::SourceRecord::Jsonl {
                incarnation: String::new(),
                record_start,
                record_row: rich.record_row,
            }
        });
        m.refresh_segments();
    }
    out
}

pub fn stamp_record_incarnation(messages: &mut [ChatMsg], file_id: &registry::DurableFileId) {
    for message in messages {
        if let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
            incarnation: current,
            ..
        }) = &mut message.source_record
        {
            *current = file_id.as_str().to_owned();
        }
    }
}

pub fn stamp_session_incarnation(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    rows: &mut [ChatMsg],
) -> Result<(), String> {
    if !rows.iter().any(|row| {
        matches!(
            row.source_record.as_ref(),
            Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { .. })
        )
    }) {
        return Ok(());
    }
    let identity = session_file_identity(svc, provider_id, cwd, session_id)?;
    stamp_record_incarnation(rows, &identity);
    Ok(())
}

pub fn session_file_identity(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
) -> Result<registry::DurableFileId, String> {
    let path = svc
        .agent_registry
        .with_provider(provider_id, |provider| {
            provider.session_file_path_checked(cwd, session_id)
        })
        .transpose()
        .map_err(|error| error.to_string())?
        .flatten()
        .ok_or("Session transcript identity is unavailable")?;
    registry::durable_file_identity(&path)
        .map_err(|_| "Session transcript identity is unavailable".to_owned())
}

pub fn session_record_digest(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    record: &codeterm_types::agent::delivery::SourceRecord,
) -> Result<Option<String>, String> {
    use sha2::{Digest, Sha256};
    let codeterm_types::agent::delivery::SourceRecord::Jsonl { record_start, .. } = record else {
        return Ok(None);
    };
    let path = svc
        .agent_registry
        .with_provider(provider_id, |provider| {
            provider.session_file_path_checked(cwd, session_id)
        })
        .transpose()
        .map_err(|error| error.to_string())?
        .flatten()
        .ok_or("Session transcript is unavailable")?;
    if !resume::boundary(&path, *record_start)? {
        return Err("Session transcript record offset is not a record boundary".into());
    }
    let chunk = codeterm_plugin::jsonl_window::read_records_from(&path, *record_start, 1)
        .map_err(|error| error.to_string())?;
    if chunk.new_offset <= *record_start {
        return Err("Session transcript record is unavailable".into());
    }
    Ok(Some(format!("{:x}", Sha256::digest(&chunk.bytes))))
}

fn apply_capabilities(
    rich: &RichMessage,
    mut messages: Vec<ChatMsg>,
    fallback_base: &str,
) -> Vec<ChatMsg> {
    let base = rich
        .uuid
        .clone()
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| fallback_base.to_string());
    // History gaps are host-authored paging markers; a provider record never carries one.
    let marker = rich
        .timeline_marker
        .clone()
        .filter(|marker| !matches!(marker, ChatTimelineMarker::HistoryGap { .. }));
    if messages.is_empty() && (marker.is_some() || rich.session_intent.is_some()) {
        let (kind, content) = match marker.as_ref() {
            Some(ChatTimelineMarker::ExternalEdit { path }) => {
                ("system", format!("changed outside: {path}"))
            }
            Some(ChatTimelineMarker::ContextCompaction) => {
                ("system", "context compacted".to_string())
            }
            Some(ChatTimelineMarker::Queued | ChatTimelineMarker::HistoryGap { .. }) | None => {
                ("custom", String::new())
            }
        };
        messages.push(ChatMsg {
            id: format!("{base}-0"),
            kind: kind.into(),
            content,
            timestamp: timestamp::rich_message_timestamp(rich),
            ..Default::default()
        });
    }
    for message in &mut messages {
        message.timeline_marker = marker.clone();
        message.session_intent = rich.session_intent.clone();
        match marker.as_ref() {
            Some(ChatTimelineMarker::ExternalEdit { path }) => {
                message.kind = "system".into();
                message.content = format!("changed outside: {path}");
            }
            Some(ChatTimelineMarker::ContextCompaction) => {
                message.kind = "system".into();
                message.content = "context compacted".into();
            }
            Some(ChatTimelineMarker::Queued | ChatTimelineMarker::HistoryGap { .. }) | None => {}
        }
    }
    messages
}

fn rich_to_chat_msgs_blocks(rich: &RichMessage, fallback_base: &str) -> Vec<ChatMsg> {
    let mut out = Vec::new();
    let role = rich.role.as_str();
    let base = rich
        .uuid
        .clone()
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| fallback_base.to_string());
    let id_at = |i: usize| format!("{base}-{i}");
    let ts = timestamp::rich_message_timestamp(rich);
    let source_subtype = rich.source_subtype.as_deref();

    if rich.is_compact_summary == Some(true) {
        let content = rich
            .blocks
            .iter()
            .filter(|b| b.kind == "text")
            .filter_map(|b| b.data.get("text").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if !content.is_empty() {
            out.push(ChatMsg {
                id: id_at(0),
                kind: "system".into(),
                content,
                system_subtype: Some("compact_summary".into()),
                collapsed: true,
                timestamp: ts,
                ..Default::default()
            });
        }
        return out;
    }

    if role == "system" {
        let content = rich
            .blocks
            .first()
            .and_then(|b| b.data.get("text"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let subtype = rich
            .blocks
            .first()
            .and_then(|b| b.data.get("subtype"))
            .and_then(|v| v.as_str())
            .or(source_subtype)
            .map(String::from);
        if matches!(
            subtype.as_deref(),
            Some("turn_duration" | "stop_hook_summary" | "model_switch_command")
        ) {
            return out;
        }
        if subtype.as_deref() == Some("compact_boundary") {
            out.push(ChatMsg {
                id: id_at(0),
                kind: "status".into(),
                content: "Context compacted".into(),
                system_subtype: subtype,
                timestamp: ts,
                ..Default::default()
            });
            return out;
        }
        if subtype.as_deref() == Some("turn_interrupted") {
            let reason = rich
                .blocks
                .first()
                .and_then(|b| b.data.get("reason"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            out.push(ChatMsg {
                id: id_at(0),
                kind: "system".into(),
                content: content.trim().to_string(),
                system_subtype: subtype,
                tool_input: reason.map(|r| serde_json::json!({ "reason": r })),
                timestamp: ts,
                ..Default::default()
            });
            return out;
        }
        if subtype.as_deref() == Some("model_switch") {
            let block = rich.blocks.first();
            let mut meta = serde_json::Map::new();
            for key in ["action", "model"] {
                if let Some(value) = block
                    .and_then(|b| b.data.get(key))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    meta.insert(key.into(), serde_json::Value::String(value.to_owned()));
                }
            }
            out.push(ChatMsg {
                id: id_at(0),
                kind: "system".into(),
                content: content.trim().to_string(),
                system_subtype: subtype,
                tool_input: (!meta.is_empty()).then_some(serde_json::Value::Object(meta)),
                timestamp: ts,
                ..Default::default()
            });
            return out;
        }
        if let Some((tag, body)) = extract_local_command(&content) {
            let kind = if tag == "local-command-caveat" {
                "system"
            } else {
                "local_command"
            };
            out.push(ChatMsg {
                id: id_at(0),
                kind: kind.into(),
                content: strip_ansi(&body).trim().to_string(),
                tag_name: Some(tag),
                system_subtype: subtype,
                timestamp: ts,
                ..Default::default()
            });
        } else if !content.trim().is_empty() {
            out.push(ChatMsg {
                id: id_at(0),
                kind: "system".into(),
                content: content.trim().to_string(),
                system_subtype: subtype,
                timestamp: ts,
                ..Default::default()
            });
        }
        return out;
    }

    if role == "user" {
        let mut text_parts: Vec<String> = Vec::new();
        let mut attachments: Vec<ChatAttachment> = Vec::new();
        let mut emitted_tool_result = false;
        for b in rich.blocks.iter() {
            match b.kind.as_str() {
                "text" => {
                    let t = b.data.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    if !t.trim().is_empty() {
                        text_parts.push(t.trim().to_string());
                    }
                }
                "image" => {
                    let aid = format!("{base}-img-{}", attachments.len());
                    attachments.push(attachment_from_image(&b.data, aid));
                }
                "tool_result" => {
                    // tool_result block in the user turn after the tool_use.
                    emitted_tool_result = true;
                    let is_error = b.data.get("is_error").and_then(|v| v.as_bool());
                    out.push(ChatMsg {
                        id: format!(
                            "result-{}",
                            b.data
                                .get("tool_use_id")
                                .and_then(|v| v.as_str())
                                .unwrap_or(&base)
                        ),
                        kind: "tool_result".into(),
                        tool_id: b
                            .data
                            .get("tool_use_id")
                            .and_then(|v| v.as_str())
                            .map(String::from),
                        tool_result: Some(extract_tool_result_text(b.data.get("content"))),
                        tool_error: is_error,
                        tool_call_source_id: get_optional_string(&b.data, "tool_call_source_id"),
                        tool_pairing: get_optional_string(&b.data, "tool_pairing"),
                        tool_exit_code: b.data.get("tool_exit_code").and_then(|v| v.as_i64()),
                        tool_duration_ms: b.data.get("tool_duration_ms").and_then(|v| v.as_u64()),
                        tool_interrupted: b.data.get("tool_interrupted").and_then(|v| v.as_bool()),
                        tool_background_task_id: get_optional_string(
                            &b.data,
                            "tool_background_task_id",
                        ),
                        file_diffs: b.data.get("file_diffs").cloned(),
                        collapsed: true,
                        timestamp: ts.clone(),
                        ..Default::default()
                    });
                }
                _ => {}
            }
        }
        let content = text_parts.join("\n");
        // row — mirror the desktop's string-content handling.
        if attachments.is_empty() && !emitted_tool_result && !content.is_empty() {
            if rich.is_visible_in_transcript_only == Some(true) {
                out.push(ChatMsg {
                    id: id_at(0),
                    kind: "system".into(),
                    content: content.clone(),
                    system_subtype: Some("compact_summary".into()),
                    collapsed: true,
                    timestamp: ts,
                    ..Default::default()
                });
                return out;
            }
            if let Some((tag, body)) = extract_local_command(&content) {
                let kind = if tag == "local-command-caveat" {
                    "system"
                } else {
                    "local_command"
                };
                out.push(ChatMsg {
                    id: id_at(0),
                    kind: kind.into(),
                    content: strip_ansi(&body).trim().to_string(),
                    tag_name: Some(tag),
                    timestamp: ts,
                    ..Default::default()
                });
                return out;
            }
            if rich.is_meta == Some(true) {
                out.push(ChatMsg {
                    id: id_at(0),
                    kind: "system".into(),
                    content: content.clone(),
                    system_subtype: Some(meta_subtype(&content)),
                    timestamp: ts,
                    ..Default::default()
                });
                return out;
            }
        }
        if !content.is_empty() || !attachments.is_empty() {
            let n = attachments.len();
            out.push(ChatMsg {
                id: id_at(0),
                kind: "user".into(),
                content: if !content.is_empty() {
                    content
                } else {
                    format!("[{} image{}]", n, if n > 1 { "s" } else { "" })
                },
                attachments: if attachments.is_empty() {
                    None
                } else {
                    Some(attachments)
                },
                timestamp: ts,
                ..Default::default()
            });
        }
        return out;
    }

    for (i, b) in rich.blocks.iter().enumerate() {
        let id = id_at(i);
        let get = |k: &str| {
            b.data
                .get(k)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        let mut msg = match b.kind.as_str() {
            "text" => {
                let t = get("text");
                if t.trim().is_empty() {
                    continue;
                }
                ChatMsg {
                    id,
                    kind: role.to_string(),
                    content: t.trim().to_string(),
                    system_subtype: b
                        .data
                        .get("subtype")
                        .and_then(|v| v.as_str())
                        .or(source_subtype)
                        .map(String::from),
                    ..Default::default()
                }
            }
            "thinking" => {
                // Real claude thinking blocks carry `thinking`; some carry `text`.
                let raw = b
                    .data
                    .get("thinking")
                    .or_else(|| b.data.get("text"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if raw.trim().is_empty() {
                    continue;
                }
                ChatMsg {
                    id,
                    kind: "thinking".into(),
                    content: raw.to_string(),
                    collapsed: true,
                    ..Default::default()
                }
            }
            "tool_use" => {
                let name = get("name");
                let tool_kind = get_optional_string(&b.data, "tool_kind");
                let tool_summary = get_optional_string(&b.data, "tool_summary");
                let tool_detail = get_optional_string(&b.data, "tool_detail");
                let tool_edits = b.data.get("tool_edits").cloned();
                let tool_description = get_optional_string(&b.data, "tool_description");
                let tool_title = get_optional_string(&b.data, "tool_title");
                let tool_flow_id = get_optional_string(&b.data, "tool_flow_id");
                let tool_echo = b.data.get("tool_echo").and_then(|v| v.as_bool());
                let tool_call_source_id = get_optional_string(&b.data, "tool_call_source_id");
                let tool_pairing = get_optional_string(&b.data, "tool_pairing");
                let tool_exit_code = b.data.get("tool_exit_code").and_then(|v| v.as_i64());
                let tool_duration_ms = b.data.get("tool_duration_ms").and_then(|v| v.as_u64());
                let tool_interrupted = b.data.get("tool_interrupted").and_then(|v| v.as_bool());
                let tool_background_task_id =
                    get_optional_string(&b.data, "tool_background_task_id");
                let file_diffs = b.data.get("file_diffs").cloned();
                let tool_rich_result = b
                    .data
                    .get("tool_rich_result")
                    .filter(|v| v.is_object())
                    .cloned();
                let (tool_status, tool_error) =
                    codeterm_plugin::rich_to_chat::tool_use_lifecycle(&b.data);
                let tool_id = b.data.get("id").and_then(|v| v.as_str());
                let interactive = rich
                    .interactive
                    .iter()
                    .filter(|e| {
                        matches!(e, InteractiveElement::Question(q)
                            if Some(q.tool_use_id.as_str()) == tool_id)
                    })
                    .cloned()
                    .collect();
                ChatMsg {
                    id,
                    kind: "tool_call".into(),
                    content: tool_summary.clone().unwrap_or_default(),
                    tool_kind,
                    tool_summary,
                    tool_detail: tool_detail.clone(),
                    tool_edits,
                    tool_description,
                    tool_title,
                    tool_flow_id,
                    tool_echo,
                    tool_call_source_id,
                    tool_pairing,
                    tool_exit_code,
                    tool_duration_ms,
                    tool_interrupted,
                    tool_background_task_id,
                    file_diffs,
                    tool_rich_result,
                    tool_name: Some(name),
                    tool_args: tool_detail,
                    tool_input: b.data.get("input").cloned(),
                    tool_id: tool_id.map(String::from),
                    tool_status,
                    tool_error,
                    collapsed: true,
                    interactive,
                    ..Default::default()
                }
            }
            "tool_result" => {
                let is_error = b.data.get("is_error").and_then(|v| v.as_bool());
                ChatMsg {
                    id,
                    kind: "tool_result".into(),
                    tool_id: b
                        .data
                        .get("tool_use_id")
                        .and_then(|v| v.as_str())
                        .map(String::from),
                    tool_result: Some(extract_tool_result_text(b.data.get("content"))),
                    tool_error: is_error,
                    tool_call_source_id: get_optional_string(&b.data, "tool_call_source_id"),
                    tool_pairing: get_optional_string(&b.data, "tool_pairing"),
                    tool_exit_code: b.data.get("tool_exit_code").and_then(|v| v.as_i64()),
                    tool_duration_ms: b.data.get("tool_duration_ms").and_then(|v| v.as_u64()),
                    tool_interrupted: b.data.get("tool_interrupted").and_then(|v| v.as_bool()),
                    tool_background_task_id: get_optional_string(
                        &b.data,
                        "tool_background_task_id",
                    ),
                    file_diffs: b.data.get("file_diffs").cloned(),
                    collapsed: true,
                    ..Default::default()
                }
            }
            "tool_flow" => {
                let state = get("state");
                if state != "start" && state != "end" {
                    continue;
                }
                ChatMsg {
                    id,
                    kind: "tool_flow".into(),
                    content: state,
                    tool_flow_id: get_optional_string(&b.data, "flow_id"),
                    ..Default::default()
                }
            }
            "image" => {
                let source = b.data.get("source");
                ChatMsg {
                    id,
                    kind: "image".into(),
                    image_data: source
                        .and_then(|s| s.get("data"))
                        .and_then(|v| v.as_str())
                        .map(String::from),
                    image_mime_type: Some(
                        source
                            .and_then(|s| s.get("media_type"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("image/png")
                            .to_string(),
                    ),
                    ..Default::default()
                }
            }
            _ => continue,
        };
        msg.timestamp = ts.clone();
        out.push(msg);
    }
    out
}

/// Stateless normalized-chat read for a tab: parse the whole session
/// (JSONL or sqlite) into a flat ChatMsg list, return messages[since..].
/// No tailer spawned. Returns (messages, total_count).
pub fn tab_chat_snapshot(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    match tab_chat_snapshot_once(svc, tab_id, since) {
        Err(error)
            if error.contains("Transcript binding changed during stored read")
                || error.starts_with("provider_switch_superseded:") =>
        {
            tab_chat_snapshot_once(svc, tab_id, since)
        }
        other => other,
    }
}

fn tab_chat_snapshot_once(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    let (current_messages, _) = tab_current_transcript_snapshot(svc, tab_id, 0)?;
    let (mut archives, current) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        let current = match &tab.backing {
            crate::multiplexer::types::TabBacking::Pty => tab
                .agent_type
                .as_ref()
                .zip(tab.agent_session_id.as_ref())
                .map(|(provider, session)| {
                    (
                        provider.clone(),
                        tab.cwd.clone().unwrap_or_default(),
                        session.clone(),
                        crate::multiplexer::types::ContextEpochTransport::AgentProvider,
                    )
                }),
            crate::multiplexer::types::TabBacking::ChatBackend {
                plugin_id,
                session_id,
            } => Some((
                plugin_id.clone(),
                tab.cwd.clone().unwrap_or_default(),
                if session_id.is_empty() {
                    tab.agent_session_id.clone().unwrap_or_default()
                } else {
                    session_id.clone()
                },
                crate::multiplexer::types::ContextEpochTransport::ChatBackend,
            )),
            crate::multiplexer::types::TabBacking::Surface(_) => None,
        };
        (tab.context_epoch_archives.clone(), current)
    };
    let current_tab = { svc.mux.read().get_tab(tab_id).cloned() };
    let current_messages = if let Some(tab) = current_tab {
        let effective = snapshot_source::effective_tab_provider_session(&tab);
        if let Some((provider, session)) = effective.as_ref() {
            if archives.iter().any(|archive| {
                archive.visit.is_some()
                    && archive.session_id == *session
                    && archive.provider == *provider
            }) {
                session_segments::current_visit_messages(svc, &archives, &tab, current_messages)?
            } else {
                current_messages
            }
        } else {
            current_messages
        }
    } else {
        return Err("Tab not found".into());
    };
    if let Some((provider, cwd, session_id, transport)) = current.as_ref() {
        archives.retain(|archive| {
            archive.visit.is_some()
                || archive.provider.as_str() != provider.as_str()
                || (*transport == crate::multiplexer::types::ContextEpochTransport::AgentProvider
                    && archive.cwd.as_str() != cwd.as_str())
                || archive.session_id.as_str() != session_id.as_str()
                || archive.transport != *transport
        });
    }
    let current_session_id = current
        .as_ref()
        .map(|(_, _, session_id, _)| session_id.as_str())
        .unwrap_or_default();
    let mut messages = session_segments::project_with_archived_provider_sessions(
        svc,
        tab_id,
        &archives,
        current_session_id,
        current_messages,
    );
    if !archives.iter().any(|archive| {
        archive.boundary == crate::multiplexer::types::ContextEpochBoundary::ProviderHandoff
    }) {
        if let Some(notice) = svc.lifecycle_port().provider_switch_notice(tab_id) {
            messages.insert(0, notice);
        }
    }
    Ok(restore_notice::snapshot(
        &svc.lifecycle_journal,
        tab_id,
        messages,
        since,
    ))
}

pub fn tab_current_transcript_snapshot(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    if let Some(messages) = runtime_snapshot::for_tab(svc, tab_id)? {
        let total = messages.len();
        return Ok((messages.into_iter().skip(since).collect(), total));
    }
    match snapshot_source::for_tab(svc, tab_id)? {
        snapshot_source::SnapshotSource::Stored => {
            return stored_snapshot::read(svc, tab_id, since);
        }
        snapshot_source::SnapshotSource::Waking => return Ok((Vec::new(), 0)),
        snapshot_source::SnapshotSource::Live => {}
    }
    if crate::service::agent_runtime::requested_for_tab(svc, tab_id) {
        let (_, messages) = crate::service::agent_runtime::transport::snapshot(svc, tab_id)?;
        let total = messages.len();
        return Ok((messages.into_iter().skip(since).collect(), total));
    }
    if crate::service::structured_endpoint::sse(tab_id).is_some() {
        let messages = crate::service::structured_prompt::snapshot::read(svc, tab_id)?;
        let total = messages.len();
        return Ok((messages.into_iter().skip(since).collect(), total));
    }
    let backing = {
        let m = svc.mux.read();
        m.get_tab(tab_id).ok_or("Tab not found")?.backing.clone()
    };
    match backing {
        crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } => {
            if let Some(provider) = svc.chatbackend_registry.get(&plugin_id) {
                let path = chatbackend_history::session_path(provider.id(), &session_id);
                let mut rows = chatbackend_rows(provider.as_ref(), &session_id, &path)?;
                history_gap::continue_in_backend_log(
                    svc.chatbackend_pages_history(tab_id, &session_id),
                    &session_id,
                    &mut rows,
                );
                Ok(snapshot_slice(rows, since))
            } else if svc.agent_registry.provider_arc(&plugin_id).is_some() {
                stored_snapshot::read(svc, tab_id, since)
            } else {
                Err(super::tab_transport_chat::removed_chatbackend_error(
                    &plugin_id,
                ))
            }
        }
        crate::multiplexer::types::TabBacking::Surface(_) => Ok((Vec::new(), 0)),
        crate::multiplexer::types::TabBacking::Pty => {
            let (provider_id, cwd, session_id) = {
                let m = svc.mux.read();
                let tab = m.get_tab(tab_id).ok_or("Tab not found")?;
                let provider = tab.agent_type.clone().ok_or("Tab has no agent_type")?;
                let cwd = tab.cwd.clone().unwrap_or_default();
                let sid = tab
                    .agent_session_id
                    .clone()
                    .ok_or("Tab has no session_id yet")?;
                (provider, cwd, sid)
            };
            let result =
                fork_history::messages(svc, tab_id, &provider_id, &cwd, &session_id, since)?;
            if result.0.iter().any(|message| {
                message.kind == "user" && message.inherited_from_session_id.is_none()
            }) {
                svc.note_session_conversation(tab_id, &session_id);
            }
            Ok(result)
        }
    }
}

/// Snapshot a chatBackend tab's transcript. The host-side JSONL is the DURABLE
/// truth: a chatBackend shell has no provider-side store, so the live plugin Map
/// is wiped on refresh / VM reload / daemon restart. We read the persisted JSONL
/// first ([`chatbackend_history`]) and only fall back to a live `poll` when no
/// JSONL exists yet (a brand-new session before the first delta was persisted).
/// Returns (messages[since..], total_count).
pub(crate) fn chatbackend_transcript_snapshot(
    provider: &dyn crate::chatbackend::ChatBackendProvider,
    session_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    let path = chatbackend_history::session_path(provider.id(), session_id);
    chatbackend_snapshot_from(provider, session_id, since, &path)
}

/// Path-injectable core of [`chatbackend_transcript_snapshot`] (hermetic tests).
fn chatbackend_snapshot_from(
    provider: &dyn crate::chatbackend::ChatBackendProvider,
    session_id: &str,
    since: usize,
    history_path: &std::path::Path,
) -> Result<(Vec<ChatMsg>, usize), String> {
    chatbackend_rows(provider, session_id, history_path).map(|rows| snapshot_slice(rows, since))
}

fn chatbackend_rows(
    provider: &dyn crate::chatbackend::ChatBackendProvider,
    session_id: &str,
    history_path: &std::path::Path,
) -> Result<Vec<ChatMsg>, String> {
    let from_disk = match chatbackend_history::read_tail(history_path) {
        Ok(window) => window,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            chatbackend_history::HistoryWindow::default()
        }
        Err(error) => return Err(error.to_string()),
    }
    .keep_last(snapshot_rows::SNAPSHOT_ROW_LIMIT);
    Ok(if from_disk.messages.is_empty() && !from_disk.truncated() {
        provider
            .poll(session_id, None)
            .map_err(|e| e.to_string())?
            .messages
    } else {
        history_gap::bounded(
            crate::agent::chat_types::ChatHistorySource::ChatBackend,
            session_id,
            from_disk.start_offset,
            from_disk.messages,
        )
    })
}

fn snapshot_slice(all: Vec<ChatMsg>, since: usize) -> (Vec<ChatMsg>, usize) {
    let total = all.len();
    let slice = all
        .into_iter()
        .skip(since)
        .map(ChatMsg::with_segments)
        .collect();
    (slice, total)
}

/// Tab-less twin of [`tab_chat_snapshot`]: parse a session's transcript
/// straight from `(provider, cwd, session_id)`. Used by the read-only chat-ui
/// to render closed hidden-worker / cron runs whose tab is already gone.
pub fn session_chat_snapshot(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    let (all, _) = session_chat_window(svc, provider_id, cwd, session_id)?;
    let total = all.len();
    let slice = all
        .into_iter()
        .skip(since)
        .map(ChatMsg::with_segments)
        .collect();
    Ok((slice, total))
}

/// Bounded messages of one session and the source offset they start at; `0`
/// when the whole transcript is present.
pub fn session_chat_window(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
) -> Result<(Vec<ChatMsg>, u64), String> {
    if let Some(snapshot) = runtime_snapshot::for_session(svc, provider_id, cwd, session_id)? {
        return Ok(snapshot);
    }
    let structured = svc
        .agent_registry
        .with_provider(provider_id, |p| p.uses_structured_chat())
        .unwrap_or(false);
    if structured {
        let messages = svc
            .agent_registry
            .with_provider(provider_id, |p| {
                p.read_structured_chat(cwd, session_id, None)
            })
            .map(|sc| sc.messages)
            .unwrap_or_default();
        return Ok((messages, 0));
    }
    let path = svc
        .agent_registry
        .with_provider(provider_id, |p| {
            p.session_file_path_checked(cwd, session_id)
        })
        .transpose()
        .map_err(|error| runtime_stored::StoredHistoryFailure::Unavailable.error(error))?
        .flatten()
        .ok_or("provider has no JSONL and no structured chat")?;
    svc.chat_registry.tail_cache.jsonl_tail(
        &svc.agent_registry,
        provider_id,
        &path,
        &format!("session:{session_id}"),
    )
}

pub fn provider_visit_window(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    before: Option<u64>,
) -> Result<(Vec<ChatMsg>, u64, u64), String> {
    runtime_stored::visit_window(svc, provider_id, cwd, session_id, before)
}

#[cfg(test)]
mod tests;

pub use restore_notice::append_restore_notice;

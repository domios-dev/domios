//! Provider-agnostic visible conversation row counting shared by file-backed
//! and item-backed history tails.
//!
//! Consecutive tool calls (and paired `tool_result` / `tool_flow` / interleaved
//! `thinking` rows) fold into a single grouped row in the chat timeline, so raw
//! `ChatMsg` counts overstate how much of the viewport is actually filled.

use crate::agent::chat_types::ChatMsg;

/// Approximate visible timeline rows a slice of `ChatMsg` projects to after
/// tool-result pairing and consecutive tool/thinking run folding.
pub(crate) fn visible_row_count(messages: &[ChatMsg]) -> usize {
    let mut count = 0usize;
    let mut in_tool_run = false;
    for msg in messages {
        match msg.kind.as_str() {
            "tool_flow" | "tool_result" => {}
            "tool_call" => {
                if !in_tool_run {
                    count += 1;
                    in_tool_run = true;
                }
            }
            "thinking" => {
                if !in_tool_run && !msg.content.trim().is_empty() {
                    count += 1;
                    in_tool_run = true;
                }
            }
            "user" | "assistant" => {
                let has_content = !msg.content.trim().is_empty()
                    || msg
                        .attachments
                        .as_ref()
                        .is_some_and(|files| !files.is_empty());
                if has_content {
                    count += 1;
                    in_tool_run = false;
                }
            }
            "system" => {
                if !msg.content.trim().is_empty() || msg.timeline_marker.is_some() {
                    count += 1;
                    in_tool_run = false;
                }
            }
            _ => {
                count += 1;
                in_tool_run = false;
            }
        }
    }
    count
}

pub(crate) fn has_conversation_message(messages: &[ChatMsg]) -> bool {
    messages.iter().any(|message| {
        matches!(message.kind.as_str(), "user" | "assistant")
            && (!message.content.trim().is_empty()
                || message
                    .attachments
                    .as_ref()
                    .is_some_and(|files| !files.is_empty()))
    })
}

#[cfg(test)]
mod tests;

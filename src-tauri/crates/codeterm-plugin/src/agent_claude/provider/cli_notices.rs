//! Records the CLI writes under the user role itself. Mirrors `cliNotices.mjs`.

use serde_json::Value;

use super::sessions::turn_interruption;

/// A record that names its source says who wrote it; only an unnamed one is judged by its text.
fn names_no_source(record: &Value) -> bool {
    !record["origin"]["kind"].is_string() && !record["promptSource"].is_string()
}

pub(super) fn is_task_notification(record: &Value, content: &str) -> bool {
    if record["origin"]["kind"] == "task-notification" {
        return true;
    }
    let text = content.trim();
    names_no_source(record)
        && text.starts_with("<task-notification>")
        && text.ends_with("</task-notification>")
}

pub(super) fn task_notification_label(content: &str) -> String {
    let status = content
        .split_once("<status>")
        .and_then(|(_, rest)| rest.split_once("</status>"))
        .map(|(status, _)| status.trim())
        .filter(|status| !status.is_empty());
    match status {
        Some(status) => format!("Task {status}"),
        None => "Task notification".into(),
    }
}

pub(super) struct Interruption {
    pub reason: Option<String>,
    /// The block to leave out when the record also carries tool results.
    pub beside_block: Option<usize>,
}

pub(super) fn interruption_in(record: &Value, content: &Value) -> Option<Interruption> {
    if !names_no_source(record) {
        return None;
    }
    let found = |text: &str, beside_block| {
        turn_interruption(text).map(|reason| Interruption {
            reason: reason.map(str::to_owned),
            beside_block,
        })
    };
    if let Some(text) = content.as_str() {
        return found(text, None);
    }
    let blocks = content.as_array()?;
    let mut texts = blocks.iter().enumerate().filter_map(|(index, block)| {
        let text = (block["type"] == "text").then(|| block["text"].as_str())??;
        (!text.trim().is_empty()).then_some((index, text))
    });
    let (index, text) = texts.next()?;
    if texts.next().is_some() {
        return None;
    }
    let others = blocks
        .iter()
        .any(|block| block["type"].is_string() && block["type"] != "text");
    found(text, others.then_some(index))
}

/// The CLI says by field, not text, that a Stop or the end of its process cut a call off.
pub(super) fn is_cut_off(record: &Value, is_error: bool) -> bool {
    is_error
        && (record["toolDenialKind"] == "interrupted"
            || record["toolCallEnded"] == "stopped_during_run")
}

use codeterm_service_core::mesh::types::RelayResponse;
use codeterm_wire::envelope::{parse_envelope, ENVELOPE_GRAMMAR_VERSION};
use serde_json::Value;

pub(crate) fn is_chat_messages_path(path: &str) -> bool {
    let bare = path.split('?').next().unwrap_or(path);
    if bare == "/api/sessions/transcript" {
        return true;
    }
    let Some(rest) = bare.strip_prefix("/api/tabs/") else {
        return false;
    };
    let Some((tab_id, tail)) = rest.split_once('/') else {
        return false;
    };
    !tab_id.is_empty()
        && matches!(
            tail,
            "chat-raw/start"
                | "chat-raw/backfill"
                | "chat-raw/history"
                | "chat-raw/resume"
                | "chat-raw/page"
        )
}

fn needs_hydration(row: &serde_json::Map<String, Value>, content: &str) -> bool {
    let Some(segments) = row.get("segments").and_then(Value::as_array) else {
        return true;
    };
    let version = row
        .get("segmentsVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    if version >= ENVELOPE_GRAMMAR_VERSION || !content.contains("<domios") {
        return false;
    }
    let has_closed_frame = segments
        .iter()
        .any(|segment| segment.get("type").and_then(Value::as_str) == Some("frame"));
    !has_closed_frame
}

pub(crate) fn hydrate_relayed_chat_segments(resp: &mut RelayResponse) {
    if resp.data.as_ref().is_some_and(|data| {
        data.get("transcript").is_some_and(Value::is_object)
            || data.get("transcript_change").is_some_and(Value::is_object)
    }) {
        return;
    }
    let Some(messages) = resp
        .data
        .as_mut()
        .and_then(Value::as_object_mut)
        .and_then(|obj| obj.get_mut("messages"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for entry in messages {
        let Some(row) = entry.as_object_mut() else {
            continue;
        };
        if row.get("type").and_then(Value::as_str) != Some("user") {
            continue;
        }
        if row.get("inboundKind").is_some_and(|v| !v.is_null()) {
            continue;
        }
        let Some(content) = row.get("content").and_then(Value::as_str) else {
            continue;
        };
        if !needs_hydration(row, content) {
            continue;
        }
        let parsed = parse_envelope(content);
        if let Ok(segments_json) = serde_json::to_value(parsed) {
            row.insert("segments".to_string(), segments_json);
            row.insert(
                "segmentsVersion".to_string(),
                Value::from(ENVELOPE_GRAMMAR_VERSION),
            );
        }
    }
}

pub(crate) async fn hydrate_if_needed(path: &str, mut resp: RelayResponse) -> RelayResponse {
    if !resp.ok || !is_chat_messages_path(path) {
        return resp;
    }
    tokio::task::spawn_blocking(move || {
        hydrate_relayed_chat_segments(&mut resp);
        resp
    })
    .await
    .unwrap_or_else(|_| RelayResponse {
        ok: false,
        status: 500,
        data: None,
        error: Some("Failed to hydrate relayed chat segments".into()),
    })
}

#[cfg(test)]
mod tests;

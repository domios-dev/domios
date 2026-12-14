use super::*;
use serde_json::{json, Value};

const SESSION: &str = "sess-parity-4";

fn user(uuid: &str, content: &str) -> Value {
    json!({
        "type": "user", "sessionId": SESSION, "uuid": uuid,
        "message": { "role": "user", "content": content },
    })
}

fn synthetic(uuid: &str, parent: &str, api_error: bool) -> Value {
    json!({
        "type": "assistant", "sessionId": SESSION, "uuid": uuid, "parentUuid": parent,
        "isApiErrorMessage": api_error,
        "message": {
            "id": uuid, "role": "assistant", "model": "<synthetic>",
            "usage": { "input_tokens": 0, "output_tokens": 0 },
            "content": [{ "type": "text", "text": "opaque" }],
        },
    })
}

fn queued(uuid: &str, mode: &str) -> Value {
    json!({
        "type": "attachment", "sessionId": SESSION, "uuid": uuid,
        "attachment": {
            "type": "queued_command", "prompt": "sent during a turn",
            "commandMode": mode, "source_uuid": format!("{uuid}-sent"),
        },
    })
}

#[test]
fn a_result_without_its_call_reads_the_same_natively_and_in_js() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let jsonl = json!({
        "type": "user", "sessionId": SESSION, "uuid": "r-1", "timestamp": "2026-01-01T00:00:00Z",
        "message": { "role": "user", "content": [
            { "type": "tool_result", "tool_use_id": "call-1", "content": "opaque", "is_error": true },
        ]},
    })
    .to_string();
    let rows = native.runtime_stored_history(SESSION, &jsonl).unwrap();
    assert_eq!(
        serde_json::to_value(&rows).unwrap(),
        serde_json::to_value(js.runtime_stored_history(SESSION, &jsonl).unwrap()).unwrap()
    );
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "call-1:result");
    assert_eq!(rows[0].tool_id.as_deref(), Some("call-1"));
    assert_eq!(rows[0].tool_result.as_deref(), Some("opaque"));
}

#[test]
fn unanswered_turns_and_queued_prompts_read_the_same_natively_and_in_js() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let jsonl = [
        user("u-1", "stopped"),
        synthetic("hidden", "u-1", false),
        synthetic("api-error", "u-1", true),
        user("command", "<command-name>/opaque</command-name>"),
        synthetic("command-output", "command", false),
        queued("q-1", "prompt"),
        queued("q-2", "task-notification"),
    ]
    .map(|record| record.to_string())
    .join("\n");
    let native_rows = native.runtime_stored_history(SESSION, &jsonl).unwrap();
    let js_rows = js.runtime_stored_history(SESSION, &jsonl).unwrap();
    assert_eq!(
        serde_json::to_value(&native_rows).unwrap(),
        serde_json::to_value(&js_rows).unwrap()
    );
    let ids: Vec<_> = native_rows.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "u-1",
            "api-error:text:0",
            "command",
            "command-output:text:0",
            "q-1-sent"
        ]
    );
}

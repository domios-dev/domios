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

#[test]
fn notices_the_cli_wrote_read_the_same_natively_and_in_js_and_quotes_stay_messages() {
    if require_plugins().is_none() {
        return;
    }
    const NOTICE: &str = "<task-notification>\n<status>completed</status>\n</task-notification>";
    const STOPPED: &str = "[Request interrupted by user]";
    let named = |uuid: &str, content: &str, field: &str, value: Value| {
        let mut record = user(uuid, content);
        record[field] = value;
        record
    };
    let mut beside = user("beside", "");
    beside["message"]["content"] = json!([
        { "type": "tool_result", "tool_use_id": "t", "content": "denied", "is_error": true },
        { "type": "text", "text": "[Request interrupted by user for tool use]" },
    ]);
    let (native, js) = pair();
    let jsonl = [
        named(
            "notice",
            NOTICE,
            "origin",
            json!({ "kind": "task-notification" }),
        ),
        user("old-notice", NOTICE),
        named("typed-notice", NOTICE, "promptSource", json!("sdk")),
        user("quote", &format!("What is {NOTICE}?")),
        user("stopped", STOPPED),
        named("typed-stop", STOPPED, "origin", json!({ "kind": "human" })),
        beside,
    ]
    .map(|record| record.to_string())
    .join("\n");
    let native_rows = native.runtime_stored_history(SESSION, &jsonl).unwrap();
    let js_rows = js.runtime_stored_history(SESSION, &jsonl).unwrap();
    assert_eq!(
        serde_json::to_value(&native_rows).unwrap(),
        serde_json::to_value(&js_rows).unwrap()
    );
    let kinds: Vec<_> = native_rows
        .iter()
        .map(|row| (row.id.as_str(), row.kind.as_str()))
        .collect();
    assert_eq!(
        kinds,
        [
            ("notice", "status"),
            ("old-notice", "status"),
            ("typed-notice", "user"),
            ("quote", "user"),
            ("stopped", "system"),
            ("typed-stop", "user"),
            ("t:result", "tool_result"),
            ("beside:interrupted", "system"),
        ]
    );
}

#[test]
fn a_call_the_cli_marks_as_cut_off_reads_as_interrupted_natively_and_in_js() {
    if require_plugins().is_none() {
        return;
    }
    let ended = |id: &str, field: &str, value: &str| {
        let mut record = user(&format!("end-{id}"), "");
        record["message"]["content"] = json!([
            { "type": "tool_result", "tool_use_id": id, "content": "opaque", "is_error": true },
        ]);
        record[field] = json!(value);
        record
    };
    let (native, js) = pair();
    let jsonl = [
        ended("lost", "toolDenialKind", "interrupted"),
        ended("stopped", "toolCallEnded", "stopped_during_run"),
        ended("refused", "toolDenialKind", "permission-rule"),
    ]
    .map(|record| record.to_string())
    .join("\n");
    let native_rows = native.runtime_stored_history(SESSION, &jsonl).unwrap();
    let js_rows = js.runtime_stored_history(SESSION, &jsonl).unwrap();
    assert_eq!(
        serde_json::to_value(&native_rows).unwrap(),
        serde_json::to_value(&js_rows).unwrap()
    );
    let statuses: Vec<_> = native_rows
        .iter()
        .map(|row| row.tool_status.as_deref().unwrap())
        .collect();
    assert_eq!(statuses, ["interrupted", "interrupted", "error"]);
}
#[test]
fn stored_positions_match_js_for_whole_files_and_absolute_windows() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    let fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(
            workspace_plugins_root().join("provider-shared/tests/fixtures/stored-positions.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let session = fixture["session"].as_str().unwrap();
    let records = fixture["claude"]["records"].as_array().unwrap();
    let input = records
        .iter()
        .map(|record| format!("{record}\n"))
        .collect::<String>();
    let source = js.record_source("storedHistory").unwrap();
    for base in [0, 137] {
        let whole = crate::jsonl_window::records::parse_records_with_limit(
            input.as_bytes(),
            base,
            source,
            Some(session),
            1024 * 1024,
        );
        for from in 0..whole.records.len() {
            let start = whole.records[from].offset;
            let window = crate::jsonl_window::records::parse_records_with_limit(
                &input.as_bytes()[(start - base) as usize..],
                start,
                source,
                Some(session),
                1024 * 1024,
            );
            let actual = native.runtime_stored_records(session, &window).unwrap();
            let projected = js.runtime_stored_records(session, &window).unwrap();
            assert_eq!(
                serde_json::to_value(&actual).unwrap(),
                serde_json::to_value(projected).unwrap()
            );
            let expected = fixture["claude"]["expected"].as_array().unwrap();
            if from == 0 {
                assert_eq!(
                    actual.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                    expected
                        .iter()
                        .map(|entry| entry[0].as_str().unwrap())
                        .collect::<Vec<_>>()
                );
            }
            let text = records[from..]
                .iter()
                .map(|record| format!("{record}\n"))
                .collect::<String>();
            let mut content = actual.clone();
            for row in &mut content {
                row.source_record = None;
            }
            assert_eq!(
                serde_json::to_value(&content).unwrap(),
                serde_json::to_value(js.runtime_stored_history(session, &text).unwrap()).unwrap()
            );
            assert_eq!(
                serde_json::to_value(content).unwrap(),
                serde_json::to_value(native.runtime_stored_history(session, &text).unwrap())
                    .unwrap()
            );
            for entry in expected
                .iter()
                .filter(|entry| entry[1].as_u64().unwrap() >= from as u64)
            {
                assert!(actual
                    .iter()
                    .any(|row| row.id == entry[0].as_str().unwrap()));
            }
            for row in &actual {
                let Some(entry) = expected
                    .iter()
                    .find(|entry| row.id == entry[0].as_str().unwrap())
                else {
                    assert_eq!(row.kind, "tool_result");
                    assert!(row.source_record.is_none());
                    continue;
                };
                let begin = entry[1].as_u64().unwrap() as usize;
                if begin >= from {
                    assert_eq!(
                        row.source_record,
                        Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                            incarnation: String::new(),
                            record_start: whole.records[begin].offset,
                            record_row: entry[2].as_u64().unwrap() as u32,
                        })
                    );
                } else if let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                    record_start,
                    ..
                }) = &row.source_record
                {
                    assert!(*record_start >= whole.records[begin].offset);
                }
            }
        }
    }
}

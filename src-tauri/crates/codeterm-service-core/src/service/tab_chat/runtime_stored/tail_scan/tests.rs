use super::super::{
    read_stored_delta, read_stored_tail_at_path, read_stored_window_at_path, BACKFILL_WINDOW_BYTES,
    INITIAL_EXPANDED_BYTES, INITIAL_MIN_ROWS, INITIAL_WINDOW_BYTES, WINDOW_BYTES,
};
use super::{ScanPriority, TailScanGate};
use crate::service::tab_chat::{
    jsonl_kernel, rich_rows_to_chat_msgs, visible_rows::visible_row_count,
};

fn stored_item(id: &str, bytes: usize) -> String {
    format!(
        "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"item_completed\",\"thread_id\":\"own\",\"turn_id\":\"turn\",\"completed_at_ms\":123,\"item\":{{\"id\":\"{id}\",\"type\":\"AgentMessage\",\"status\":\"completed\",\"text\":\"{}\"}}}}}}\n",
        "x".repeat(bytes)
    )
}

fn discover_stored_history_provider(
    label: &str,
    predicate: impl Fn(&codeterm_plugin::jsonl_window::records::RecordSource) -> bool,
) -> codeterm_plugin::js_runtime::JsProvider {
    let plugins = crate::test_support::fixture_manifest_dir().join("../../../plugins");
    let mut matches = std::fs::read_dir(plugins).unwrap().filter_map(|entry| {
        let path = entry.ok()?.path().join("plugin.json");
        let manifest = codeterm_plugin::js_runtime::PluginManifest::load(&path).ok()?;
        let source = manifest.capabilities.record_sources.get("storedHistory")?;
        predicate(source).then_some(path)
    });
    let path = matches
        .next()
        .unwrap_or_else(|| panic!("bundled {label} history provider"));
    assert!(matches.next().is_none(), "ambiguous {label} fixture");
    codeterm_plugin::js_runtime::load_one(&path).unwrap()
}

fn event_msg_history_provider() -> codeterm_plugin::js_runtime::JsProvider {
    discover_stored_history_provider("event_msg", |source| {
        source.filter.record_type.as_ref().is_some_and(|filter| {
            filter.path == ["type"] && filter.values.iter().any(|value| value == "event_msg")
        })
    })
}

fn message_block_history_provider() -> codeterm_plugin::js_runtime::JsProvider {
    discover_stored_history_provider("message_block", |source| {
        source.filter.record_type.is_none()
            && source
                .oversized
                .keep
                .iter()
                .any(|path| path.len() == 1 && path[0] == "message")
    })
}

fn stored_item_provider() -> codeterm_plugin::js_runtime::JsProvider {
    event_msg_history_provider()
}

fn synthetic_png_base64(len: usize) -> String {
    let prefix = "iVBORw0KGgoAAAANSUhEUgAABAAAAAIACAYAAAB";
    let tile = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(len);
    out.push_str(prefix);
    while out.len() < len {
        let take = (len - out.len()).min(tile.len());
        out.push_str(&tile[..take]);
    }
    out
}

#[test]
fn picture_heavy_and_folded_command_tail_fills_visible_conversation_and_joins_backfill() {
    use std::io::Write;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    let b64_large = synthetic_png_base64(900 * 1024);
    let b64_medium = synthetic_png_base64(350 * 1024);
    let mut expected_assistant_ids = Vec::new();
    {
        let mut handle = file.reopen().unwrap();
        let meta = serde_json::json!({
            "type": "session_meta",
            "timestamp": "2026-01-01T00:00:00Z",
            "payload": { "id": "own", "cwd": "/work" }
        });
        writeln!(handle, "{meta}").unwrap();
        for turn in 1..=14usize {
            let user = serde_json::json!({
                "type": "event_msg",
                "timestamp": format!("2026-01-01T00:{turn:02}:00Z"),
                "payload": {
                    "type": "user_message",
                    "client_id": format!("u-{turn}"),
                    "message": format!("Review turn {turn}")
                }
            });
            writeln!(handle, "{user}").unwrap();

            // Heavy inline image tool output (up to ~900 KiB each, ~6+ MB across the tail)
            let pic_id = format!("pic-{turn}");
            let pic_call = serde_json::json!({
                "type": "response_item",
                "timestamp": format!("2026-01-01T00:{turn:02}:01Z"),
                "payload": {
                    "type": "function_call",
                    "call_id": pic_id,
                    "name": "exec_command",
                    "arguments": "{\"cmd\":\"capture-frame\"}"
                }
            });
            writeln!(handle, "{pic_call}").unwrap();
            let data_url = format!(
                "data:image/png;base64,{}",
                if turn >= 12 { &b64_large } else { &b64_medium }
            );
            let pic_out = serde_json::json!({
                "type": "response_item",
                "timestamp": format!("2026-01-01T00:{turn:02}:02Z"),
                "payload": {
                    "type": "function_call_output",
                    "call_id": pic_id,
                    "output": [
                        { "type": "input_text", "text": "captured" },
                        { "type": "input_image", "image_url": data_url }
                    ]
                }
            });
            writeln!(handle, "{pic_out}").unwrap();

            // Folded run of 6 commands (12 raw rows that fold into 1 visible command group)
            for cmd in 0..6usize {
                let call_id = format!("cmd-{turn}-{cmd}");
                let call = serde_json::json!({
                    "type": "response_item",
                    "timestamp": format!("2026-01-01T00:{turn:02}:{:02}Z", 10 + cmd),
                    "payload": {
                        "type": "function_call",
                        "call_id": call_id,
                        "name": "exec_command",
                        "arguments": "{\"cmd\":\"git status\"}"
                    }
                });
                let out = serde_json::json!({
                    "type": "response_item",
                    "timestamp": format!("2026-01-01T00:{turn:02}:{:02}Z", 20 + cmd),
                    "payload": {
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": "{\"output\":\"ok\",\"metadata\":{\"exit_code\":0}}"
                    }
                });
                writeln!(handle, "{call}").unwrap();
                writeln!(handle, "{out}").unwrap();
            }

            let asst_id = format!("asst-{turn}");
            expected_assistant_ids.push(asst_id.clone());
            let asst = serde_json::json!({
                "type": "response_item",
                "timestamp": format!("2026-01-01T00:{turn:02}:50Z"),
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "id": asst_id,
                    "content": [{ "type": "text", "text": format!("Summary for turn {turn}") }]
                }
            });
            writeln!(handle, "{asst}").unwrap();
        }
    }

    let tail = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
        None,
        INITIAL_MIN_ROWS,
    )
    .unwrap();
    let visible = visible_row_count(&tail.messages);
    assert!(
        visible >= INITIAL_MIN_ROWS,
        "initial tail must return a full visible screen despite inline pictures and folded commands, got {visible}"
    );
    assert_eq!(tail.messages.last().unwrap().id, "asst-14");

    // Walk remaining history via backfill and confirm every assistant message appears once in order.
    let mut pages = vec![tail.messages];
    let mut cursor = tail.start;
    while cursor > 0 {
        let page = read_stored_tail_at_path(
            &provider,
            file.path(),
            "own",
            &[BACKFILL_WINDOW_BYTES, WINDOW_BYTES],
            Some(cursor),
            1,
        )
        .unwrap();
        assert_eq!(page.end, cursor);
        assert!(page.start < cursor);
        cursor = page.start;
        pages.push(page.messages);
    }
    pages.reverse();
    let seen_assistant_ids: Vec<String> = pages
        .into_iter()
        .flatten()
        .filter(|row| row.kind == "assistant")
        .map(|row| row.id)
        .collect();
    assert_eq!(seen_assistant_ids, expected_assistant_ids);
}

#[test]
fn folded_command_run_alone_does_not_satisfy_initial_min_rows() {
    use std::io::Write;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    {
        let mut handle = file.reopen().unwrap();
        for i in 0..30usize {
            handle
                .write_all(stored_item(&format!("asst-{i}"), 64).as_bytes())
                .unwrap();
        }
        // 20 consecutive commands (~160 KiB) at the tail: > 24 raw ChatMsg rows, but only 2 visible rows!
        for c in 0..20usize {
            let call_id = format!("tail-cmd-{c}");
            let call = serde_json::json!({
                "type": "response_item",
                "timestamp": format!("2026-01-01T01:00:{c:02}Z"),
                "payload": {
                    "type": "function_call",
                    "call_id": call_id,
                    "name": "exec_command",
                    "arguments": "{\"cmd\":\"ls\"}"
                }
            });
            let out = serde_json::json!({
                "type": "response_item",
                "timestamp": format!("2026-01-01T01:01:{c:02}Z"),
                "payload": {
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": format!("{{\"output\":\"{}\",\"metadata\":{{\"exit_code\":0}}}}", "a ".repeat(3500))
                }
            });
            writeln!(handle, "{call}").unwrap();
            writeln!(handle, "{out}").unwrap();
        }
        handle
            .write_all(stored_item("final-asst", 64).as_bytes())
            .unwrap();
    }

    let tail = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
        None,
        INITIAL_MIN_ROWS,
    )
    .unwrap();
    assert!(
        visible_row_count(&tail.messages) >= INITIAL_MIN_ROWS,
        "folded command tail must expand past 128 KiB to gather real visible conversation rows"
    );
    assert!(tail.messages.iter().any(|row| row.id == "asst-29"));
    assert_eq!(tail.messages.last().unwrap().id, "final-asst");
}

#[test]
fn pty_session_transcript_preserves_message_block_user_assistant_and_tool_images_uncompacted() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = message_block_history_provider();
    let b64 = synthetic_png_base64(48 * 1024);
    let user_img = serde_json::json!({
        "type": "user",
        "uuid": "u-img-1",
        "sessionId": "own",
        "message": {
            "role": "user",
            "content": [
                { "type": "text", "text": "Inspect this screenshot" },
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64 } }
            ]
        }
    });
    let asst_img = serde_json::json!({
        "type": "assistant",
        "uuid": "a-img-1",
        "sessionId": "own",
        "message": {
            "id": "msg-img-1",
            "role": "assistant",
            "content": [
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64 } }
            ]
        }
    });
    let tool_img = serde_json::json!({
        "type": "user",
        "uuid": "t-img-1",
        "sessionId": "own",
        "message": {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "call-img-1",
                    "content": [
                        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64 } }
                    ]
                }
            ]
        }
    });
    let file = tempfile::NamedTempFile::new().unwrap();
    let raw = format!("{user_img}\n{asst_img}\n{tool_img}\n");
    std::fs::write(file.path(), &raw).unwrap();

    let delta = jsonl_kernel::try_delta(&provider, file.path(), 0, raw.len() as u64)
        .unwrap()
        .expect("sessionTranscript delta");
    let uncompacted = provider
        .parse_session_delta_bounded(file.path(), 0, raw.len() as u64)
        .expect("uncompacted parse");
    assert_eq!(
        serde_json::to_value(&delta.messages).unwrap(),
        serde_json::to_value(&uncompacted.messages).unwrap()
    );
    let rows = rich_rows_to_chat_msgs(&delta.messages, 0);
    let user_row = rows
        .iter()
        .find(|r| r.kind == "user")
        .expect("user image row");
    assert_eq!(
        user_row
            .attachments
            .as_ref()
            .and_then(|files| files.first())
            .and_then(|file| file.data.as_deref()),
        Some(b64.as_str())
    );
    let asst_img_row = rows
        .iter()
        .find(|r| r.kind == "image")
        .expect("assistant image row");
    assert_eq!(asst_img_row.image_data.as_deref(), Some(b64.as_str()));
    let tool_row = rows
        .iter()
        .find(|r| r.kind == "tool_result")
        .expect("tool_result image row");
    assert!(tool_row
        .tool_result
        .as_deref()
        .is_some_and(|text| text.contains(&b64)));
}

#[test]
fn pty_session_transcript_preserves_event_msg_input_image_uncompacted() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = event_msg_history_provider();
    let b64 = synthetic_png_base64(48 * 1024);
    let data_url = format!("data:image/png;base64,{b64}");
    let record = serde_json::json!({
        "type": "response_item",
        "timestamp": "2026-01-01T00:00:01Z",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [
                { "type": "input_text", "text": "Here is the screenshot" },
                { "type": "input_image", "image_url": data_url }
            ]
        }
    });
    let file = tempfile::NamedTempFile::new().unwrap();
    let raw = format!("{record}\n");
    std::fs::write(file.path(), &raw).unwrap();

    let delta = jsonl_kernel::try_delta(&provider, file.path(), 0, raw.len() as u64)
        .unwrap()
        .expect("event_msg sessionTranscript delta");
    let uncompacted = provider
        .parse_session_delta_bounded(file.path(), 0, raw.len() as u64)
        .expect("uncompacted parse");
    assert_eq!(
        serde_json::to_value(&delta.messages).unwrap(),
        serde_json::to_value(&uncompacted.messages).unwrap()
    );
    let rows = rich_rows_to_chat_msgs(&delta.messages, 0);
    let user_row = rows
        .iter()
        .find(|r| r.kind == "user")
        .expect("event_msg user row");
    assert_eq!(
        user_row
            .attachments
            .as_ref()
            .and_then(|files| files.first())
            .and_then(|file| file.data.as_deref()),
        Some(b64.as_str())
    );
}

#[test]
fn stored_history_preserves_4_to_32kb_tool_output_picture_equal_to_uncompacted() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = message_block_history_provider();
    let b64_16k = synthetic_png_base64(16 * 1024);
    let data_uri_16k = format!("data:image/png;base64,{b64_16k}");
    let call_rec = serde_json::json!({
        "type": "assistant",
        "uuid": "11111111-1111-4111-8111-111111111111",
        "sessionId": "own",
        "timestamp": "2026-01-01T00:00:01Z",
        "message": {
            "id": "msg-1",
            "role": "assistant",
            "content": [
                { "type": "tool_use", "id": "tool-pic-1", "name": "capture", "input": {} }
            ]
        }
    });
    let result_rec = serde_json::json!({
        "type": "user",
        "uuid": "22222222-2222-4222-8222-222222222222",
        "sessionId": "own",
        "timestamp": "2026-01-01T00:00:02Z",
        "message": {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "tool-pic-1",
                    "content": [
                        { "type": "image_url", "image_url": { "url": data_uri_16k } }
                    ]
                }
            ]
        }
    });
    let file = tempfile::NamedTempFile::new().unwrap();
    let raw = format!("{call_rec}\n{result_rec}\n");
    std::fs::write(file.path(), &raw).unwrap();

    let tail = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
        None,
        1,
    )
    .unwrap();
    let uncompacted = provider.runtime_stored_history("own", &raw).unwrap();
    let tool_row = tail
        .messages
        .iter()
        .find(|row| row.tool_id.as_deref() == Some("tool-pic-1"))
        .expect("stored tool row");
    let expected_row = uncompacted
        .iter()
        .find(|row| row.tool_id.as_deref() == Some("tool-pic-1"))
        .expect("uncompacted tool row");
    assert_eq!(tool_row.tool_result, expected_row.tool_result);
    assert!(tool_row
        .tool_result
        .as_deref()
        .is_some_and(|text| text.contains(&data_uri_16k)));
}

#[test]
fn cold_tail_scan_gate_bounds_concurrency_and_lets_active_tab_bypass_background_queue() {
    use std::sync::{mpsc, Arc};

    let gate = Arc::new(TailScanGate::new(4, 3));
    let p1 = gate.acquire(ScanPriority::Background);
    let p2 = gate.acquire(ScanPriority::Background);
    let p3 = gate.acquire(ScanPriority::Background);
    assert_eq!(gate.in_flight(), 3);

    // A 4th background restore cannot enter while 3 background scans hold the background cap.
    assert!(gate.try_acquire(ScanPriority::Background).is_none());
    let (bg_started_tx, bg_started_rx) = mpsc::channel();
    let (bg_release_tx, bg_release_rx) = mpsc::channel();
    let gate_bg = Arc::clone(&gate);
    let bg_handle = std::thread::spawn(move || {
        let _permit = gate_bg.acquire(ScanPriority::Background);
        let _ = bg_started_tx.send(());
        let _ = bg_release_rx.recv();
    });
    gate.wait_for_background_waiters(1);
    assert!(bg_started_rx.try_recv().is_err());

    // The active tab acquires the reserved 4th slot immediately without waiting on background scans.
    let active_permit = gate.acquire(ScanPriority::Active);
    assert_eq!(gate.in_flight(), 4);
    assert!(gate.try_acquire(ScanPriority::Active).is_none());
    drop(active_permit);
    assert_eq!(gate.in_flight(), 3);

    // Releasing one background slot wakes the waiting background scan.
    drop(p1);
    bg_started_rx
        .recv()
        .expect("queued background scan wakes once a background slot frees");
    let _ = bg_release_tx.send(());
    bg_handle.join().unwrap();
    drop(p2);
    drop(p3);
    assert_eq!(gate.in_flight(), 0);
}

#[test]
fn stored_start_backfill_and_delta_produce_identical_rows_for_over_1mib_picture_record() {
    use std::io::Write;
    let provider = stored_item_provider();
    let b64_over_1mib = synthetic_png_base64(1_080_000);
    let data_url = format!("data:image/png;base64,{b64_over_1mib}");
    let head = stored_item("before-pic", 64);
    let pic_output = serde_json::json!({
        "type": "response_item",
        "timestamp": "2026-01-01T00:05:00Z",
        "payload": {
            "type": "function_call_output",
            "call_id": "pic-over-1mib",
            "output": [
                { "type": "input_text", "text": "Captured oversized screenshot" },
                { "type": "input_image", "image_url": data_url }
            ]
        }
    })
    .to_string()
        + "\n";
    assert!(pic_output.len() as u64 > WINDOW_BYTES);

    let file = tempfile::NamedTempFile::new().unwrap();
    {
        let mut handle = file.reopen().unwrap();
        handle.write_all(head.as_bytes()).unwrap();
        handle.write_all(pic_output.as_bytes()).unwrap();
    }
    let from = head.len() as u64;
    let total = std::fs::metadata(file.path()).unwrap().len();

    let delta = read_stored_delta(&provider, file.path(), "own", from, total).unwrap();
    let window =
        read_stored_window_at_path(&provider, file.path(), "own", Some(total), WINDOW_BYTES)
            .unwrap();
    let tail = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
        None,
        INITIAL_MIN_ROWS,
    )
    .unwrap();

    let delta_row = delta
        .messages
        .iter()
        .find(|row| row.id == "pic-over-1mib:output")
        .expect("delta preserves real row id");
    let window_row = window
        .messages
        .iter()
        .find(|row| row.id == "pic-over-1mib:output")
        .expect("window preserves real row id");
    let tail_row = tail
        .messages
        .iter()
        .find(|row| row.id == "pic-over-1mib:output")
        .expect("tail preserves real row id");

    assert_eq!(delta_row.kind, "tool_result");
    assert!(delta_row
        .tool_result
        .as_deref()
        .is_some_and(|text| text.contains("[image omitted:")));
    assert_eq!(
        (
            delta_row.id.as_str(),
            delta_row.kind.as_str(),
            delta_row.tool_result.as_deref()
        ),
        (
            window_row.id.as_str(),
            window_row.kind.as_str(),
            window_row.tool_result.as_deref()
        )
    );
    assert_eq!(
        (
            delta_row.id.as_str(),
            delta_row.kind.as_str(),
            delta_row.tool_result.as_deref()
        ),
        (
            tail_row.id.as_str(),
            tail_row.kind.as_str(),
            tail_row.tool_result.as_deref()
        )
    );
}

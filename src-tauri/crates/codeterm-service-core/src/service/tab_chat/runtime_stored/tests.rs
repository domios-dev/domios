use super::*;

fn stored_item(id: &str, bytes: usize) -> String {
    format!(
        "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"item_completed\",\"thread_id\":\"own\",\"turn_id\":\"turn\",\"completed_at_ms\":123,\"item\":{{\"id\":\"{id}\",\"type\":\"AgentMessage\",\"status\":\"completed\",\"text\":\"{}\"}}}}}}\n",
        "x".repeat(bytes)
    )
}

#[test]
fn oversized_last_record_is_returned_alone_and_moves_strictly_earlier() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let first = stored_item("first", 1);
    std::fs::write(
        &path,
        format!("{first}{}", stored_item("huge", 2 * 1024 * 1024)),
    )
    .unwrap();
    let total = std::fs::metadata(&path).unwrap().len();
    let (records, start, end) = read_window(&path, Some(total)).unwrap();
    assert_eq!(start, first.len() as u64);
    assert!(start < total);
    assert_eq!(end, total);
    assert_eq!(records.lines().count(), 1);
    let record: serde_json::Value = serde_json::from_str(&records).unwrap();
    assert_eq!(record["payload"]["item"]["id"], "huge");
    assert_eq!(record["payload"]["item"]["historyTruncated"], true);
    assert_eq!(read_window(&path, Some(start)).unwrap(), (first, 0, start));
}

#[test]
fn twenty_mb_record_is_projected_before_the_runtime_hook() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    std::fs::write(&path, stored_item("huge", 20 * 1024 * 1024)).unwrap();
    let (records, start, end) = read_window(&path, None).unwrap();
    assert_eq!(start, 0);
    assert_eq!(end, std::fs::metadata(&path).unwrap().len());
    assert!(records.len() < 1024);
    let record: serde_json::Value = serde_json::from_str(&records).unwrap();
    assert_eq!(
        record["payload"]["item"],
        serde_json::json!({
            "id":"huge", "type":"AgentMessage", "status":"completed", "historyTruncated":true
        })
    );
    assert_eq!(record["payload"]["thread_id"], "own");
    assert_eq!(record["payload"]["turn_id"], "turn");
    assert_eq!(record["payload"]["completed_at_ms"], 123);
}

#[test]
fn stored_walk_with_several_oversized_records_has_no_gaps_or_duplicates() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    use std::io::Write;
    let mut file = std::fs::File::create(&path).unwrap();
    for (index, bytes) in [1, 2 * 1024 * 1024, 3, 3 * 1024 * 1024, 4, 2 * 1024 * 1024]
        .into_iter()
        .enumerate()
    {
        file.write_all(stored_item(&index.to_string(), bytes).as_bytes())
            .unwrap();
    }
    file.write_all(b"{\"partial\":").unwrap();
    drop(file);
    let mut cursor = std::fs::metadata(&path).unwrap().len() - 11;
    let mut ids = Vec::new();
    while cursor > 0 {
        let (records, start, end) = read_window(&path, Some(cursor)).unwrap();
        assert_eq!(end, cursor);
        assert!(start < cursor);
        assert!(records.len() as u64 <= WINDOW_BYTES);
        let page: Vec<_> = records
            .lines()
            .map(|line| {
                let value: serde_json::Value = serde_json::from_str(line).unwrap();
                value["payload"]["item"]["id"].as_str().unwrap().to_owned()
            })
            .collect();
        ids.extend(page.into_iter().rev());
        cursor = start;
    }
    assert_eq!(ids, ["5", "4", "3", "2", "1", "0"]);
}

#[test]
fn oversized_record_with_unprojectable_metadata_fails_without_skipping() {
    let record = format!(
        "{{\"payload\":{{\"item\":{{\"id\":\"id\"}},\"opaque\":\"{}\"}}}}",
        "x".repeat(2048)
    );
    assert!(projection::oversized_record(&record, 1024).is_err());
}

#[test]
fn stored_window_holds_a_partial_tail_and_reads_only_complete_records() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    std::fs::write(&path, b"{\"id\":1}\n{\"id\":2}\n{\"id\":").unwrap();
    let (records, start, end) = read_window(&path, None).unwrap();
    assert_eq!(start, 0);
    assert_eq!(end, 18);
    assert_eq!(records, "{\"id\":1}\n{\"id\":2}\n");
    assert_eq!(
        read_window(&path, Some(9)).unwrap(),
        ("{\"id\":1}\n".into(), 0, 9)
    );
}

#[test]
fn stored_window_is_bounded_and_keeps_an_exact_backfill_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let record = format!("{{\"opaque\":\"{}\"}}\n", "x".repeat(1024));
    let mut file = std::fs::File::create(&path).unwrap();
    use std::io::Write;
    for _ in 0..6000 {
        file.write_all(record.as_bytes()).unwrap();
    }
    drop(file);
    let (records, start, end) = read_window(&path, None).unwrap();
    assert!(start > 0);
    assert!(records.len() as u64 <= WINDOW_BYTES);
    assert_eq!(start % record.len() as u64, 0);
    assert_eq!(end, std::fs::metadata(&path).unwrap().len());
    let (_, previous_start, previous_end) = read_window(&path, Some(start)).unwrap();
    assert_eq!(previous_end, start);
    assert!(previous_start < start);
}

#[test]
fn on_demand_stored_windows_reach_first_record_without_gaps() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.jsonl");
    let record = format!("{{\"content\":\"{}\"}}\n", "x".repeat(1024));
    use std::io::Write;
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(b"{\"id\":\"first\"}\n").unwrap();
    for _ in 0..3000 {
        file.write_all(record.as_bytes()).unwrap();
    }
    drop(file);
    let mut cursor = std::fs::metadata(&path).unwrap().len();
    let mut pages = 0;
    while cursor > 0 {
        let (records, start, end) = read_window(&path, Some(cursor)).unwrap();
        assert_eq!(end, cursor);
        assert!(start < cursor);
        assert!(records.len() as u64 <= WINDOW_BYTES);
        if start == 0 {
            assert!(records.starts_with("{\"id\":\"first\"}\n"));
        }
        cursor = start;
        pages += 1;
    }
    assert!(pages > 2);
}

fn stored_item_provider() -> codeterm_plugin::js_runtime::JsProvider {
    let plugins = crate::test_support::fixture_manifest_dir().join("../../../plugins");
    // The fixture uses event_msg records. Other history providers use different wire formats.
    let mut matches = std::fs::read_dir(plugins).unwrap().filter_map(|entry| {
        let path = entry.ok()?.path().join("plugin.json");
        let manifest = codeterm_plugin::js_runtime::PluginManifest::load(&path).ok()?;
        let source = manifest.capabilities.record_sources.get("storedHistory")?;
        let filter = source.filter.record_type.as_ref()?;
        (filter.path == ["type"] && filter.values.iter().any(|v| v == "event_msg")).then_some(path)
    });
    let path = matches.next().expect("bundled event_msg history provider");
    assert!(matches.next().is_none(), "ambiguous event_msg fixture");
    codeterm_plugin::js_runtime::load_one(&path).unwrap()
}

#[test]
fn kernel_stored_page_matches_text_projection_for_445kb_and_oversized_records() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    for size in [445_000, 2 * 1024 * 1024] {
        let first = stored_item("first", 1);
        let last = stored_item("last", size);
        std::fs::write(file.path(), format!("{first}{last}")).unwrap();
        let (text, start, end) = read_window(file.path(), None).unwrap();
        let expected: Vec<ChatMsg> = codeterm_plugin::js_runtime::call_json(
            provider.vm(),
            "runtimeStoredHistory",
            &[serde_json::json!("own"), serde_json::json!(text)],
        )
        .unwrap();
        let parsed = super::super::jsonl_kernel::stored_window(
            &provider,
            "own",
            file.path(),
            None,
            WINDOW_BYTES,
        )
        .unwrap();
        let actual = provider.runtime_stored_records("own", &parsed).unwrap();
        assert_eq!(
            (parsed.meta.from_offset, parsed.meta.new_offset),
            (start, end)
        );
        assert_eq!(
            serde_json::to_value(&actual).unwrap(),
            serde_json::to_value(expected).unwrap()
        );
        assert!(actual.iter().any(|row| row.id == "last"));
        if size > WINDOW_BYTES as usize {
            assert_eq!(actual[0].kind, "system");
            let source = provider.record_source("storedHistory").unwrap();
            let window = codeterm_plugin::jsonl_window::records::parse_records_with_limit(
                last.as_bytes(),
                start,
                source,
                Some("own"),
                WINDOW_BYTES,
            );
            assert!(window.records[0].oversized);
            assert!(window.records[0].value["payload"]["item"]
                .get("text")
                .is_none());
        }
    }
}

#[test]
fn stored_window_populates_runtime_source_item_id_from_row_id_for_record_provider() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = stored_item_provider();
    let item_id = "msg_03bee4c66d0d006c016b15864e9bbc87d28761676fe0948c8c";
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), stored_item(item_id, 12)).unwrap();
    let parsed = super::super::jsonl_kernel::stored_window(
        &provider,
        "own",
        file.path(),
        None,
        WINDOW_BYTES,
    )
    .unwrap();
    let mut rows = provider.runtime_stored_records("own", &parsed).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, item_id);
    assert!(rows[0].source_record.is_none());
    assert!(rows[0].runtime_source_item_id.is_none());

    stamp_stored_item_cursors(&mut rows);
    assert_eq!(rows[0].runtime_source_item_id.as_deref(), Some(item_id));

    let mut explicit = vec![
        ChatMsg {
            id: "row-explicit".into(),
            runtime_source_item_id: Some("explicit-cursor".into()),
            ..Default::default()
        },
        ChatMsg {
            id: String::new(),
            ..Default::default()
        },
    ];
    stamp_stored_item_cursors(&mut explicit);
    assert_eq!(
        explicit[0].runtime_source_item_id.as_deref(),
        Some("explicit-cursor")
    );
    assert!(explicit[1].runtime_source_item_id.is_none());
}

#[test]
fn initial_tail_budget_reads_128kb_and_joins_backfill_without_gaps_or_duplicates() {
    use std::io::Write;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    {
        let mut handle = file.reopen().unwrap();
        for index in 0..400usize {
            handle
                .write_all(stored_item(&index.to_string(), 900).as_bytes())
                .unwrap();
        }
        handle.write_all(b"{\"partial\":").unwrap();
    }
    let total = std::fs::metadata(file.path()).unwrap().len();
    let complete_end = total - 11;

    let tail = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
        None,
        INITIAL_MIN_ROWS,
    )
    .unwrap();
    assert_eq!(tail.end, complete_end);
    assert!(tail.start > 0);
    assert!(tail.end - tail.start <= INITIAL_WINDOW_BYTES);
    assert!(tail.messages.len() >= INITIAL_MIN_ROWS);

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
        assert!(page.end - page.start <= BACKFILL_WINDOW_BYTES);
        cursor = page.start;
        pages.push(page.messages);
    }
    pages.reverse();
    let ids: Vec<String> = pages.into_iter().flatten().map(|row| row.id).collect();
    let expected: Vec<String> = (0..400usize).map(|index| index.to_string()).collect();
    assert_eq!(ids, expected);
}

#[test]
fn marker_only_tail_expands_within_budget_and_preserves_its_backfill_cursor() {
    use std::io::Write;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    let old = stored_item("older", INITIAL_EXPANDED_BYTES as usize);
    {
        let mut handle = file.reopen().unwrap();
        handle.write_all(old.as_bytes()).unwrap();
        handle
            .write_all(stored_item("recent", 16).as_bytes())
            .unwrap();
        for index in 0..40 {
            let record = serde_json::json!({
                "type": "event_msg",
                "payload": {
                    "type": "context_compacted",
                    "id": format!("compact-{index}"),
                    "thread_id": "own",
                    "padding": "x".repeat(4000),
                },
            });
            writeln!(handle, "{record}").unwrap();
        }
    }

    let first =
        read_stored_window_at_path(&provider, file.path(), "own", None, INITIAL_WINDOW_BYTES)
            .unwrap();
    assert!(first.messages.len() >= INITIAL_MIN_ROWS);
    assert!(first.messages.iter().all(|row| row.kind == "system"));

    let tail = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
        None,
        INITIAL_MIN_ROWS,
    )
    .unwrap();
    assert_eq!(tail.start, old.len() as u64);
    assert_eq!(tail.end, first.end);
    assert!(tail.end - tail.start <= INITIAL_EXPANDED_BYTES);
    assert_eq!(tail.messages[0].id, "recent");
    assert_eq!(tail.messages[0].kind, "assistant");
    assert!(tail.messages.iter().any(|row| row.kind == "system"));

    let older = read_stored_tail_at_path(
        &provider,
        file.path(),
        "own",
        &[BACKFILL_WINDOW_BYTES, WINDOW_BYTES],
        Some(tail.start),
        1,
    )
    .unwrap();
    assert_eq!(older.end, tail.start);
    assert_eq!(older.start, 0);
    assert_eq!(older.messages.len(), 1);
    assert_eq!(older.messages[0].id, "older");
}

#[test]
fn stored_delta_reads_only_appended_complete_records_and_holds_partial_tail() {
    use std::io::Write;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    let head = format!("{}{}", stored_item("0", 16), stored_item("1", 16));
    let tail = format!("{}{}", stored_item("2", 16), stored_item("3", 16));
    {
        let mut handle = file.reopen().unwrap();
        handle.write_all(head.as_bytes()).unwrap();
        handle.write_all(tail.as_bytes()).unwrap();
        handle.write_all(b"{\"partial\":").unwrap();
    }
    let first_end = head.len() as u64;
    let complete_end = (head.len() + tail.len()) as u64;
    let total = std::fs::metadata(file.path()).unwrap().len();

    let delta = read_stored_delta(&provider, file.path(), "own", first_end, total).unwrap();
    assert_eq!(delta.start, first_end);
    assert_eq!(delta.end, complete_end);
    let ids: Vec<&str> = delta.messages.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(ids, vec!["2", "3"]);

    let held = read_stored_delta(&provider, file.path(), "own", complete_end, total).unwrap();
    assert_eq!(held.start, complete_end);
    assert_eq!(held.end, complete_end);
    assert!(held.messages.is_empty());
}

#[test]
fn initial_tail_expands_past_128kb_without_truncating_200kb_record() {
    use std::io::Write;
    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    {
        let mut handle = file.reopen().unwrap();
        for index in 0..25usize {
            handle
                .write_all(stored_item(&index.to_string(), 64).as_bytes())
                .unwrap();
        }
        handle
            .write_all(stored_item("25", 200 * 1024).as_bytes())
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
    assert_eq!(tail.start, 0);
    assert_eq!(tail.messages.len(), 26);
    assert_eq!(tail.messages.last().unwrap().id, "25");
    assert_eq!(tail.messages.last().unwrap().kind, "assistant");
}

#[test]
fn stored_attach_kind_rejects_in_place_rewrite_and_boot_salt_mismatch() {
    use std::io::Write;
    let file = tempfile::NamedTempFile::new().unwrap();
    let line0 = stored_item("0", 32);
    let line1 = stored_item("1", 32);
    let line2 = stored_item("2", 32);
    std::fs::write(file.path(), format!("{line0}{line1}{line2}")).unwrap();
    let total = std::fs::metadata(file.path()).unwrap().len();
    let epoch = ChatEpoch {
        source_session_id: "own".into(),
        session_binding_nonce: Some("nonce-1".into()),
    };
    let boot_a = super::super::registry::BootIncarnationId::new_for_test("boot-a-inc");
    let boot_b = super::super::registry::BootIncarnationId::new_for_test("boot-b-inc");
    let stamp = StoredTailStamp::capture(file.path(), &boot_a, total).unwrap();
    let known = KnownChatWindow {
        source_session_id: "own".into(),
        session_binding_nonce: Some("nonce-1".into()),
        end_offset: total,
        file_length: total,
        cursor: encode_stored_cursor(epoch.clone(), &stamp, total).unwrap(),
    };

    // Exact match returns Unchanged.
    assert_eq!(
        stored_attach_kind(&known, &epoch, file.path(), &boot_a, total),
        ChatStartKind::Unchanged
    );

    // Different boot-salted incarnation forces Snapshot (models server restart).
    assert_eq!(
        stored_attach_kind(&known, &epoch, file.path(), &boot_b, total),
        ChatStartKind::Snapshot
    );

    // Same-length in-place rewrite at the tail changes tail_hash -> forces Snapshot.
    let rewritten_tail = stored_item("9", 32);
    assert_eq!(rewritten_tail.len(), line2.len());
    {
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .open(file.path())
            .unwrap();
        handle
            .seek(SeekFrom::Start((line0.len() + line1.len()) as u64))
            .unwrap();
        handle.write_all(rewritten_tail.as_bytes()).unwrap();
        handle.sync_all().unwrap();
    }
    assert_eq!(
        stored_attach_kind(&known, &epoch, file.path(), &boot_a, total),
        ChatStartKind::Snapshot
    );

    // Restore original tail and append a new complete record -> Delta.
    std::fs::write(file.path(), format!("{line0}{line1}{line2}")).unwrap();
    let restored_stamp = StoredTailStamp::capture(file.path(), &boot_a, total).unwrap();
    let restored_known = KnownChatWindow {
        cursor: encode_stored_cursor(epoch.clone(), &restored_stamp, total).unwrap(),
        ..known.clone()
    };
    let appended = stored_item("3", 32);
    {
        let mut handle = std::fs::OpenOptions::new()
            .append(true)
            .open(file.path())
            .unwrap();
        handle.write_all(appended.as_bytes()).unwrap();
        handle.sync_all().unwrap();
    }
    let grown = std::fs::metadata(file.path()).unwrap().len();
    assert_eq!(
        stored_attach_kind(&restored_known, &epoch, file.path(), &boot_a, grown),
        ChatStartKind::Delta
    );

    // In-place rewrite of tail bytes before end_offset while also grown -> refuses Delta, returns Snapshot.
    {
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .open(file.path())
            .unwrap();
        handle
            .seek(SeekFrom::Start((line0.len() + line1.len()) as u64))
            .unwrap();
        handle.write_all(rewritten_tail.as_bytes()).unwrap();
        handle.sync_all().unwrap();
    }
    assert_eq!(
        stored_attach_kind(&restored_known, &epoch, file.path(), &boot_a, grown),
        ChatStartKind::Snapshot
    );

    // Same-length rewrite with modified mtime (simulated via cursor stamp with older mtime) -> forces Snapshot.
    let stale_mtime_stamp = StoredTailStamp {
        mtime_nanos: restored_stamp.mtime_nanos.saturating_sub(1),
        ..restored_stamp
    };
    std::fs::write(file.path(), format!("{line0}{line1}{line2}")).unwrap();
    let stale_mtime_known = KnownChatWindow {
        cursor: encode_stored_cursor(epoch.clone(), &stale_mtime_stamp, total).unwrap(),
        ..known
    };
    assert_eq!(
        stored_attach_kind(&stale_mtime_known, &epoch, file.path(), &boot_a, total),
        ChatStartKind::Snapshot
    );
}

#[test]
fn stored_owner_digest_expands_on_reload_and_keeps_agent_digest_intact() {
    use crate::service::messenger::{MessageEnvelope, Messenger};
    use std::io::Write;

    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    let owner_digest_wire = Messenger::from(MessageEnvelope::codeterm_reminder("inbound-digest"))
        .framed_delivery(
            "Domios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 1/3 id=6c242ef2-f5e3-4fcb-982f-63e12df7752e ---\nFrom your owner:\nAUREL\n\n--- message 2/3 id=a43792da-1c02-40f6-aa9d-71c0a3be72fe ---\nFrom your owner:\nBORON\n\n--- message 3/3 id=5270d373-8a7c-414b-9e77-5b1168df7c3d ---\nFrom your owner:\nCYGNUS\n",
        )
        .to_message();
    let agent_digest_wire = Messenger::from(MessageEnvelope::codeterm_reminder("inbound-digest"))
        .framed_delivery(
            "Domios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 1/2 id=11111111-1111-4111-8111-111111111111 ---\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">peer note</domios>\n\n--- message 2/2 id=22222222-2222-4222-8222-222222222222 ---\n<domios from=\"cli\">cli note</domios>\n",
        )
        .to_message();
    {
        let mut handle = file.reopen().unwrap();
        let owner_record = serde_json::json!({
            "type": "event_msg",
            "payload": {
                "type": "item_completed",
                "thread_id": "own",
                "turn_id": "turn-1",
                "completed_at_ms": 1000,
                "item": {
                    "id": "provider-merged-1",
                    "type": "UserMessage",
                    "status": "completed",
                    "content": [{"type": "text", "text": owner_digest_wire}],
                }
            }
        });
        let agent_record = serde_json::json!({
            "type": "event_msg",
            "payload": {
                "type": "item_completed",
                "thread_id": "own",
                "turn_id": "turn-2",
                "completed_at_ms": 2000,
                "item": {
                    "id": "provider-agent-digest",
                    "type": "UserMessage",
                    "status": "completed",
                    "content": [{"type": "text", "text": agent_digest_wire}],
                }
            }
        });
        writeln!(handle, "{owner_record}").unwrap();
        writeln!(handle, "{agent_record}").unwrap();
    }

    let window =
        read_stored_window_at_path(&provider, file.path(), "own", None, INITIAL_WINDOW_BYTES)
            .unwrap();
    assert_eq!(window.messages.len(), 4);
    assert_eq!(
        window.messages[0..3]
            .iter()
            .map(|row| (row.id.as_str(), row.kind.as_str(), row.content.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("6c242ef2-f5e3-4fcb-982f-63e12df7752e", "user", "AUREL"),
            ("a43792da-1c02-40f6-aa9d-71c0a3be72fe", "user", "BORON"),
            ("5270d373-8a7c-414b-9e77-5b1168df7c3d", "user", "CYGNUS"),
        ]
    );
    assert_eq!(
        window.messages[0].runtime_source_item_id.as_deref(),
        Some("provider-merged-1")
    );
    assert!(window.messages[1].runtime_source_item_id.is_none());
    assert!(window.messages[2].runtime_source_item_id.is_none());
    assert_eq!(window.messages[3].id, "provider-agent-digest");
    assert!(window.messages[3].content.contains("inbound-digest"));
}

#[test]
fn stored_owner_digest_serialized_response_preserves_literal_quoted_frames_on_reload() {
    use crate::service::messenger::{MessageEnvelope, Messenger};
    use codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION;
    use std::io::Write;

    let provider = stored_item_provider();
    let file = tempfile::NamedTempFile::new().unwrap();
    let frame_only = r#"<domios from="tab" label="Peer" tab="a1b2c3d4">frame-only</domios>"#;
    let preface_own_line = "Include this marker too. The quoted example is literal owner text:\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">example</domios>";
    let body = format!(
        "Domios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 1/2 id=6c242ef2-f5e3-4fcb-982f-63e12df7752e ---\nFrom your owner:\n{frame_only}\n\n--- message 2/2 id=5270d373-8a7c-414b-9e77-5b1168df7c3d ---\nFrom your owner:\n{preface_own_line}\n"
    );
    let owner_digest_wire = Messenger::from(MessageEnvelope::codeterm_reminder("inbound-digest"))
        .framed_delivery(&body)
        .to_message();
    let agent_digest_wire = Messenger::from(MessageEnvelope::codeterm_reminder("inbound-digest"))
        .framed_delivery(
            "Domios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 1/2 id=11111111-1111-4111-8111-111111111111 ---\n<domios from=\"tab\" label=\"Peer\" tab=\"a1b2c3d4\">peer note</domios>\n\n--- message 2/2 id=22222222-2222-4222-8222-222222222222 ---\n<domios from=\"cli\">cli note</domios>\n",
        )
        .to_message();
    {
        let mut handle = file.reopen().unwrap();
        for (id, wire, at) in [
            ("provider-owner-quotes", owner_digest_wire, 1000_u64),
            ("provider-agent-digest", agent_digest_wire, 2000_u64),
        ] {
            let record = serde_json::json!({
                "type": "event_msg",
                "payload": {
                    "type": "item_completed",
                    "thread_id": "own",
                    "turn_id": format!("turn-{at}"),
                    "completed_at_ms": at,
                    "item": {
                        "id": id,
                        "type": "UserMessage",
                        "status": "completed",
                        "content": [{"type": "text", "text": wire}],
                    }
                }
            });
            writeln!(handle, "{record}").unwrap();
        }
    }

    let window =
        read_stored_window_at_path(&provider, file.path(), "own", None, INITIAL_WINDOW_BYTES)
            .unwrap();
    let response = ChatStartResult {
        kind: ChatStartKind::Snapshot,
        file_length: Some(window.end),
        text: String::new(),
        offset_kind: ChatOffsetKind::Bytes,
        start_offset: window.start,
        offset: window.end,
        pending: false,
        messages: Some(window.messages),
        archived_messages: None,
        cursor: None,
        source_session_id: Some("own".into()),
        session_binding_nonce: Some("nonce".into()),
        subscription_id: Some("sub".into()),
        source_missing: false,
    };
    let wire = serde_json::to_value(&response).unwrap();
    let messages = wire["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 3);
    for (idx, expected_id, expected_text) in [
        (0, "6c242ef2-f5e3-4fcb-982f-63e12df7752e", frame_only),
        (1, "5270d373-8a7c-414b-9e77-5b1168df7c3d", preface_own_line),
    ] {
        assert_eq!(messages[idx]["id"], expected_id);
        assert_eq!(messages[idx]["type"], "user");
        assert_eq!(messages[idx]["content"], expected_text);
        assert!(messages[idx].get("inboundKind").is_none());
        assert_eq!(messages[idx]["segmentsVersion"], ENVELOPE_GRAMMAR_VERSION);
        assert_eq!(
            messages[idx]["segments"],
            serde_json::json!([{ "type": "text", "text": expected_text }])
        );
    }
    assert_eq!(messages[2]["id"], "provider-agent-digest");
    assert_eq!(messages[2]["segments"][0]["type"], "frame");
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
    let visible = super::super::visible_rows::visible_row_count(&tail.messages);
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
        super::super::visible_rows::visible_row_count(&tail.messages) >= INITIAL_MIN_ROWS,
        "folded command tail must expand past 128 KiB to gather real visible conversation rows"
    );
    assert!(tail.messages.iter().any(|row| row.id == "asst-29"));
    assert_eq!(tail.messages.last().unwrap().id, "final-asst");
}

fn bundled_provider(dir_name: &str) -> codeterm_plugin::js_runtime::JsProvider {
    let path = crate::test_support::fixture_manifest_dir()
        .join("../../../plugins")
        .join(dir_name)
        .join("plugin.json");
    codeterm_plugin::js_runtime::load_one(&path).unwrap()
}

#[test]
fn pty_session_transcript_preserves_claude_user_assistant_and_tool_images_uncompacted() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = bundled_provider("provider-claude");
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

    let delta = super::super::jsonl_kernel::try_delta(&provider, file.path(), 0, raw.len() as u64)
        .unwrap()
        .expect("sessionTranscript delta");
    let uncompacted = provider
        .parse_session_delta_bounded(file.path(), 0, raw.len() as u64)
        .expect("uncompacted parse");
    assert_eq!(
        serde_json::to_value(&delta.messages).unwrap(),
        serde_json::to_value(&uncompacted.messages).unwrap()
    );
    let rows = super::super::rich_rows_to_chat_msgs(&delta.messages, 0);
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
fn pty_session_transcript_preserves_codex_input_image_uncompacted() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = bundled_provider("provider-codex");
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

    let delta = super::super::jsonl_kernel::try_delta(&provider, file.path(), 0, raw.len() as u64)
        .unwrap()
        .expect("codex sessionTranscript delta");
    let uncompacted = provider
        .parse_session_delta_bounded(file.path(), 0, raw.len() as u64)
        .expect("uncompacted parse");
    assert_eq!(
        serde_json::to_value(&delta.messages).unwrap(),
        serde_json::to_value(&uncompacted.messages).unwrap()
    );
    let rows = super::super::rich_rows_to_chat_msgs(&delta.messages, 0);
    let user_row = rows
        .iter()
        .find(|r| r.kind == "user")
        .expect("codex user row");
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
fn claude_stored_history_preserves_4_to_32kb_tool_output_picture_equal_to_uncompacted() {
    use codeterm_plugin::provider::AgentProvider;
    let provider = bundled_provider("provider-claude");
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
    use tail_scan::{ScanPriority, TailScanGate};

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

use super::super::model::ItemCache;
use super::*;

fn row(id: &str, seq: i64, kind: &str, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: kind.into(),
        content: content.into(),
        ..Default::default()
    }
}

#[test]
fn two_turns_restore_in_order_and_new_turn_keeps_distinct_ids() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("transcript.jsonl");
    let initial = vec![
        row("one-user", 0, "user", "first"),
        row("one-answer", 1, "assistant", "one"),
        row("two-user", 2, "user", "second"),
        row("two-answer", 3, "assistant", "two"),
    ];
    ChatBackendHistory::open_at(path.clone())
        .snapshot(initial.clone())
        .unwrap();
    let restored = chatbackend_history::try_read_messages(&path).unwrap();
    let identity = |rows: &[ChatMsg]| {
        rows.iter()
            .map(|row| {
                (
                    row.id.clone(),
                    row.kind.clone(),
                    row.content.clone(),
                    row.seq,
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(identity(&restored), identity(&initial));
    let mut cache = ItemCache::default();
    cache.restore_transcript(restored.clone());
    cache.restore_transcript(restored);
    cache.reconcile(row("three-user", 4, "user", "third"));
    cache.reconcile(row("three-answer", 5, "assistant", "three"));
    let expected = [
        "one-user",
        "one-answer",
        "two-user",
        "two-answer",
        "three-user",
        "three-answer",
    ];
    assert_eq!(
        cache
            .snapshot()
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        expected
    );
    ChatBackendHistory::open_at(path.clone())
        .snapshot(bounded_rows(cache.snapshot()))
        .unwrap();
    let final_rows = chatbackend_history::try_read_messages(&path).unwrap();
    assert_eq!(final_rows.len(), 6);
    assert_eq!(
        final_rows.iter().map(|row| row.seq).collect::<Vec<_>>(),
        vec![0, 1, 2, 3, 4, 5]
    );
}

fn append(io: &TranscriptIo, cache: &Mutex<ItemCache>, dir: &Path, rotate_at: u64) {
    io.append_archive(
        cache,
        &dir.join("archive.jsonl"),
        &dir.join("archive.prev.jsonl"),
        rotate_at,
        "fixture",
    );
}

fn tracking_cache() -> Mutex<ItemCache> {
    let mut cache = ItemCache::default();
    cache.track_archive();
    Mutex::new(cache)
}

#[test]
fn the_session_log_keeps_every_row_the_restart_snapshot_drops() {
    let root = tempfile::tempdir().unwrap();
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    let total = REREADABLE_CACHE_ROWS + 50;
    for index in 0..total {
        cache
            .lock()
            .reconcile(row(&format!("row-{index}"), 0, "assistant", "body"));
    }
    append(&io, &cache, root.path(), u64::MAX);
    let snapshot = root.path().join("snapshot.jsonl");
    ChatBackendHistory::open_at(snapshot.clone())
        .snapshot(bounded_rows(cache.lock().tail(REREADABLE_CACHE_ROWS)))
        .unwrap();
    assert_eq!(
        chatbackend_history::read_log(&snapshot).unwrap().len(),
        REREADABLE_CACHE_ROWS
    );
    let merged = retained::all(&[snapshot, root.path().join("archive.jsonl")])
        .unwrap()
        .unwrap();
    assert_eq!(merged.len(), total);
    assert_eq!(merged[0].id, "row-0");
    assert_eq!(merged[total - 1].id, format!("row-{}", total - 1));
}

fn log_paths(dir: &Path) -> [PathBuf; 3] {
    ["archive.prev.jsonl", "snapshot.jsonl", "archive.jsonl"].map(|name| dir.join(name))
}

fn ids(rows: &[ChatMsg]) -> Vec<&str> {
    rows.iter().map(|row| row.id.as_str()).collect()
}

#[test]
fn rows_older_than_the_restart_snapshot_page_back_to_the_first_one() {
    let root = tempfile::tempdir().unwrap();
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    let total = REREADABLE_CACHE_ROWS + 450;
    for index in 0..total {
        cache
            .lock()
            .reconcile(row(&format!("row-{index}"), 0, "assistant", "body"));
    }
    append(&io, &cache, root.path(), u64::MAX);
    cache
        .lock()
        .reconcile(row("row-10", 0, "assistant", "newest version"));
    append(&io, &cache, root.path(), u64::MAX);
    let loaded = LoadedRows::of(&cache.lock().tail(REREADABLE_CACHE_ROWS));
    let paths = log_paths(root.path());
    let mut older = Vec::new();
    loop {
        let page = older_rows(&paths, &loaded, older.len()).unwrap();
        assert!(!page.lost);
        older.splice(0..0, page.messages);
        if !page.more {
            break;
        }
    }
    let expected: Vec<String> = (0..450).map(|index| format!("row-{index}")).collect();
    assert_eq!(ids(&older), expected);
    assert_eq!(older[10].content, "newest version");
}

#[test]
fn rows_of_a_crashed_turn_never_land_above_the_loaded_ones() {
    let root = tempfile::tempdir().unwrap();
    let paths = log_paths(root.path());
    // The crashed turn reached the log but not the snapshot, and the next turn reuses its numbers.
    ChatBackendHistory::open_at(paths[2].clone())
        .try_upsert(&[
            row("old", 0, "user", "old"),
            row("kept", 1, "assistant", "kept"),
            row("crashed-a", 2, "user", "crashed"),
            row("crashed-b", 3, "assistant", "crashed"),
        ])
        .unwrap();
    let loaded = LoadedRows::of(&[
        row("kept", 1, "assistant", "kept"),
        row("new-a", 2, "user", "new"),
    ]);
    let page = older_rows(&paths, &loaded, 0).unwrap();
    assert_eq!(ids(&page.messages), ["old"]);
    assert!(!page.more && !page.lost);

    let unsaved = older_rows(&paths, &LoadedRows::default(), 0).unwrap();
    assert_eq!(
        ids(&unsaved.messages),
        ["old", "kept", "crashed-a", "crashed-b"]
    );
}

#[test]
fn a_withdrawn_row_stays_withdrawn_in_every_log() {
    let root = tempfile::tempdir().unwrap();
    let paths = log_paths(root.path());
    ChatBackendHistory::open_at(paths[1].clone())
        .snapshot(vec![row("refused", 0, "user", "refused")])
        .unwrap();
    ChatBackendHistory::open_at(paths[0].clone())
        .try_upsert(&[row("refused", 0, "user", "refused")])
        .unwrap();
    // A new runtime whose writer still holds the log of the thread before /clear.
    let elsewhere = tempfile::tempdir().unwrap();
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    cache.lock().reconcile(row("other", 0, "user", "other"));
    append(&io, &cache, elsewhere.path(), u64::MAX);

    let refused = row("refused", 0, "user", "refused");
    io.withdraw(&paths, Some(refused), "refused").unwrap();
    ChatBackendHistory::open_at(paths[2].clone())
        .try_upsert(&[row("sent", 1, "user", "sent")])
        .unwrap();
    let loaded = LoadedRows::of(&[row("later", 2, "user", "later")]);
    let page = older_rows(&paths, &loaded, 0).unwrap();
    assert_eq!(ids(&page.messages), ["sent"]);
    assert!(!page.lost, "a withdrawn first message is not lost history");
    let other = chatbackend_history::read_log(&elsewhere.path().join("archive.jsonl")).unwrap();
    assert_eq!(ids(&other), ["other"]);
}

#[test]
fn a_rotated_log_says_when_the_beginning_is_gone() {
    let root = tempfile::tempdir().unwrap();
    let paths = log_paths(root.path());
    ChatBackendHistory::open_at(paths[0].clone())
        .try_upsert(&[row("survivor", 700, "assistant", "body")])
        .unwrap();
    let loaded = LoadedRows::of(&[row("loaded", 900, "assistant", "body")]);
    let page = older_rows(&paths, &loaded, 0).unwrap();
    assert_eq!(ids(&page.messages), ["survivor"]);
    assert!(page.lost && !page.more);
    let elsewhere = tempfile::tempdir().unwrap();
    let page = older_rows(&log_paths(elsewhere.path()), &loaded, 0).unwrap();
    assert!(page.lost, "a missing log is not the beginning of the chat");
}

#[test]
fn a_page_after_new_rows_or_a_rotation_reads_the_logs_as_they_are_now() {
    let root = tempfile::tempdir().unwrap();
    let paths = log_paths(root.path());
    let loaded = LoadedRows::of(&[row("loaded", 9, "assistant", "body")]);
    let page = || older_rows(&paths, &loaded, 0).unwrap().messages;
    let mut log = ChatBackendHistory::open_at(paths[2].clone());
    log.try_upsert(&[row("a", 0, "user", "first"), row("b", 1, "assistant", "b")])
        .unwrap();
    assert_eq!(ids(&page()), ["a", "b"]);

    log.try_upsert(&[row("a", 0, "user", "edited"), row("c", 2, "assistant", "c")])
        .unwrap();
    assert!(log.remove("b"));
    let rows = page();
    assert_eq!(ids(&rows), ["a", "c"]);
    assert_eq!(rows[0].content, "edited");

    drop(log);
    std::fs::rename(&paths[2], &paths[0]).unwrap();
    ChatBackendHistory::open_at(paths[2].clone())
        .try_upsert(&[row("d", 3, "assistant", "d")])
        .unwrap();
    assert_eq!(ids(&page()), ["a", "c", "d"]);
}

#[test]
fn the_session_log_appends_only_what_changed() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("archive.jsonl");
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    for index in 0..20 {
        cache.lock().reconcile(row(
            &format!("row-{index}"),
            0,
            "assistant",
            &"x".repeat(4096),
        ));
    }
    append(&io, &cache, root.path(), u64::MAX);
    let first = std::fs::metadata(&path).unwrap().len();
    append(&io, &cache, root.path(), u64::MAX);
    assert_eq!(std::fs::metadata(&path).unwrap().len(), first);
    let mut changed = row("row-3", 0, "assistant", &"x".repeat(4096));
    changed.content.push_str("-final");
    cache.lock().reconcile(changed);
    append(&io, &cache, root.path(), u64::MAX);
    let grown = std::fs::metadata(&path).unwrap().len() - first;
    assert!(grown > 0 && grown < 1024, "one small delta, grew {grown}");
    let rows = chatbackend_history::read_log(&path).unwrap();
    assert_eq!(rows.len(), 20);
    assert!(rows[3].content.ends_with("-final"));
}

#[test]
fn a_full_session_log_rotates_once_and_nothing_retained_is_lost() {
    let root = tempfile::tempdir().unwrap();
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    cache.lock().reconcile(row("old", 0, "assistant", "old"));
    append(&io, &cache, root.path(), 1);
    cache.lock().reconcile(row("new", 0, "assistant", "new"));
    append(&io, &cache, root.path(), 1);
    assert!(root.path().join("archive.prev.jsonl").is_file());
    let merged = retained::all(&[
        root.path().join("archive.prev.jsonl"),
        root.path().join("archive.jsonl"),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(
        merged.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["old", "new"]
    );
}

#[test]
fn a_rotation_that_fails_loses_no_row_and_is_tried_again() {
    let root = tempfile::tempdir().unwrap();
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    let rotated = root.path().join("archive.prev.jsonl");
    let ids = |path: &Path| -> Vec<String> {
        let rows = chatbackend_history::read_log(path).unwrap();
        rows.into_iter().map(|row| row.id).collect()
    };
    cache.lock().reconcile(row("one", 0, "assistant", "one"));
    append(&io, &cache, root.path(), 1);
    // A directory with content cannot be replaced by a file on any system.
    std::fs::create_dir(&rotated).unwrap();
    std::fs::write(rotated.join("file"), b"").unwrap();
    cache.lock().reconcile(row("two", 0, "assistant", "two"));
    append(&io, &cache, root.path(), 1);
    assert_eq!(ids(&root.path().join("archive.jsonl")), ["one", "two"]);

    std::fs::remove_dir_all(&rotated).unwrap();
    cache
        .lock()
        .reconcile(row("three", 0, "assistant", "three"));
    append(&io, &cache, root.path(), 1);
    assert_eq!(ids(&rotated), ["one", "two"]);
    assert_eq!(ids(&root.path().join("archive.jsonl")), ["three"]);
}

#[test]
fn a_failed_append_keeps_its_rows_for_the_next_one() {
    let root = tempfile::tempdir().unwrap();
    let (io, cache) = (TranscriptIo::default(), tracking_cache());
    cache.lock().reconcile(row("kept", 0, "assistant", "body"));
    let blocked = root.path().join("blocked");
    std::fs::create_dir(&blocked).unwrap();
    std::fs::write(blocked.join("file"), b"").unwrap();
    io.append_archive(
        &cache,
        &blocked.join("file").join("archive.jsonl"),
        &root.path().join("unused"),
        u64::MAX,
        "fixture",
    );
    assert!(io.archive_failed.load(Ordering::Relaxed));
    append(&io, &cache, root.path(), u64::MAX);
    let rows = chatbackend_history::read_log(&root.path().join("archive.jsonl")).unwrap();
    assert_eq!(rows[0].id, "kept");
}

#[test]
fn restored_rows_have_nothing_new_to_append() {
    let cache = tracking_cache();
    cache
        .lock()
        .restore_transcript(vec![row("restored", 4, "assistant", "body")]);
    assert!(cache.lock().take_archive_rows().is_empty());
    let mut untracked = ItemCache::default();
    untracked.reconcile(row("ignored", 0, "assistant", "body"));
    assert!(untracked.take_archive_rows().is_empty());
}

#[test]
fn mid_turn_appends_are_rate_limited_without_a_timer() {
    let last = AtomicU64::new(0);
    assert!(archive_tick_due(&last, ARCHIVE_TICK_MS));
    assert!(!archive_tick_due(&last, ARCHIVE_TICK_MS + 1));
    assert!(archive_tick_due(&last, 2 * ARCHIVE_TICK_MS));
}

#[test]
fn no_log_reads_as_absent_rather_than_empty() {
    let root = tempfile::tempdir().unwrap();
    assert!(retained::all(&[root.path().join("missing.jsonl")])
        .unwrap()
        .is_none());
}

#[test]
fn declared_remote_or_stored_history_never_selects_host_fallback() {
    let capability: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime":"stdio-jsonrpc","command":{"binary":"fixture","args":[]},"requestMethods":{},"notificationMethods":[]
    })).unwrap();
    assert!(enabled(&capability));
    let mut remote = capability.clone();
    remote
        .request_methods
        .insert("readHistory".into(), vec!["history/read".into()]);
    assert!(!enabled(&remote));
    let mut stored = capability;
    stored.stored_history = true;
    assert!(!enabled(&stored));
}

#[test]
fn transcript_snapshot_bounds_disk_and_retains_only_rows() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("bounded.jsonl");
    let input = (0..12)
        .map(|index| {
            row(
                &format!("row-{index}"),
                index,
                "assistant",
                &"x".repeat(512 * 1024),
            )
        })
        .collect();
    let retained = bounded_rows(input);
    assert!(!retained.is_empty());
    let expected = retained.clone();
    let mut writer = ChatBackendHistory::open_at(path.clone());
    writer.snapshot(retained).unwrap();
    writer.snapshot(expected.clone()).unwrap();
    assert!(std::fs::metadata(&path).unwrap().len() <= chatbackend_history::TAIL_BYTES);
    assert_eq!(
        chatbackend_history::try_read_messages(&path).unwrap(),
        expected
    );
    assert!(chatbackend_history::read_meta(&path).is_none());
}

#[test]
fn opaque_session_ids_do_not_alias_runtime_transcripts() {
    assert_ne!(
        chatbackend_history::runtime_path("fixture", "part/one"),
        chatbackend_history::runtime_path("fixture", "part_one")
    );
    assert_ne!(
        chatbackend_history::runtime_path("fixture", "part/one"),
        chatbackend_history::runtime_path("other", "part/one")
    );
}

#[test]
fn transcript_io_failures_are_nonfatal_and_recovery_remains_available() {
    let root = tempfile::tempdir().unwrap();
    let io = TranscriptIo::default();
    assert!(io
        .read_rows(&root.path().join("missing.jsonl"), "fixture")
        .is_empty());
    assert!(!io.read_failed.load(Ordering::Relaxed));
    assert!(chatbackend_history::try_read_messages(root.path()).is_err());
    assert!(io.read_rows(root.path(), "fixture").is_empty());
    assert!(io.read_failed.load(Ordering::Relaxed));
    assert!(io.read_rows(root.path(), "fixture").is_empty());
    let mut invalid = ChatBackendHistory::open_at(root.path().to_path_buf());
    assert!(invalid
        .snapshot(vec![row("item", 0, "assistant", "body")])
        .is_err());
    io.write_rows(
        &mut invalid,
        vec![row("item", 0, "assistant", "body")],
        "fixture",
    );
    assert!(io.write_failed.load(Ordering::Relaxed));
    let path = root.path().join("valid.jsonl");
    let expected = vec![row("item", 0, "assistant", "body")];
    io.write_rows(
        &mut ChatBackendHistory::open_at(path.clone()),
        expected.clone(),
        "fixture",
    );
    assert_eq!(io.read_rows(&path, "fixture"), expected);
}

#[test]
fn concurrent_refusal_next_tool_turn_settles_and_restore_retains_all_rows() {
    use super::super::events::{self, RuntimeEvent, RuntimeMaps};
    use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnState};
    let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../plugins/provider-acp/tests/fixtures/runtime/concurrent-rpc-refusal.json"
    )))
    .unwrap();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("transcript.jsonl");
    let mut history = ChatBackendHistory::open_at(path.clone());
    let mut cache = ItemCache::default();
    let mut maps = RuntimeMaps::default();
    let mut settled = Vec::new();
    for value in fixture["expected"]["events"].as_array().unwrap() {
        let event: AgentRuntimeEvent = serde_json::from_value(value.clone()).unwrap();
        let Some(runtime) = events::translate_with_items(&event, &mut maps, false) else {
            continue;
        };
        events::fold(&mut maps, 1, &runtime);
        if let RuntimeEvent::ItemUpdated { item, .. } = &runtime {
            cache.reconcile(item.clone());
        }
        if let AgentRuntimeEvent::TurnState {
            turn_id: Some(turn),
            state: RuntimeTurnState::Idle,
            ..
        } = event
        {
            settled.push(turn);
            history.snapshot(cache.snapshot()).unwrap();
        }
    }
    assert_eq!(
        settled,
        ["session-fixture:turn:1", "session-fixture:turn:3"]
    );
    let stored = chatbackend_history::try_read_messages(&path).unwrap();
    let mut restored = ItemCache::default();
    restored.restore_transcript(stored.clone());
    restored.restore_transcript(stored);
    let restored = restored.snapshot();
    let identity = |rows: &[ChatMsg]| {
        rows.iter()
            .map(|row| {
                (
                    row.id.clone(),
                    row.kind.clone(),
                    row.content.clone(),
                    row.seq,
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(identity(&restored), identity(&cache.snapshot()));
    assert!(restored.iter().any(|row| row.content == "NEXT_TOOL_DONE"));
    assert!(restored
        .iter()
        .any(|row| row.tool_status.as_deref() == Some("completed")));
}

#[test]
fn restored_running_tool_rows_settle_as_interrupted_and_settled_rows_stay_unchanged() {
    let running_no_flow = ChatMsg {
        id: "call-unscoped".into(),
        seq: 7,
        kind: "tool_call".into(),
        tool_status: Some("running".into()),
        tool_started_at_ms: Some(10_000),
        ..Default::default()
    };
    let running_scoped = ChatMsg {
        id: "call-scoped".into(),
        seq: 8,
        kind: "tool_call".into(),
        tool_flow_id: Some("turn-1".into()),
        tool_status: Some("running".into()),
        tool_started_at_ms: Some(11_000),
        ..Default::default()
    };
    let completed = ChatMsg {
        id: "call-done".into(),
        seq: 9,
        kind: "tool_call".into(),
        tool_status: Some("completed".into()),
        tool_started_at_ms: Some(1_000),
        tool_completed_at_ms: Some(2_000),
        ..Default::default()
    };
    let assistant = row("msg-1", 10, "assistant", "hello");

    let settled = settle_restored_rows(
        vec![
            running_no_flow,
            running_scoped,
            completed.clone(),
            assistant.clone(),
        ],
        42_000,
    );
    assert_eq!(settled.len(), 4);
    for (item, seq, flow) in [(&settled[0], 7, None), (&settled[1], 8, Some("turn-1"))] {
        assert_eq!(item.seq, seq);
        assert_eq!(item.tool_flow_id.as_deref(), flow);
        assert_eq!(item.tool_status.as_deref(), Some("interrupted"));
        assert_eq!(item.tool_interrupted, Some(true));
        assert_eq!(item.tool_completed_at_ms, Some(42_000));
    }
    assert_eq!(settled[2], completed);
    assert_eq!(settled[3], assistant);
}

#[test]
fn a_restored_denied_action_can_no_longer_be_approved() {
    let mut denied = row("denied", 1, "system", "");
    denied.system_subtype = Some("action_denied".into());
    denied.tool_input = Some(serde_json::json!({"title":"opaque","approval":{"threadId":"child"}}));

    let (settled, changed) = settle_restored_row(denied, 42_000);
    assert!(changed);
    assert_eq!(
        settled.tool_input,
        Some(serde_json::json!({"title":"opaque"}))
    );
    assert!(!settle_restored_row(settled, 42_000).1);
}

#[test]
fn apply_restored_rows_settles_running_tools_in_cache_maps_and_archive() {
    use super::super::events::{RuntimeEvent, RuntimeMaps};
    use codeterm_plugin::agent_runtime::AgentRuntimeEvent;

    let context = RuntimeContext {
        epoch: 1,
        thread_id: Some("thread".into()),
        binding_nonce: "nonce".into(),
        ..Default::default()
    };
    let cache = tracking_cache();
    let maps = Mutex::new(RuntimeMaps::default());
    assert!(maps.lock().prepare_restore(&context));

    let running = ChatMsg {
        id: "call-running".into(),
        seq: 7,
        kind: "tool_call".into(),
        tool_status: Some("running".into()),
        tool_started_at_ms: Some(5_000),
        ..Default::default()
    };
    let completed = ChatMsg {
        id: "call-completed".into(),
        seq: 8,
        kind: "tool_call".into(),
        tool_status: Some("completed".into()),
        tool_completed_at_ms: Some(6_000),
        ..Default::default()
    };
    let assistant = row("reply", 9, "assistant", "done");

    let ordinal = apply_restored_rows_at(
        &cache,
        &maps,
        &context,
        vec![running, completed, assistant],
        99_000,
        || true,
    )
    .unwrap();
    assert_eq!(ordinal, 10);

    let cached = cache.lock().snapshot();
    let restored_running = cached
        .iter()
        .find(|item| item.id == "call-running")
        .unwrap();
    assert_eq!(restored_running.seq, 7);
    assert_eq!(restored_running.tool_status.as_deref(), Some("interrupted"));
    assert_eq!(restored_running.tool_interrupted, Some(true));
    assert_eq!(restored_running.tool_completed_at_ms, Some(99_000));

    let restored_completed = cached
        .iter()
        .find(|item| item.id == "call-completed")
        .unwrap();
    assert_eq!(restored_completed.tool_status.as_deref(), Some("completed"));
    assert_eq!(restored_completed.tool_interrupted, None);
    assert_eq!(restored_completed.tool_completed_at_ms, Some(6_000));

    let dirty = cache.lock().take_archive_rows();
    assert_eq!(
        dirty
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        vec!["call-running"]
    );
    assert_eq!(dirty[0].tool_status.as_deref(), Some("interrupted"));

    let patch = AgentRuntimeEvent::ChatItemPatch {
        thread_id: "thread".into(),
        item: ChatMsg {
            id: "call-running".into(),
            kind: "tool_call".into(),
            tool_detail: Some("note".into()),
            ..Default::default()
        },
    };
    let Some(RuntimeEvent::ItemUpdated { item, .. }) =
        events::translate_with_items(&patch, &mut maps.lock(), false)
    else {
        panic!("expected restored tool row in runtime maps");
    };
    assert_eq!(item.tool_status.as_deref(), Some("interrupted"));
    assert_eq!(item.tool_interrupted, Some(true));
    assert_eq!(item.tool_completed_at_ms, Some(99_000));
}

#[test]
fn fallback_mirror_bounds_report_truncation_and_selection_matches_read_history_only() {
    let capability: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime":"stdio-jsonrpc","command":{"binary":"fixture","args":[]},"requestMethods":{},"notificationMethods":[]
    }))
    .unwrap();
    assert!(!uses_fallback_mirror(&capability));
    let mut remote = capability.clone();
    remote
        .request_methods
        .insert("readHistory".into(), vec!["session.messages".into()]);
    assert!(uses_fallback_mirror(&remote));
    let mut stored = remote;
    stored.stored_history = true;
    assert!(!uses_fallback_mirror(&stored));

    let small = vec![row("a", 0, "user", "hi"), row("b", 1, "assistant", "hello")];
    let (kept, truncated) = bounded_rows_checked(small);
    assert!(!truncated);
    assert_eq!(kept.len(), 2);

    let big = (0..10)
        .map(|index| {
            row(
                &format!("big-{index}"),
                index,
                "assistant",
                &"x".repeat(600_000),
            )
        })
        .collect();
    let (kept_big, truncated_big) = bounded_rows_checked(big);
    assert!(truncated_big);
    assert!(!kept_big.is_empty());
    assert!(kept_big.len() < 10);
    assert_eq!(kept_big.last().unwrap().id, "big-9");
}

#[tokio::test]
async fn saved_compaction_reconciles_a_fresh_session_but_preserves_the_kept_runtime_owner() {
    use super::super::{engine, subscriber::compaction};
    let (fixture, tab, _peer, _cleanup) = engine::sync_fixture::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    compaction::begin_compacting_live(&fixture.service, &session, context.epoch, None, None)
        .unwrap();
    let mut saved = session.cache.lock().snapshot();
    assert_eq!(saved.len(), 1);
    saved[0].tool_input.as_mut().unwrap()["waiting"] = serde_json::json!(true);
    let path = fixture.temp.path().join("saved-compaction.jsonl");
    ChatBackendHistory::open_at(path.clone())
        .snapshot(saved.clone())
        .unwrap();
    let at = saved[0].tool_input.as_ref().unwrap()["startedAt"]
        .as_u64()
        .unwrap()
        + 99_000;
    let retained = || chatbackend_history::try_read_messages(&path).unwrap();

    let (_fresh_fixture, fresh_tab, _fresh_peer, _fresh_cleanup) =
        engine::sync_fixture::runtime_fixture();
    let fresh = engine::for_tab(&fresh_tab).unwrap();
    let fresh_context = fresh.context.lock().clone();
    assert!(fresh.maps.lock().prepare_restore(&fresh_context));
    apply_restored_rows_at_with_provider(
        &fresh.cache,
        &fresh.maps,
        &fresh_context,
        RestoreOwner {
            provider: Some(&fresh.provider),
            live: Some(&fresh),
        },
        retained(),
        at,
        || true,
    )
    .unwrap();
    let restored = fresh.cache.lock().snapshot();
    assert_eq!(restored[0].id, saved[0].id);
    assert_eq!(restored[0].tool_input.as_ref().unwrap()["state"], "unknown");
    assert!(restored[0]
        .tool_input
        .as_ref()
        .unwrap()
        .get("waiting")
        .is_none());
    assert_eq!(
        restored[0].content,
        "Not confirmed that the conversation was compacted"
    );
    assert_eq!(settle_restored_rows(retained(), at), restored);

    assert!(session.maps.lock().prepare_restore(&context));
    apply_restored_rows_at_with_provider(
        &session.cache,
        &session.maps,
        &context,
        RestoreOwner {
            provider: Some(&session.provider),
            live: Some(&session),
        },
        retained(),
        at,
        || true,
    )
    .unwrap();
    let kept = session.cache.lock().snapshot();
    assert_eq!(kept[0].tool_input.as_ref().unwrap()["state"], "running");
    let authoritative = compaction::live_status_row(&session, &saved[0].id, context.epoch).unwrap();
    assert_eq!(
        authoritative.tool_input.as_ref().unwrap()["state"],
        "running"
    );
}

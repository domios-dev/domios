use super::*;
use crate::agent::chat_types::ChatMsg;
use crate::service::tab_chat::resume_cursor::ResumeCursor;
use std::cell::Cell;

fn epoch() -> ChatEpoch {
    ChatEpoch {
        source_session_id: "own".into(),
        session_binding_nonce: Some("nonce".into()),
    }
}

fn snapshot(content: &str, start: u64, end: u64) -> SessionSnapshot {
    SessionSnapshot {
        messages: vec![ChatMsg {
            id: content.into(),
            content: content.into(),
            ..Default::default()
        }],
        start_offset: start,
        end_offset: end,
        total: end,
        bytes_read: end - start,
        ..Default::default()
    }
}

fn put(cache: &RowCache, tab: &str, content: &str) {
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: 100,
    }
    .encode()
    .unwrap();
    cache.insert(tab, &epoch(), cursor, &snapshot(content, 20, 100));
}

#[test]
fn unchanged_returns_cached_rows_without_parser_reads() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let reads = Cell::new(0);
    let entry = cache.get("tab", &epoch(), "file", 100).unwrap();
    let result = entry
        .resume(&epoch(), "file", 100, |_| {
            reads.set(reads.get() + 1);
            None
        })
        .unwrap();
    assert_eq!(result.messages[0].content, "retained");
    assert_eq!(result.start_offset, 20);
    assert_eq!(result.bytes_read, 0);
    assert_eq!(reads.get(), 0);
}

#[test]
fn append_reads_only_the_append_and_keeps_the_cached_window() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let reads = Cell::new(0);
    let entry = cache.get("tab", &epoch(), "file", 120).unwrap();
    let result = entry
        .resume(&epoch(), "file", 120, |known| {
            reads.set(reads.get() + 1);
            assert_eq!(known.end_offset, 100);
            Some(snapshot("appended", 100, 120))
        })
        .unwrap();
    assert_eq!(
        result
            .messages
            .iter()
            .map(|row| row.content.as_str())
            .collect::<Vec<_>>(),
        ["retained", "appended"]
    );
    assert_eq!(
        (result.start_offset, result.end_offset, result.bytes_read),
        (20, 120, 20)
    );
    assert_eq!(reads.get(), 1);
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: 120,
    }
    .encode()
    .unwrap();
    cache.insert("tab", &epoch(), cursor, &result);
    let next = cache.get("tab", &epoch(), "file", 120).unwrap();
    let next = next
        .resume(&epoch(), "file", 120, |_| panic!("unchanged append reread"))
        .unwrap();
    assert_eq!(next.messages.len(), 2);
    assert_eq!(next.bytes_read, 0);
}

#[test]
fn fifteen_tab_warm_cycles_have_no_parser_reads_and_flat_cache_size() {
    let cache = RowCache::default();
    let content = "x".repeat(8_000);
    for tab in 0..15 {
        put(&cache, &tab.to_string(), &content);
    }
    let warm_bytes = cache.charged_bytes();
    let reads = Cell::new(0);
    for phase in 0..3 {
        let started = std::time::Instant::now();
        for tab in 0..15 {
            let entry = cache.get(&tab.to_string(), &epoch(), "file", 100).unwrap();
            let result = entry
                .resume(&epoch(), "file", 100, |_| {
                    reads.set(reads.get() + 1);
                    None
                })
                .unwrap();
            assert_eq!(result.messages[0].content, content);
        }
        assert_eq!(cache.len(), 15);
        assert_eq!(cache.charged_bytes(), warm_bytes);
        eprintln!("row_cache phase={phase} revisits=15 parser_reads={} charged_bytes={warm_bytes} elapsed_us={}", reads.get(), started.elapsed().as_micros());
    }
    assert_eq!(reads.get(), 0);
    put(&cache, "16", "sixteen");
    put(&cache, "17", "seventeen");
    assert_eq!(cache.len(), 16);
    assert!(cache.get("0", &epoch(), "file", 100).is_none());
}

#[test]
fn authority_identity_truncation_and_large_append_drop_stale_rows() {
    let cache = RowCache::default();
    for (current_epoch, incarnation, total) in [
        (
            ChatEpoch {
                source_session_id: "other".into(),
                ..epoch()
            },
            "file",
            100,
        ),
        (
            ChatEpoch {
                session_binding_nonce: Some("new".into()),
                ..epoch()
            },
            "file",
            100,
        ),
        (epoch(), "replacement", 100),
        (epoch(), "file", 99),
        (
            epoch(),
            "file",
            100 + super::super::session_window::SNAPSHOT_WINDOW_BYTES,
        ),
    ] {
        put(&cache, "tab", "old");
        assert!(cache
            .get("tab", &current_epoch, incarnation, total)
            .is_none());
        assert_eq!(cache.len(), 0);
        put(&cache, "tab", "refilled");
        assert_eq!(
            cache
                .get("tab", &epoch(), "file", 100)
                .unwrap()
                .snapshot
                .messages[0]
                .content,
            "refilled"
        );
    }
}

#[test]
fn entry_and_byte_limits_evict_least_recently_used_and_reject_oversize() {
    let cache = RowCache::with_limits(2, usize::MAX);
    put(&cache, "a", "a");
    put(&cache, "b", "b");
    assert!(cache.get("a", &epoch(), "file", 100).is_some());
    put(&cache, "c", "c");
    assert!(cache.get("b", &epoch(), "file", 100).is_none());
    assert_eq!(cache.len(), 2);
    let charge = cache.charged_bytes() / 2;
    let cache = RowCache::with_limits(16, charge);
    put(&cache, "a", "a");
    put(&cache, "b", "b");
    assert_eq!(cache.len(), 1);
    assert!(cache.charged_bytes() <= charge);
    put(&cache, "b", &"x".repeat(charge * 2));
    assert_eq!(cache.len(), 0);
}

#[test]
fn shutdown_tab_drops_rows_without_requiring_a_tailer() {
    let registry = super::super::registry::ChatRegistry::default();
    put(&registry.row_cache, "tab", "retained");
    registry.shutdown_tab("tab");
    assert_eq!(registry.row_cache.len(), 0);
}

#[test]
fn cached_rows_do_not_replay_runtime_observations() {
    let cache = RowCache::default();
    let mut original = snapshot("retained", 20, 100);
    original.runtime_observations.push(Default::default());
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: 100,
    }
    .encode()
    .unwrap();
    cache.insert("tab", &epoch(), cursor, &original);
    let entry = cache.get("tab", &epoch(), "file", 100).unwrap();
    let cached = entry
        .resume(&epoch(), "file", 100, |_| panic!("reread"))
        .unwrap();
    assert!(cached.runtime_observations.is_empty());
    assert_eq!(original.runtime_observations.len(), 1);
}

#[test]
fn partial_append_updates_file_length_without_advancing_served_end() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let entry = cache.get("tab", &epoch(), "file", 110).unwrap();
    let partial = entry
        .resume(&epoch(), "file", 110, |_| {
            Some(SessionSnapshot {
                start_offset: 100,
                end_offset: 100,
                total: 110,
                ..Default::default()
            })
        })
        .unwrap();
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: 100,
    }
    .encode()
    .unwrap();
    cache.insert("tab", &epoch(), cursor, &partial);
    let entry = cache.get("tab", &epoch(), "file", 110).unwrap();
    assert_eq!(entry.file_length(), 110);
    let unchanged = entry
        .resume(&epoch(), "file", 110, |_| panic!("partial reread"))
        .unwrap();
    assert_eq!(unchanged.end_offset, 100);
    assert_eq!(unchanged.messages[0].content, "retained");
}

#[test]
fn matching_client_window_beats_cached_rows_without_reads() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let known = cache
        .get("tab", &epoch(), "file", 100)
        .unwrap()
        .known
        .clone();
    let reads = Cell::new(0);
    let attached = cache
        .attach("tab", &epoch(), "file", 100, Some(&known), |_| {
            reads.set(reads.get() + 1);
            None
        })
        .unwrap();
    assert_eq!(attached.kind, ChatStartKind::Unchanged);
    assert!(attached.snapshot.messages.is_empty());
    assert_eq!(attached.snapshot.bytes_read, 0);
    assert!(!attached.cache_hit);
    assert_eq!(reads.get(), 0);
}

#[test]
fn accepted_client_delta_returns_only_append_and_extends_contiguous_cache() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let known = cache
        .get("tab", &epoch(), "file", 100)
        .unwrap()
        .known
        .clone();
    let reads = Cell::new(0);
    let attached = cache
        .attach("tab", &epoch(), "file", 120, Some(&known), |known| {
            assert_eq!(known.end_offset, 100);
            reads.set(reads.get() + 1);
            Some((ChatStartKind::Delta, snapshot("appended", 100, 120)))
        })
        .unwrap();
    assert_eq!(attached.kind, ChatStartKind::Delta);
    assert_eq!(attached.snapshot.messages.len(), 1);
    assert_eq!(attached.snapshot.messages[0].content, "appended");
    assert_eq!(reads.get(), 1);
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: 120,
    }
    .encode()
    .unwrap();
    cache.extend_delta("tab", &epoch(), "file", cursor, &attached.snapshot);
    let attached = cache
        .attach("tab", &epoch(), "file", 120, None, |_| panic!("reread"))
        .unwrap();
    assert_eq!(attached.kind, ChatStartKind::Snapshot);
    assert_eq!(attached.snapshot.messages.len(), 2);
    assert!(attached.cache_hit);
}

#[test]
fn refused_client_window_falls_back_to_cached_rows() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let mut known = cache
        .get("tab", &epoch(), "file", 100)
        .unwrap()
        .known
        .clone();
    known.session_binding_nonce = Some("foreign".into());
    let attached = cache
        .attach("tab", &epoch(), "file", 100, Some(&known), |_| {
            panic!("reread")
        })
        .unwrap();
    assert_eq!(attached.kind, ChatStartKind::Snapshot);
    assert_eq!(attached.snapshot.messages[0].content, "retained");
    assert!(attached.cache_hit);
}

fn cursor_at(offset: u64) -> String {
    ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset,
    }
    .encode()
    .unwrap()
}

fn anchored_snapshot(starts: &[u64], end: u64) -> SessionSnapshot {
    let rich: Vec<_> = starts
        .iter()
        .map(|start| crate::agent::chat_types::RichMessage {
            record_start: Some(*start),
            role: "assistant".into(),
            blocks: vec![crate::agent::chat_types::MessageBlock {
                kind: "text".into(),
                data: serde_json::json!({"text": "row"}),
            }],
            ..Default::default()
        })
        .collect();
    SessionSnapshot {
        messages: super::super::rich_rows_to_chat_msgs(&rich, starts[0]),
        runtime_observations: rich,
        start_offset: starts[0],
        end_offset: end,
        total: end,
        ..Default::default()
    }
}

#[test]
fn extension_trims_whole_records_and_repeated_extensions_keep_anchors() {
    let window = SNAPSHOT_WINDOW_BYTES;
    let cache = RowCache::default();
    let original = anchored_snapshot(&[0, window / 2, window / 2], window);
    cache.insert("tab", &epoch(), cursor_at(window), &original);
    let delta = anchored_snapshot(&[window], window + window / 4);
    cache.extend_delta("tab", &epoch(), "file", cursor_at(delta.end_offset), &delta);
    let entry = cache.get("tab", &epoch(), "file", delta.total).unwrap();
    assert_eq!(entry.snapshot.start_offset, window / 2);
    assert_eq!(
        entry.snapshot.row_record_starts,
        [window / 2, window / 2, window]
    );
    assert_eq!(entry.snapshot.messages.len(), 3);
    assert!(entry.snapshot.runtime_observations.is_empty());
    assert!(entry.snapshot.end_offset - entry.snapshot.start_offset <= window);
    let delta = anchored_snapshot(&[delta.end_offset], window * 2);
    cache.extend_delta("tab", &epoch(), "file", cursor_at(delta.end_offset), &delta);
    let entry = cache.get("tab", &epoch(), "file", delta.total).unwrap();
    assert_eq!(entry.snapshot.start_offset, window);
    assert_eq!(
        entry.snapshot.row_record_starts,
        [window, window + window / 4]
    );
}

#[test]
fn older_page_ends_at_trimmed_start_without_gaps_or_duplicates() {
    let record = format!("{}\n", "x".repeat(SNAPSHOT_WINDOW_BYTES as usize / 2 - 1));
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), record.repeat(3)).unwrap();
    let width = record.len() as u64;
    let cache = RowCache::default();
    cache.insert(
        "tab",
        &epoch(),
        cursor_at(width * 2),
        &anchored_snapshot(&[0, width], width * 2),
    );
    let entry = cache.get("tab", &epoch(), "file", width * 3).unwrap();
    let extended = entry
        .resume(&epoch(), "file", width * 3, |_| {
            Some(anchored_snapshot(&[width * 2], width * 3))
        })
        .unwrap();
    let page = codeterm_plugin::jsonl_window::page_before(
        file.path(),
        extended.start_offset,
        SNAPSHOT_WINDOW_BYTES,
    )
    .unwrap();
    assert_eq!((page.start, page.end), (0, width));
    assert_eq!(extended.start_offset, width);
    assert_eq!(extended.row_record_starts, [width, width * 2]);
}

#[test]
fn sixteen_window_sized_entries_fit_existing_byte_cap() {
    let cache = RowCache::default();
    let mut full = anchored_snapshot(&[0], SNAPSHOT_WINDOW_BYTES);
    full.messages[0].content = "x".repeat(SNAPSHOT_WINDOW_BYTES as usize - 4096);
    for tab in 0..16 {
        cache.insert(
            &tab.to_string(),
            &epoch(),
            cursor_at(full.end_offset),
            &full,
        );
    }
    assert_eq!(cache.len(), 16);
    assert!(cache.charged_bytes() <= MAX_BYTES);
    for tab in 0..16 {
        assert!(cache
            .get(&tab.to_string(), &epoch(), "file", full.total)
            .is_some());
    }
}

#[test]
fn eviction_logs_each_victim_at_entry_and_byte_bounds() {
    struct Logger;
    thread_local! {
        static LINES: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    impl log::Log for Logger {
        fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
            metadata.level() == log::Level::Debug
        }
        fn log(&self, record: &log::Record<'_>) {
            if self.enabled(record.metadata()) {
                LINES.with(|lines| lines.borrow_mut().push(record.args().to_string()));
            }
        }
        fn flush(&self) {}
    }
    static LOGGER: Logger = Logger;
    log::set_logger(&LOGGER).unwrap();
    log::set_max_level(log::LevelFilter::Debug);
    let cache = RowCache::with_limits(2, usize::MAX);
    put(&cache, "a", "a");
    put(&cache, "b", "b");
    LINES.with(|lines| assert!(lines.borrow().is_empty()));
    put(&cache, "c", "c");
    let bytes = cache.charged_bytes();
    LINES.with(|lines| {
        assert_eq!(
            *lines.borrow(),
            [format!(
                "[chat_row_cache.evict] tab=a entries=2 charged_bytes={bytes}"
            )]
        )
    });
    let cache = RowCache::with_limits(16, bytes / 2);
    put(&cache, "d", "d");
    put(&cache, "e", "e");
    let bytes = cache.charged_bytes();
    LINES.with(|lines| {
        let lines = lines.borrow();
        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[1],
            format!("[chat_row_cache.evict] tab=d entries=1 charged_bytes={bytes}")
        );
    });
}

#[test]
fn extend_trims_accumulated_rows_to_snapshot_row_limit_on_record_boundaries() {
    let cache = RowCache::default();
    let initial_count = 100usize;
    let initial_messages: Vec<ChatMsg> = (0..initial_count)
        .map(|i| ChatMsg {
            id: format!("init-{i}"),
            content: format!("init-{i}"),
            ..Default::default()
        })
        .collect();
    let initial_starts: Vec<u64> = (0..initial_count).map(|i| (i as u64) * 10).collect();
    let initial_end = (initial_count as u64) * 10;
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: initial_end,
    }
    .encode()
    .unwrap();
    cache.insert(
        "tab",
        &epoch(),
        cursor,
        &SessionSnapshot {
            row_record_starts: initial_starts,
            messages: initial_messages,
            start_offset: 0,
            end_offset: initial_end,
            total: initial_end,
            bytes_read: initial_end,
            ..Default::default()
        },
    );
    let append_count = 120usize;
    let append_messages: Vec<ChatMsg> = (0..append_count)
        .map(|i| ChatMsg {
            id: format!("add-{i}"),
            content: format!("add-{i}"),
            ..Default::default()
        })
        .collect();
    let append_starts: Vec<u64> = (0..append_count)
        .map(|i| initial_end + (i as u64) * 10)
        .collect();
    let next_end = initial_end + (append_count as u64) * 10;
    let entry = cache.get("tab", &epoch(), "file", next_end).unwrap();
    let extended = entry
        .resume(&epoch(), "file", next_end, |_| {
            Some(SessionSnapshot {
                row_record_starts: append_starts.clone(),
                messages: append_messages.clone(),
                start_offset: initial_end,
                end_offset: next_end,
                total: next_end,
                bytes_read: next_end - initial_end,
                ..Default::default()
            })
        })
        .unwrap();
    assert_eq!(
        extended.messages.len(),
        super::super::snapshot_rows::SNAPSHOT_ROW_LIMIT
    );
    let dropped = initial_count + append_count - super::super::snapshot_rows::SNAPSHOT_ROW_LIMIT;
    assert_eq!(extended.start_offset, (dropped as u64) * 10);
    assert_eq!(extended.messages[0].id, format!("init-{dropped}"));
    assert_eq!(
        extended.messages.last().unwrap().id,
        format!("add-{}", append_count - 1)
    );
}

#[test]
fn extend_with_anchorless_and_non_monotonic_starts_never_regresses_start_offset() {
    let cache = RowCache::default();
    let initial_count = 100usize;
    let initial_messages: Vec<ChatMsg> = (0..initial_count)
        .map(|i| ChatMsg {
            id: format!("init-{i}"),
            content: format!("init-{i}"),
            seq: i as i64,
            ..Default::default()
        })
        .collect();
    let initial_starts: Vec<u64> = (0..initial_count).map(|i| 100 + (i as u64) * 10).collect();
    let initial_end = 100 + (initial_count as u64) * 10;
    let cursor = ResumeCursor::Bytes {
        epoch: epoch(),
        incarnation: "file".into(),
        offset: initial_end,
    }
    .encode()
    .unwrap();
    cache.insert(
        "tab",
        &epoch(),
        cursor,
        &SessionSnapshot {
            row_record_starts: initial_starts,
            messages: initial_messages,
            start_offset: 100,
            end_offset: initial_end,
            total: initial_end,
            bytes_read: initial_end - 100,
            ..Default::default()
        },
    );
    let append_count = 100usize;
    let append_messages: Vec<ChatMsg> = (0..append_count)
        .map(|i| ChatMsg {
            id: format!("add-{i}"),
            content: format!("add-{i}"),
            seq: i as i64,
            ..Default::default()
        })
        .collect();
    // Simulate trailing anchorless/regressed record_starts (e.g. falling back to initial_end or 0).
    let mut regressed_starts: Vec<u64> = (0..append_count)
        .map(|i| initial_end + (i as u64) * 10)
        .collect();
    *regressed_starts.last_mut().unwrap() = 0;
    let next_end = initial_end + (append_count as u64) * 10;
    let entry = cache.get("tab", &epoch(), "file", next_end).unwrap();
    let extended = entry
        .resume(&epoch(), "file", next_end, |_| {
            Some(SessionSnapshot {
                row_record_starts: regressed_starts.clone(),
                messages: append_messages.clone(),
                start_offset: initial_end,
                end_offset: next_end,
                total: next_end,
                bytes_read: next_end - initial_end,
                ..Default::default()
            })
        })
        .unwrap();
    assert!(extended.start_offset > 100);
    assert!(extended.row_record_starts.windows(2).all(|w| w[0] <= w[1]));
    assert_eq!(
        extended.row_record_starts.first().copied().unwrap(),
        extended.start_offset
    );
}

#[test]
fn attach_direct_snapshot_bypass_reports_cache_miss() {
    let cache = RowCache::default();
    put(&cache, "tab", "retained");
    let attached = cache
        .attach("tab", &epoch(), "file", 500, None, |_| {
            Some((ChatStartKind::Snapshot, snapshot("fresh-tail", 400, 500)))
        })
        .unwrap();
    assert_eq!(attached.kind, ChatStartKind::Snapshot);
    assert!(!attached.cache_hit);
    assert!(attached.cache_refresh);
    assert_eq!(attached.snapshot.start_offset, 400);
    assert_eq!(attached.snapshot.messages[0].content, "fresh-tail");
}

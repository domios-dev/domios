use super::*;

#[test]
fn memory_eviction_is_not_a_transcript_removal() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    for n in 0..=REREADABLE_CACHE_ROWS {
        cache.reconcile(ChatMsg {
            id: format!("row-{n}"),
            kind: "assistant".into(),
            content: "body".into(),
            ..Default::default()
        });
    }
    let changes = cache.transcript_changes(cache.counting_epoch(), 0).unwrap();
    assert_eq!(changes.len(), REREADABLE_CACHE_ROWS + 1);
    assert!(changes.iter().all(|change| change.removals.is_empty()));
    let revision = cache.revision();
    let last = cache.rows().next_back().unwrap().clone();
    cache.reconcile(last);
    assert_eq!(cache.revision(), revision);
}

fn row(id: &str, kind: &str, content: &str, timestamp: Option<&str>) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: kind.into(),
        content: content.into(),
        timestamp: timestamp.map(str::to_owned),
        ..Default::default()
    }
}

fn tool(id: &str, status: &str, result: Option<&str>, timestamp: Option<&str>) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "tool_call".into(),
        tool_id: Some(id.into()),
        tool_name: Some("Bash".into()),
        tool_status: Some(status.into()),
        tool_result: result.map(str::to_owned),
        timestamp: timestamp.map(str::to_owned),
        ..Default::default()
    }
}

fn ids(cache: &ItemCache) -> Vec<String> {
    cache.snapshot().into_iter().map(|row| row.id).collect()
}

fn assert_seq_strictly_ascending(cache: &ItemCache) {
    let rows = cache.snapshot();
    assert!(
        rows.windows(2).all(|pair| pair[0].seq < pair[1].seq),
        "seqs must be strictly ascending: {:?}",
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>()
    );
}

#[test]
fn respawn_backfill_places_newer_answers_after_surviving_live_rows_and_settles_tool() {
    let mut cache = ItemCache::default();
    let mut host_prompt = row("send-0", "user", "run command", None);
    host_prompt.runtime_source_item_id = Some("p0".into());
    cache.reconcile_live(host_prompt, 1);
    cache.reconcile_live(tool("bash-0", "running", None, None), 2);

    // Runtime crashes and respawns while provider completed bash-0 and answered two more turns.
    let gen = cache.begin_backfill();
    cache.reconcile_backfill(vec![
        row("older-0", "assistant", "before send-0", None),
        row("p0", "user", "run command", None),
        tool("bash-0", "completed", Some("exit 0"), None),
        row("a0", "assistant", "done", None),
        row("p1", "user", "follow-up", None),
        row("a1", "assistant", "follow-up answer", None),
    ]);
    cache.finish_backfill(gen, HistoryBackfill::Complete);

    assert_eq!(
        ids(&cache),
        ["older-0", "send-0", "bash-0", "a0", "p1", "a1"],
        "newer answers must land after surviving live rows, never above them"
    );
    assert_eq!(
        cache.get("bash-0").unwrap().tool_status.as_deref(),
        Some("completed")
    );
    assert_eq!(cache.last_message_id(), Some("a1"));
    assert_seq_strictly_ascending(&cache);
}

#[test]
fn respawn_backfill_inserts_missed_rows_between_surviving_live_rows_and_rotates_epoch() {
    let mut cache = ItemCache::default();
    let mut host_prompt = row("send-0", "user", "first", None);
    host_prompt.runtime_source_item_id = Some("p0".into());
    cache.reconcile_live(host_prompt, 1);
    cache.reconcile_live(row("reply-1", "assistant", "second answer", None), 2);

    let before_epoch = cache.counting_epoch().to_owned();
    cache.reconcile_backfill(vec![
        row("p0", "user", "first", None),
        row("reply-0", "assistant", "missed first answer", None),
        row("p1", "user", "missed second prompt", None),
        row("reply-1", "assistant", "second answer", None),
        row("p2", "user", "third prompt", None),
        row("reply-2", "assistant", "third answer", None),
    ]);

    assert_eq!(
        ids(&cache),
        ["send-0", "reply-0", "p1", "reply-1", "p2", "reply-2"]
    );
    assert_ne!(
        cache.counting_epoch(),
        before_epoch,
        "renumbering existing rows during middle insertion must rotate counting_epoch"
    );
    assert_seq_strictly_ascending(&cache);
}

#[test]
fn respawn_disjoint_newer_page_appends_at_tail_and_evicts_stale_live_rows() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    cache.reconcile_live(
        row("u-eve", "user", "evening", Some("2026-12-16T21:41:00Z")),
        1,
    );
    cache.reconcile_live(
        tool("bash-eve", "running", None, Some("2026-12-16T21:43:00Z")),
        2,
    );

    // Respawn reads a newer 400-row page that does not overlap the evening live rows.
    let gen = cache.begin_backfill();
    let base_ms = chrono::DateTime::parse_from_rfc3339("2026-12-17T05:13:00Z")
        .unwrap()
        .timestamp_millis();
    let newer: Vec<ChatMsg> = (0..REREADABLE_CACHE_ROWS)
        .map(|n| {
            let ts = chrono::DateTime::from_timestamp_millis(base_ms + (n as i64) * 1000)
                .unwrap()
                .to_rfc3339();
            row(&format!("m{n}"), "assistant", "morning", Some(&ts))
        })
        .collect();
    cache.reconcile_backfill(newer);
    cache.finish_backfill(gen, HistoryBackfill::Complete);

    let snap = cache.snapshot();
    assert_eq!(snap.len(), REREADABLE_CACHE_ROWS);
    assert_eq!(snap.first().unwrap().id, "m0");
    assert_eq!(
        snap.last().unwrap().id,
        format!("m{}", REREADABLE_CACHE_ROWS - 1)
    );
    assert!(
        cache.get("bash-eve").is_none(),
        "stale evening running tool must be evicted off the front, never pinned at the tail"
    );
    assert_seq_strictly_ascending(&cache);
}

#[test]
fn respawn_disjoint_newer_page_followed_by_older_page_keeps_chronological_order() {
    let mut cache = ItemCache::default();
    cache.reconcile_live(
        row("u-eve", "user", "evening", Some("2026-12-16T21:41:00Z")),
        1,
    );
    cache.reconcile_live(
        tool("bash-eve", "running", None, Some("2026-12-16T21:43:00Z")),
        2,
    );

    let gen = cache.begin_backfill();
    // Page 1 (newest): strictly newer than surviving evening rows.
    cache.reconcile_backfill(vec![
        row("u-morn", "user", "morning", Some("2026-12-17T05:13:00Z")),
        row(
            "a-morn",
            "assistant",
            "morning reply",
            Some("2026-12-17T05:14:00Z"),
        ),
    ]);
    // Page 2 (older): bridges evening to morning.
    cache.reconcile_backfill(vec![
        row("u-eve", "user", "evening", Some("2026-12-16T21:41:00Z")),
        tool(
            "bash-eve",
            "completed",
            Some("ok"),
            Some("2026-12-16T21:43:25Z"),
        ),
        row(
            "a-eve",
            "assistant",
            "evening reply",
            Some("2026-12-16T21:44:00Z"),
        ),
        row("u-mid", "user", "midnight", Some("2026-12-17T02:00:00Z")),
        row(
            "a-mid",
            "assistant",
            "midnight reply",
            Some("2026-12-17T02:01:00Z"),
        ),
    ]);
    cache.finish_backfill(gen, HistoryBackfill::Complete);

    assert_eq!(
        ids(&cache),
        ["u-eve", "bash-eve", "a-eve", "u-mid", "a-mid", "u-morn", "a-morn"]
    );
    assert_eq!(
        cache.get("bash-eve").unwrap().tool_status.as_deref(),
        Some("completed")
    );
    assert_seq_strictly_ascending(&cache);
}

use super::*;

fn row(id: &str, kind: &str, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: kind.into(),
        content: content.into(),
        ..Default::default()
    }
}

fn tool(id: &str, status: &str) -> ChatMsg {
    ChatMsg {
        tool_id: Some(id.into()),
        tool_status: Some(status.into()),
        ..row(id, "tool_call", "")
    }
}

fn cache(rows: Vec<ChatMsg>) -> ItemCache {
    let mut cache = ItemCache::default();
    for row in rows {
        cache.reconcile_live(row, 1);
    }
    cache
}

fn ids(cache: &ItemCache) -> Vec<&str> {
    cache.rows().map(|row| row.id.as_str()).collect()
}

fn assert_increasing(cache: &ItemCache) {
    let seqs: Vec<_> = cache.rows().map(|row| row.seq).collect();
    assert!(seqs.windows(2).all(|pair| pair[0] < pair[1]), "{seqs:?}");
    for id in ids(cache) {
        assert_eq!(cache.get(id).unwrap().id, id);
    }
}

#[test]
fn missed_rows_land_between_the_floor_and_rows_published_after_it() {
    let mut cache = cache(vec![row("a", "assistant", "a"), row("b", "assistant", "b")]);
    let floor = cache.newest_seq();
    cache.reconcile_live(row("e", "assistant", "e"), 2);
    let page = ["a", "b", "c", "d", "e", "f"].map(|id| row(id, "assistant", id));
    assert!(cache.reaches(&page, floor));
    let shown = cache.land_missed(page.to_vec(), floor, false, 3);
    assert_eq!(ids(&cache), ["a", "b", "c", "d", "e", "f"]);
    assert_increasing(&cache);
    let shown: Vec<_> = shown
        .iter()
        .map(|shown| (shown.row.id.as_str(), shown.landed))
        .collect();
    assert_eq!(shown, [("c", true), ("d", true), ("e", false), ("f", true)]);
}

#[test]
fn rows_older_than_the_floor_are_never_added() {
    let mut cache = cache(vec![row("b", "assistant", "b")]);
    let floor = cache.newest_seq();
    let page = vec![row("a", "assistant", "a"), row("b", "assistant", "b")];
    assert!(cache.land_missed(page, floor, false, 2).is_empty());
    assert_eq!(ids(&cache), ["b"]);
}

#[test]
fn a_page_that_stops_above_the_floor_is_reported_and_still_lands_in_order() {
    let mut cache = cache(vec![row("a", "assistant", "a")]);
    let floor = cache.newest_seq();
    cache.reconcile_live(row("z", "assistant", "z"), 2);
    let page = vec![row("y", "assistant", "y")];
    assert!(!cache.reaches(&page, floor));
    cache.land_missed(page, floor, false, 3);
    assert_eq!(ids(&cache), ["a", "y", "z"]);
    assert_increasing(&cache);
}

#[test]
fn a_known_row_changes_only_when_history_holds_more() {
    let mut cache = cache(vec![
        tool("done", "completed"),
        tool("open", "running"),
        row("text", "assistant", "partial answer"),
    ]);
    let floor = cache.newest_seq();
    assert!(cache.misses_running_tool(&[row("text", "assistant", "")], floor));
    let page = vec![
        tool("done", "running"),
        tool("open", "completed"),
        row("text", "assistant", "partial"),
    ];
    assert!(!cache.misses_running_tool(&page, floor));
    cache.land_missed(page, floor, false, 9);
    let status = |id: &str| cache.get(id).unwrap().tool_status.clone().unwrap();
    assert_eq!(
        (status("done"), status("open")),
        ("completed".into(), "completed".into())
    );
    assert_eq!(cache.get("text").unwrap().content, "partial answer");
    cache.land_missed(
        vec![row("text", "assistant", "partial answer, finished")],
        floor,
        false,
        10,
    );
    assert_eq!(
        cache.get("text").unwrap().content,
        "partial answer, finished"
    );
}

#[test]
fn an_unproven_own_send_is_not_shown_a_second_time() {
    let mut cache = cache(vec![row("a", "assistant", "a")]);
    let floor = cache.newest_seq();
    let page = vec![
        row("a", "assistant", "a"),
        row("echo", "user", "sent"),
        row("b", "assistant", "b"),
    ];
    cache.land_missed(page, floor, true, 2);
    assert_eq!(ids(&cache), ["a", "b"]);
}

#[test]
fn a_bounded_cache_stays_bounded_and_keeps_the_newest_rows() {
    let mut cache = cache(vec![row("first", "assistant", "first")]);
    cache.bound_rereadable();
    let floor = cache.newest_seq();
    let page = (0..REREADABLE_CACHE_ROWS + 50)
        .map(|index| row(&format!("m{index}"), "assistant", "x"))
        .collect();
    cache.land_missed(page, floor, false, 2);
    assert_eq!(cache.retained().0, REREADABLE_CACHE_ROWS);
    assert_eq!(
        *ids(&cache).last().unwrap(),
        format!("m{}", REREADABLE_CACHE_ROWS + 49)
    );
    assert_increasing(&cache);
}

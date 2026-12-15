use super::*;

fn tool(id: &str, status: &str, result: Option<&str>) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "tool_call".into(),
        tool_id: Some(id.into()),
        tool_status: Some(status.into()),
        tool_result: result.map(Into::into),
        ..Default::default()
    }
}

fn fill(cache: &mut ItemCache, rows: usize) {
    for index in 0..rows {
        cache.show_live(tool(&format!("later-{index}"), "completed", None), 5);
    }
}

#[test]
fn an_unchanged_row_is_shown_once_and_is_not_archived_again() {
    let mut cache = ItemCache::default();
    cache.track_archive();
    let done = tool("call", "completed", Some("output"));
    assert!(cache.show_live(done.clone(), 1).is_some());
    assert_eq!(cache.take_archive_rows().len(), 1);
    assert!(cache.show_live(done, 900).is_none());
    assert!(cache.take_archive_rows().is_empty());
    let changed = cache.show_live(tool("call", "completed", Some("more output")), 901);
    assert_eq!(changed.unwrap().tool_result.as_deref(), Some("more output"));
    assert_eq!(cache.take_archive_rows().len(), 1);
}

#[test]
fn a_row_that_left_the_cache_keeps_its_place_and_is_never_added_again() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    let first = cache.show_live(tool("done", "completed", Some("output")), 1);
    cache.show_live(tool("open", "running", None), 2);
    fill(&mut cache, REREADABLE_CACHE_ROWS);
    assert!(cache.get("done").is_none() && cache.get("open").is_none());
    let newest = cache.newest_seq();

    let repeat = tool("done", "completed", Some("output"));
    assert!(cache.show_live(repeat, 9).is_none());
    let late = cache.show_live(tool("open", "completed", Some("late")), 9);
    assert_eq!(late.unwrap().seq, first.unwrap().seq + 1);
    assert_eq!(cache.newest_seq(), newest);
    assert!(cache.get("open").is_none());
    let repeat = tool("open", "completed", Some("late"));
    assert!(cache.show_live(repeat, 10).is_none());
}

#[test]
fn only_a_finished_plain_tool_refuses_to_run_again() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    let start = tool("call", "running", None);
    assert!(!cache.reopens(&start));
    for (status, refused) in [
        ("running", false),
        ("interrupted", false),
        ("completed", true),
        ("failed", true),
        ("abandoned", true),
    ] {
        cache.show_live(tool("call", status, None), 1);
        assert_eq!(cache.reopens(&start), refused, "{status}");
    }
    let mut agent = tool("agent", "completed", None);
    agent.tool_kind = Some("agent".into());
    cache.show_live(agent, 1);
    assert!(!cache.reopens(&tool("agent", "running", None)));
    fill(&mut cache, REREADABLE_CACHE_ROWS);
    assert!(cache.reopens(&start));
    assert!(!cache.reopens(&tool("agent", "running", None)));
}

#[test]
fn remembered_identities_stay_bounded() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    fill(&mut cache, EVICTED_IDENTITIES + REREADABLE_CACHE_ROWS + 50);
    assert_eq!(cache.evicted.known.len(), EVICTED_IDENTITIES);
    assert_eq!(cache.evicted.order.len(), EVICTED_IDENTITIES);
}

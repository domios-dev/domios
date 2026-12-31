use super::*;

#[test]
fn oversized_text_rows_never_enter_the_append_tracker() {
    let mut tracker = RowAppendTracker::default();
    let mut row = assistant(&"x".repeat(16 * 1024 * 1024), 7);
    for index in 0..ROWS_PER_STREAM {
        row.id = format!("large-{index}");
        assert!(tracker.track(&mut row).is_none());
        assert_eq!(row.content.len(), 16 * 1024 * 1024);
        assert_eq!(row.seq, 7);
        assert!(tracker.rows.is_empty());
        assert_eq!(tracker.bytes, 0);
    }
    row.content.clear();
    row.tool_result = Some("x".repeat(MAX_TRACKED_TEXT_BYTES + 1));
    assert!(tracker.track(&mut row).is_none());
    assert_eq!(tracker.bytes, 0);
}

#[test]
fn append_tracking_evicts_oldest_rows_by_bytes_and_retains_exact_bases() {
    let mut tracker = RowAppendTracker::default();
    for index in 0..8 {
        let mut row = assistant(&"x".repeat(600 * 1024), 7);
        row.id = format!("row-{index}");
        assert!(tracker.track(&mut row).is_none());
        assert!(tracker.bytes <= MAX_TRACKED_BYTES);
    }
    assert!(tracker.rows.len() < ROWS_PER_STREAM);
    assert!(!tracker.rows.iter().any(|sent| sent.shape.id == "row-0"));
    let mut newest = assistant(&format!("{}suffix", "x".repeat(600 * 1024)), 7);
    newest.id = "row-7".into();
    let append = tracker.track(&mut newest).unwrap();
    assert_eq!(append.append, "suffix");
    assert_eq!(append.base_len, 600 * 1024);
    assert!(tracker.bytes <= MAX_TRACKED_BYTES);
    let ids: Vec<_> = tracker
        .rows
        .iter()
        .map(|sent| sent.shape.id.clone())
        .collect();
    for id in ids {
        tracker.remove(&id);
    }
    assert!(tracker.rows.is_empty());
    assert_eq!(tracker.bytes, 0);
}

#[test]
fn oversized_shape_is_refused_before_any_tracker_body_clone() {
    let mut tracker = RowAppendTracker::default();
    let mut row = assistant("small", 7);
    row.tool_input = Some(serde_json::Value::String("x".repeat(5 * 1024 * 1024)));
    assert!(tracker.track(&mut row).is_none());
    assert_eq!(row.content, "small");
    assert_eq!(
        row.tool_input.as_ref().unwrap().as_str().unwrap().len(),
        5 * 1024 * 1024
    );
    assert!(tracker.rows.is_empty());
    assert_eq!(tracker.bytes, 0);
}

fn assistant(content: &str, seq: i64) -> ChatMsg {
    ChatMsg {
        id: "item".into(),
        kind: "assistant".into(),
        content: content.into(),
        seq,
        ..Default::default()
    }
}

fn tool(result: &str, seq: i64) -> ChatMsg {
    ChatMsg {
        id: "tool".into(),
        kind: "tool_call".into(),
        tool_status: Some("running".into()),
        tool_result: Some(result.into()),
        seq,
        ..Default::default()
    }
}

#[test]
fn live_row_hash_matches_the_shared_vectors() {
    for (text, expected) in [
        ("", "811c9dc57f4a7c15"),
        ("a", "e40c292c8c3ff849"),
        ("hello", "4f9f2cabd85e6832"),
        ("hello world", "d58b3fa76a662fed"),
        ("雪🙂", "b7b6012641746c94"),
    ] {
        assert_eq!(LiveRowHash::of(text).hex(), expected, "{text:?}");
    }
    assert_eq!(
        LiveRowHash::of("hello").extend(" world"),
        LiveRowHash::of("hello world")
    );
}

#[test]
fn a_growing_row_is_full_once_then_appends_with_its_exact_base() {
    let mut tracker = RowAppendTracker::default();
    let mut first = assistant("hello", 1);
    assert_eq!(tracker.track(&mut first), None);
    assert_eq!(first, assistant("hello", 1), "tracking restores the row");

    let mut second = assistant("hello 雪🙂", 2);
    let append = tracker.track(&mut second).expect("growth is an append");
    assert_eq!(
        append,
        ChatRowAppend {
            id: "item".into(),
            seq: 2,
            field: ChatRowAppendField::Content,
            base_len: 5,
            base_hash: LiveRowHash::of("hello").hex(),
            append: " 雪🙂".into(),
        }
    );
    let third = tracker
        .track(&mut assistant("hello 雪🙂!", 3))
        .expect("append");
    assert_eq!(third.base_len, 9, "UTF-16 units of the previous emission");
    assert_eq!(third.base_hash, LiveRowHash::of("hello 雪🙂").hex());
    assert_eq!(third.append, "!");
    let same = tracker
        .track(&mut assistant("hello 雪🙂!", 4))
        .expect("unchanged");
    assert_eq!((same.base_len, same.append.as_str()), (10, ""));
}

#[test]
fn any_change_besides_growth_goes_out_in_full() {
    let mut tracker = RowAppendTracker::default();
    assert_eq!(tracker.track(&mut assistant("draft", 1)), None);
    assert_eq!(tracker.track(&mut assistant("rewritten", 2)), None);
    let mut stamped = assistant("rewritten more", 3);
    stamped.timestamp = Some("2026-01-01T00:00:00Z".into());
    assert_eq!(tracker.track(&mut stamped), None, "a shape change is full");
    let mut user = ChatMsg {
        kind: "user".into(),
        ..assistant("hi", 4)
    };
    assert_eq!(tracker.track(&mut user), None);
    user.content.push_str(" there");
    assert_eq!(tracker.track(&mut user), None, "user rows are always full");
}

#[test]
fn a_running_tool_result_appends_but_two_growing_fields_do_not() {
    let mut tracker = RowAppendTracker::default();
    assert_eq!(tracker.track(&mut tool("line 1", 1)), None);
    let append = tracker
        .track(&mut tool("line 1\nline 2", 2))
        .expect("append");
    assert_eq!(append.field, ChatRowAppendField::ToolResult);
    assert_eq!((append.base_len, append.append.as_str()), (6, "\nline 2"));
    let mut both = tool("line 1\nline 2\nline 3", 3);
    both.content = "summary".into();
    assert_eq!(tracker.track(&mut both), None);
    let mut finished = tool("line 1\nline 2\nline 3", 4);
    finished.content = "summary".into();
    finished.tool_status = Some("completed".into());
    assert_eq!(tracker.track(&mut finished), None, "completion is full");
}

#[test]
fn removed_evicted_and_reset_rows_restart_in_full() {
    let mut tracker = RowAppendTracker::default();
    assert_eq!(tracker.track(&mut assistant("a", 1)), None);
    tracker.remove("item");
    assert_eq!(tracker.track(&mut assistant("ab", 2)), None);

    for ordinal in 0..ROWS_PER_STREAM {
        let mut other = ChatMsg {
            id: format!("other-{ordinal}"),
            ..assistant("x", 3 + ordinal as i64)
        };
        tracker.track(&mut other);
    }
    assert_eq!(tracker.track(&mut assistant("abc", 20)), None, "evicted");

    let mut fresh = RowAppendTracker::default();
    assert_eq!(fresh.track(&mut assistant("abcd", 21)), None);
    assert!(fresh.track(&mut assistant("abcde", 22)).is_some());
}

use super::*;
use crate::ports::host::UiEvents;
use serde_json::Value;

#[derive(Default)]
struct Events(Mutex<Vec<Value>>);

impl UiEvents for Events {
    fn emit(&self, _: &str, payload: Value) {
        self.0.lock().push(payload);
    }

    fn emit_to(&self, _: &str, event: &str, payload: Value) {
        self.emit(event, payload);
    }
}

fn stream(tab: &str) -> Stream {
    Stream::new(tab, Some("thread"), Some("nonce"))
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
    let tab = "append-growth";
    let mut first = assistant("hello", 1);
    assert_eq!(track(stream(tab), &mut first), None);
    assert_eq!(first, assistant("hello", 1), "tracking restores the row");

    let mut second = assistant("hello 雪🙂", 2);
    let append = track(stream(tab), &mut second).expect("growth is an append");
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
    let third = track(stream(tab), &mut assistant("hello 雪🙂!", 3)).expect("append");
    assert_eq!(third.base_len, 9, "UTF-16 units of the previous emission");
    assert_eq!(third.base_hash, LiveRowHash::of("hello 雪🙂").hex());
    assert_eq!(third.append, "!");
    let same = track(stream(tab), &mut assistant("hello 雪🙂!", 4)).expect("unchanged");
    assert_eq!((same.base_len, same.append.as_str()), (10, ""));
}

#[test]
fn any_change_besides_growth_goes_out_in_full() {
    let tab = "append-full";
    assert_eq!(track(stream(tab), &mut assistant("draft", 1)), None);
    assert_eq!(track(stream(tab), &mut assistant("rewritten", 2)), None);
    let mut stamped = assistant("rewritten more", 3);
    stamped.timestamp = Some("2026-01-01T00:00:00Z".into());
    assert_eq!(
        track(stream(tab), &mut stamped),
        None,
        "a shape change is full"
    );
    let mut user = ChatMsg {
        kind: "user".into(),
        ..assistant("hi", 4)
    };
    assert_eq!(track(stream(tab), &mut user), None);
    user.content.push_str(" there");
    assert_eq!(
        track(stream(tab), &mut user),
        None,
        "user rows are always full"
    );
}

#[test]
fn a_running_tool_result_appends_but_two_growing_fields_do_not() {
    let tab = "append-tool";
    assert_eq!(track(stream(tab), &mut tool("line 1", 1)), None);
    let append = track(stream(tab), &mut tool("line 1\nline 2", 2)).expect("append");
    assert_eq!(append.field, ChatRowAppendField::ToolResult);
    assert_eq!((append.base_len, append.append.as_str()), (6, "\nline 2"));
    let mut both = tool("line 1\nline 2\nline 3", 3);
    both.content = "summary".into();
    assert_eq!(track(stream(tab), &mut both), None);
    let mut finished = tool("line 1\nline 2\nline 3", 4);
    finished.content = "summary".into();
    finished.tool_status = Some("completed".into());
    assert_eq!(
        track(stream(tab), &mut finished),
        None,
        "completion is full"
    );
}

#[test]
fn forgotten_evicted_and_rebound_rows_restart_in_full() {
    let tab = "append-reset";
    assert_eq!(track(stream(tab), &mut assistant("a", 1)), None);
    forget(&stream(tab), |id| id == "item");
    assert_eq!(track(stream(tab), &mut assistant("ab", 2)), None);

    for ordinal in 0..ROWS_PER_STREAM {
        let mut other = ChatMsg {
            id: format!("other-{ordinal}"),
            ..assistant("x", 3 + ordinal as i64)
        };
        track(stream(tab), &mut other);
    }
    assert_eq!(
        track(stream(tab), &mut assistant("abc", 20)),
        None,
        "evicted"
    );

    let rebound = Stream::new(tab, Some("thread"), Some("next"));
    assert_eq!(track(rebound.clone(), &mut assistant("abcd", 21)), None);
    assert!(track(rebound, &mut assistant("abcde", 22)).is_some());
    assert_eq!(
        track(stream(tab), &mut assistant("abcdef", 23)),
        None,
        "old binding dropped"
    );
    clear_tab(tab);
    assert_eq!(track(stream(tab), &mut assistant("abcdefg", 24)), None);
}

#[test]
fn a_snapshot_makes_the_next_live_row_full() {
    let tab = "append-snapshot";
    assert_eq!(track(stream(tab), &mut assistant("a", 1)), None);
    assert!(track(stream(tab), &mut assistant("ab", 2)).is_some());
    super::super::seed_snapshot(tab, Some("thread"), Some("nonce"), &[assistant("a", 1)]);
    assert_eq!(track(stream(tab), &mut assistant("abc", 3)), None);
    assert!(track(stream(tab), &mut assistant("abcd", 4)).is_some());
}

#[test]
fn live_runtime_events_carry_one_full_row_then_appends_only() {
    let tab = "append-emit";
    let ui = Events::default();
    for content in ["Hel", "Hello", "Hello!"] {
        super::super::emit_live_runtime_chat_msg(
            &ui,
            tab,
            &assistant(content, 0),
            None,
            Some("thread"),
            Some("nonce"),
            None,
        );
    }
    let events = ui.0.lock();
    assert_eq!(events[0]["messages"][0]["content"], "Hel");
    assert!(events[0].get("appends").is_none());
    let seq = events[0]["messages"][0]["seq"].as_i64().unwrap();
    for (event, (base_len, append)) in events[1..].iter().zip([(3, "lo"), (5, "!")]) {
        assert_eq!(event["messages"], serde_json::json!([]));
        assert_eq!(event["appends"][0]["field"], "content");
        assert_eq!(event["appends"][0]["base_len"], base_len);
        assert_eq!(event["appends"][0]["append"], append);
    }
    assert_eq!(events[2]["appends"][0]["seq"].as_i64(), Some(seq + 2));
    drop(events);
    let ui = Events::default();
    super::super::emit_chat_msgs(
        &ui,
        tab,
        &[assistant("Hello!", 0)],
        None,
        Some("thread"),
        Some("nonce"),
    );
    super::super::emit_live_runtime_chat_msg(
        &ui,
        tab,
        &assistant("Hello!!", 0),
        None,
        Some("thread"),
        Some("nonce"),
        None,
    );
    assert_eq!(
        ui.0.lock()[1]["messages"][0]["content"],
        "Hello!!",
        "generic full emit resets"
    );
}

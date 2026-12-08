use std::cell::Cell;

use serde_json::json;

use super::{ScreenMemo, CAPACITY};

#[test]
fn same_screen_reuses_the_parse_and_changed_screen_parses_again() {
    let memo = ScreenMemo::default();
    let calls = Cell::new(0);
    let parse = |screen: &str| {
        memo.get_or_compute("parsePrompt", screen, || {
            calls.set(calls.get() + 1);
            Some(json!({ "question": screen }))
        })
    };
    assert_eq!(parse("a"), Some(json!({ "question": "a" })));
    assert_eq!(parse("a"), Some(json!({ "question": "a" })));
    assert_eq!(calls.get(), 1);
    assert_eq!(parse("b"), Some(json!({ "question": "b" })));
    assert_eq!(calls.get(), 2);
}

#[test]
fn methods_are_keyed_separately_and_failures_are_not_memoized() {
    let memo = ScreenMemo::default();
    let calls = Cell::new(0);
    let failed = memo.get_or_compute("parsePrompt", "s", || {
        calls.set(calls.get() + 1);
        None
    });
    assert_eq!(failed, None);
    let parsed = memo.get_or_compute("parsePrompt", "s", || {
        calls.set(calls.get() + 1);
        Some(json!(null))
    });
    assert_eq!(parsed, Some(json!(null)));
    let trust = memo.get_or_compute("parseDirectoryTrustPrompt", "s", || {
        calls.set(calls.get() + 1);
        Some(json!(1))
    });
    assert_eq!(trust, Some(json!(1)));
    assert_eq!(calls.get(), 3);
}

#[test]
fn a_concurrent_miss_on_the_same_screen_stores_one_entry() {
    let memo = ScreenMemo::default();
    let result = memo.get_or_compute("parsePrompt", "s", || {
        memo.get_or_compute("parsePrompt", "s", || Some(json!(1)))
    });
    assert_eq!(result, Some(json!(1)));
    assert_eq!(memo.entries.lock().len(), 1);
}

#[test]
fn memo_stays_bounded_and_keeps_recently_used_screens() {
    let memo = ScreenMemo::default();
    memo.get_or_compute("parsePrompt", "kept", || Some(json!(0)));
    for index in 0..CAPACITY * 2 {
        memo.get_or_compute("parsePrompt", "kept", || panic!("kept screen evicted"));
        memo.get_or_compute("parsePrompt", &index.to_string(), || Some(json!(index)));
    }
    assert_eq!(memo.entries.lock().len(), CAPACITY);
}

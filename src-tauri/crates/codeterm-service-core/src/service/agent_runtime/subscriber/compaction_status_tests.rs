use super::*;
use crate::service::agent_runtime::model::ItemCache;

#[test]
fn displaced_operation_and_late_completion_keep_the_new_owner_running() {
    let mut book = Book::default();
    let clock = Instant::now();
    let mut cache = ItemCache::default();
    for row in book.begin(1, 1, Some("turn-a".into()), Some("request-a"), 1_000, clock) {
        cache.reconcile_live(row, 1_000);
    }
    for row in book.native_started(1, "native-a", Some("turn-a".into()), 1_001, clock) {
        cache.reconcile_live(row, 1_001);
    }
    assert!(book
        .expire(1, clock + Duration::from_secs(196), 197_000)
        .is_empty());
    for row in book.begin(
        1,
        2,
        Some("turn-b".into()),
        Some("request-b"),
        198_000,
        clock + Duration::from_secs(197),
    ) {
        cache.reconcile_live(row, 198_000);
    }
    let b = book.current.as_ref().unwrap().row_id.clone();
    assert_eq!(book.settled.len(), 1);
    assert_eq!(book.settled[0].phase, Phase::Unknown);
    assert!(book.complete(1, "unidentified-late-a", 199_000).is_empty());
    let completed = book.complete(1, "native-a", 200_000);
    assert_eq!(completed.len(), 1);
    assert_eq!(
        completed[0].tool_input.as_ref().unwrap()["operationId"],
        "request-a"
    );
    for row in completed {
        cache.reconcile_live(row, 200_000);
    }
    assert_eq!(book.current.as_ref().unwrap().row_id, b);
    assert_eq!(book.current.as_ref().unwrap().phase, Phase::Running);
    assert_eq!(cache.snapshot().len(), 2);
    assert_eq!(
        cache
            .snapshot()
            .iter()
            .filter(|row| row.tool_input.as_ref().unwrap()["state"] == "running")
            .count(),
        1
    );
    assert!(book
        .settle_generation(1, Some(1), Phase::Failed, 201_000)
        .is_empty());
    for generation in 3..10 {
        book.begin(
            1,
            generation,
            None,
            Some("bounded"),
            202_000 + generation,
            clock,
        );
    }
    assert_eq!(book.settled.len(), SETTLED_LIMIT);
    assert!(book.complete(1, "still-unidentified", 203_000).is_empty());
}

#[test]
fn single_running_unidentified_completion_and_injected_long_deadline_are_honest() {
    let mut book = Book::default();
    let clock = Instant::now();
    book.begin(1, 1, None, Some("only"), 1_000, clock);
    assert!(book
        .expire(1, clock + Duration::from_secs(899), 900_000)
        .is_empty());
    let completed = book.complete(1, "provider-boundary", 901_000);
    assert_eq!(completed.len(), 1);
    assert_eq!(
        completed[0].tool_input.as_ref().unwrap()["state"],
        "completed"
    );
    assert_eq!(
        completed[0].tool_input.as_ref().unwrap()["completionId"],
        "provider-boundary"
    );
    assert!(book.expire(1, clock + LONG_WAIT, 901_000).is_empty());
    book.begin(1, 2, None, Some("next"), 902_000, clock);
    assert!(book.complete(1, "provider-boundary", 902_001).is_empty());
    let unknown = book.expire(1, clock + LONG_WAIT, 1_802_000);
    assert_eq!(unknown.len(), 1);
    assert_eq!(
        unknown[0].content,
        "Not confirmed that the conversation was compacted"
    );
    book.begin(1, 3, None, Some("after-unknown"), 1_803_000, clock);
    assert!(book.complete(1, "ambiguous", 1_804_000).is_empty());
}

use super::*;

fn row(text: &str) -> ChatMsg {
    ChatMsg {
        id: "answer".into(),
        seq: 7,
        kind: "assistant".into(),
        content: text.into(),
        ..Default::default()
    }
}

#[test]
fn changes_replay_by_revision_and_appends_keep_the_row_order() {
    let mut log = HostChangeLog::default();
    log.upsert("epoch", 1, &mut row("hello"));
    log.upsert("epoch", 2, &mut row("hello world"));
    let changes = log.since("epoch", 0, 2).unwrap();
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0].upserts[0].seq, 7);
    assert!(changes[1].upserts.is_empty());
    assert_eq!(changes[1].appends[0].seq, 7);
    assert_eq!(changes[1].appends[0].append, " world");
    log.remove("epoch", 3, "answer");
    assert_eq!(log.since("epoch", 2, 3).unwrap()[0].removals, ["answer"]);
    assert!(log.since("epoch", 4, 3).is_none());
    assert!(log.since("other-epoch", 0, 3).is_none());
}

#[test]
fn missing_or_evicted_revisions_require_a_new_page() {
    let mut log = HostChangeLog::default();
    for revision in 1..=MAX_CHANGES as u64 + 1 {
        log.remove("epoch", revision, "row");
    }
    assert!(log.since("epoch", 0, MAX_CHANGES as u64 + 1).is_none());
    assert_eq!(
        log.since("epoch", 1, MAX_CHANGES as u64 + 1).unwrap().len(),
        MAX_CHANGES
    );
    log.remove("epoch", MAX_CHANGES as u64 + 3, "row");
    assert!(log
        .since("epoch", MAX_CHANGES as u64 + 1, MAX_CHANGES as u64 + 3)
        .is_none());
    log.upsert("new-epoch", 1, &mut row("fresh"));
    assert!(log.since("epoch", MAX_CHANGES as u64 + 3, 1).is_none());
    assert_eq!(log.since("new-epoch", 0, 1).unwrap().len(), 1);
}

#[test]
fn memory_eviction_is_not_a_transcript_removal() {
    use crate::service::agent_runtime::model::{ItemCache, REREADABLE_CACHE_ROWS};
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
    assert_eq!(
        changes.len(),
        REREADABLE_CACHE_ROWS + 1
    );
    assert!(changes.iter().all(|change| change.removals.is_empty()));
    let revision = cache.revision();
    let last = cache.rows().next_back().unwrap().clone();
    cache.reconcile(last);
    assert_eq!(cache.revision(), revision);
}

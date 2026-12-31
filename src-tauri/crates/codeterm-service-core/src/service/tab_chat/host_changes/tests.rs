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
fn the_newest_oversized_row_is_replayable_without_an_attach_gap() {
    let mut log = HostChangeLog::default();
    let mut large = row("");
    large.kind = "image".into();
    large.image_data = Some("A".repeat(5 * 1024 * 1024));
    log.upsert("epoch", 1, &mut large);
    let changes = log.since("epoch", 0, 1).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].upserts[0], large);
    assert!(changes[0].appends.is_empty());
    assert_eq!(log.changes.len(), 1);
    assert!(log.bytes > MAX_BYTES);
    log.remove("epoch", 2, "unrelated");
    assert!(log.since("epoch", 0, 2).is_none());
    assert_eq!(log.since("epoch", 1, 2).unwrap()[0].removals, ["unrelated"]);
    assert!(log.bytes <= MAX_BYTES);
}

#[test]
fn a_body_above_the_accepted_limit_replays_its_placeholder_at_the_same_position() {
    let mut log = HostChangeLog::default();
    let mut large = row("");
    large.kind = "image".into();
    large.image_data = Some("A".repeat(20 * 1024 * 1024));
    super::super::host_page_edge::project_accepted_row(&mut large).unwrap();
    log.upsert("epoch", 1, &mut large);
    let changes = log.since("epoch", 0, 1).unwrap();
    assert_eq!(changes[0].upserts[0].id, "answer");
    assert_eq!(changes[0].upserts[0].seq, 7);
    assert!(changes[0].upserts[0]
        .image_data
        .as_ref()
        .unwrap()
        .starts_with("[image omitted:"));
    assert_eq!(changes[0].upserts[0], large);
    assert!(log.bytes <= MAX_BYTES);
}

use super::*;

fn row(id: &str, seq: i64) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: "user".into(),
        ..Default::default()
    }
}

#[test]
fn historical_reconciliation_journals_off_page_rows_without_writing_the_epoch_log() {
    let mut cache = ItemCache::default();
    cache.track_epoch_archive();
    let epoch = cache.counting_epoch().to_owned();
    let revision = cache.revision();
    let old = row("visit:first-A:call", -(1_i64 << 40) - 1);
    cache
        .publish_history_changes(
            &[old.clone()],
            &["visit:first-A:result".into()],
            -(1_i64 << 53) + 1..-(1_i64 << 40),
        )
        .unwrap();
    assert!(cache.get(&old.id).is_none());
    assert!(cache.take_archive_rows().is_empty());
    let changes = cache.transcript_changes(&epoch, revision).unwrap();
    assert_eq!(changes[0].removals, ["visit:first-A:result"]);
    assert_eq!(changes[1].upserts, [old]);
}

#[test]
fn history_preflight_rejects_current_ids_and_prefix_ranges_before_any_revision() {
    let mut cache = ItemCache::default();
    let live = cache.show_live(row("current", 0), 1).unwrap();
    let revision = cache.revision();
    let range = -(1_i64 << 53) + 1..-(1_i64 << 40);
    assert!(cache
        .publish_history_changes(&[row("current", range.end - 1)], &[], range.clone())
        .is_err());
    assert!(cache
        .publish_history_changes(&[], &[live.id], range.clone())
        .is_err());
    assert!(cache
        .publish_history_changes(&[row("foreign-prefix", -1)], &[], range)
        .is_err());
    assert_eq!(cache.revision(), revision);
}

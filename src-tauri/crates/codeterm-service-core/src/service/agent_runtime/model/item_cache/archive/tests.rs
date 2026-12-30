use super::*;

fn row(id: &str, seq: i64, kind: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: kind.into(),
        ..Default::default()
    }
}

#[test]
fn prefix_seed_preserves_live_rows_and_never_moves_the_live_floor_below_zero() {
    let mut cache = ItemCache::default();
    cache.track_epoch_archive();
    let live = cache.show_live(row("live", 0, "user"), 1).unwrap();
    cache
        .seed_prefix(vec![row("old", -2, "user"), row("live", -1, "user")])
        .unwrap();
    assert_eq!(cache.get("live").unwrap().seq, live.seq);
    assert_eq!(cache.get("old").unwrap().seq, -2);
    let next = cache.show_live(row("next", 0, "assistant"), 2).unwrap();
    assert_eq!(next.seq, 1);
    let archived = cache.take_archive_rows();
    assert_eq!(
        archived
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["live", "next"]
    );
    let mut empty = ItemCache::default();
    empty.seed_prefix(vec![row("prefix", -1, "user")]).unwrap();
    assert_eq!(empty.show_live(row("first", 0, "user"), 1).unwrap().seq, 0);
}

#[test]
fn prefix_completion_and_orphan_removal_use_the_same_revision_without_live_log_insertion() {
    let mut cache = ItemCache::default();
    cache.track_epoch_archive();
    let mut call = row("call", -3, "tool_call");
    call.tool_id = Some("exact".into());
    call.tool_status = Some("running".into());
    cache
        .seed_prefix(vec![call.clone(), row("orphan", -2, "tool_result")])
        .unwrap();
    let epoch = cache.counting_epoch().to_owned();
    let before = cache.revision();
    call.tool_status = Some("completed".into());
    call.tool_result = Some("opaque result".into());
    cache
        .publish_prefix_changes(&[call], &["orphan".into()])
        .unwrap();
    assert!(cache.get("orphan").is_none());
    assert_eq!(
        cache.get("call").unwrap().tool_result.as_deref(),
        Some("opaque result")
    );
    let off_page = row("off-page", -4, "tool_call");
    cache.publish_prefix_changes(&[off_page], &[]).unwrap();
    assert!(cache.get("off-page").is_none());
    let changes = cache.transcript_changes(&epoch, before).unwrap();
    assert!(changes.iter().any(|change| change.removals == ["orphan"]));
    assert!(changes
        .iter()
        .flat_map(|change| &change.upserts)
        .any(|row| row.id == "off-page" && row.seq == -4));
    assert!(cache.take_archive_rows().is_empty());
}

use super::*;

fn row(id: &str, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "user".into(),
        content: content.into(),
        ..Default::default()
    }
}

#[test]
fn epoch_log_keeps_only_post_seed_rows_at_their_exact_cache_identity_and_sequence() {
    let root = tempfile::tempdir().unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    cache
        .lock()
        .restore_transcript(vec![row("provider-prefix", "opaque prefix")]);
    let mut writer = io.archive.lock();
    let log = activate(
        &io,
        &mut cache.lock(),
        &mut writer,
        root.path().join("first"),
    );
    let live = cache.lock().reconcile(row("live", "opaque live row"));
    let again = activate(
        &io,
        &mut cache.lock(),
        &mut writer,
        root.path().join("unused"),
    );
    assert_eq!(
        again.paths(),
        log.paths(),
        "reattaching the same epoch does not clear pending rows"
    );
    let paths = log.paths();
    io.flush_archive(
        &mut writer,
        &cache,
        &paths[2],
        &paths[0],
        u64::MAX,
        Some(&log.epoch),
    )
    .unwrap();
    let page = older_rows(&log, &LoadedRows::default(), 0).unwrap();
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].id, live.id);
    assert_eq!(page.messages[0].seq, live.seq);
    assert_eq!(page.messages[0].content, live.content);
    assert!(
        !page.lost,
        "the frozen provider prefix is outside the epoch log's missing-row range"
    );
}

#[test]
fn failed_epoch_log_never_serves_an_older_stale_version_and_new_epoch_starts_clean() {
    let root = tempfile::tempdir().unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    let mut writer = io.archive.lock();
    let old = activate(&io, &mut cache.lock(), &mut writer, root.path().join("old"));
    cache.lock().reconcile(row("live", "old version"));
    let paths = old.paths();
    io.flush_archive(
        &mut writer,
        &cache,
        &paths[2],
        &paths[0],
        u64::MAX,
        Some(&old.epoch),
    )
    .unwrap();
    old.mark_lost();
    let page = older_rows(&old, &LoadedRows::default(), 0).unwrap();
    assert!(page.messages.is_empty());
    assert!(page.lost);
    cache.lock().reset();
    let fresh = activate(
        &io,
        &mut cache.lock(),
        &mut writer,
        root.path().join("fresh"),
    );
    assert_ne!(fresh.epoch, old.epoch);
    assert_ne!(fresh.paths(), old.paths());
    assert!(!older_rows(&fresh, &LoadedRows::default(), 0).unwrap().lost);
    assert!(
        io.flush_archive(
            &mut writer,
            &cache,
            &paths[2],
            &paths[0],
            u64::MAX,
            Some(&old.epoch)
        )
        .is_err(),
        "late work cannot append a new epoch's rows to the old log"
    );
}

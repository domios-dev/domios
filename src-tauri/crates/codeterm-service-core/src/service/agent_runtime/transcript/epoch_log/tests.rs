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
    cache.lock().bound_rereadable();
    let mut writer = io.archive.lock();
    let log = activate(
        &io,
        &mut cache.lock(),
        &mut writer,
        root.path().join("first"),
    );
    let live = cache.lock().reconcile(row("live", "opaque live row"));
    let mut prefix = row("provider-prefix", "opaque prefix");
    prefix.seq = -1;
    cache.lock().seed_prefix(vec![prefix]).unwrap();
    assert_eq!(
        live.seq, 0,
        "post-cut live rows already use the nonnegative range"
    );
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
    for index in 0..REREADABLE_CACHE_ROWS {
        cache
            .lock()
            .show_live(row(&format!("later-{index}"), "opaque later"), 1);
    }
    assert!(
        cache.lock().get(&live.id).is_none(),
        "live row leaves memory before its first flush"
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
    let loaded = LoadedRows::of(cache.lock().rows());
    let page = older_rows(&log, &loaded, 0).unwrap();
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
    cache.lock().bound_rereadable();
    let mut writer = io.archive.lock();
    let old = activate(&io, &mut cache.lock(), &mut writer, root.path().join("old"));
    let running = ChatMsg {
        id: "live".into(),
        kind: "tool_call".into(),
        tool_id: Some("exact-tool".into()),
        tool_status: Some("running".into()),
        ..Default::default()
    };
    cache.lock().show_live(running.clone(), 1);
    let mut failed_batch = vec![cache.lock().get("live").unwrap().clone()];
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
    for index in 0..REREADABLE_CACHE_ROWS {
        cache
            .lock()
            .show_live(row(&format!("later-{index}"), "opaque later"), 2);
    }
    assert!(cache.lock().get("live").is_none());
    let completed = ChatMsg {
        tool_status: Some("completed".into()),
        tool_result: Some("opaque completion".into()),
        ..running
    };
    cache.lock().show_live(completed, 3).unwrap();
    let withdrawn = cache
        .lock()
        .get(&format!("later-{}", REREADABLE_CACHE_ROWS - 1))
        .unwrap()
        .clone();
    failed_batch.push(withdrawn.clone());
    cache.lock().withdraw(&withdrawn.id);
    cache.lock().mark_archive_rows(&failed_batch);
    io.flush_archive(
        &mut writer,
        &cache,
        &paths[2],
        &paths[0],
        u64::MAX,
        Some(&old.epoch),
    )
    .unwrap();
    let loaded = LoadedRows::of(cache.lock().rows());
    let completed_page = older_rows(&old, &loaded, 0).unwrap();
    assert_eq!(completed_page.messages.len(), 1);
    assert_eq!(
        completed_page.messages[0].tool_status.as_deref(),
        Some("completed")
    );
    assert_eq!(
        completed_page.messages[0].tool_result.as_deref(),
        Some("opaque completion")
    );
    assert!(
        !retained::all(&paths)
            .unwrap()
            .unwrap()
            .iter()
            .any(|row| row.id == withdrawn.id),
        "an older failed batch cannot requeue a withdrawn row"
    );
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

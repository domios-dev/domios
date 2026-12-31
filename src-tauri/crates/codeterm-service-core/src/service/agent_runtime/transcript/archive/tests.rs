use super::*;

fn row(id: &str, seq: i64, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        seq,
        kind: "user".into(),
        content: content.into(),
        ..Default::default()
    }
}

#[test]
fn pending_withdrawal_and_latest_row_are_fenced_before_an_older_page() {
    let root = tempfile::tempdir().unwrap();
    let paths = [
        root.path().join("rotated.jsonl"),
        root.path().join("snapshot.jsonl"),
        root.path().join("archive.jsonl"),
    ];
    let removed = row("withdrawn", 0, "opaque withdrawn input");
    let previous = row("updated", 1, "old text");
    ChatBackendHistory::open_at(paths[1].clone())
        .snapshot(vec![removed.clone(), previous.clone()])
        .unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    {
        let mut cache = cache.lock();
        cache.restore_transcript(vec![removed.clone(), previous]);
        cache.track_archive();
        cache.reconcile(row("updated", 1, "new text"));
        cache.withdraw(&removed.id);
        io.record_withdrawal(&cache, &removed.id, Some(removed.clone()));
    }
    let mut writer = io.archive.lock();
    io.flush_archive(&mut writer, &cache, &paths[2], &paths[0], u64::MAX, None)
        .unwrap();
    let page = super::super::older_rows(&paths, &LoadedRows::default(), 0).unwrap();
    assert_eq!(page.messages.len(), 1);
    assert_eq!(page.messages[0].id, "updated");
    assert_eq!(page.messages[0].content, "new text");
    assert!(io.pending_withdrawals.lock().entries.is_empty());
}

#[test]
fn a_failed_fence_keeps_pending_work_for_a_later_read() {
    let root = tempfile::tempdir().unwrap();
    let blocked = root.path().join("blocked");
    std::fs::write(&blocked, b"not a directory").unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    {
        let mut cache = cache.lock();
        cache.track_archive();
        let input = cache.reconcile(row("withdrawn", 0, "opaque"));
        cache.withdraw(&input.id);
        io.record_withdrawal(&cache, &input.id, Some(input.clone()));
    }
    let mut writer = io.archive.lock();
    assert!(io
        .flush_archive(
            &mut writer,
            &cache,
            &blocked.join("archive.jsonl"),
            &root.path().join("rotated.jsonl"),
            u64::MAX,
            None
        )
        .is_err());
    assert_eq!(io.pending_withdrawals.lock().entries.len(), 1);
    io.flush_archive(
        &mut writer,
        &cache,
        &root.path().join("archive.jsonl"),
        &root.path().join("rotated.jsonl"),
        u64::MAX,
        None,
    )
    .unwrap();
    assert!(io.pending_withdrawals.lock().entries.is_empty());
}

#[test]
fn absent_and_already_removed_rows_get_idempotent_cross_file_tombstones() {
    let root = tempfile::tempdir().unwrap();
    let paths = [
        root.path().join("rotated.jsonl"),
        root.path().join("snapshot.jsonl"),
        root.path().join("archive.jsonl"),
    ];
    let input = row("absent", 0, "opaque earlier snapshot input");
    ChatBackendHistory::open_at(paths[1].clone())
        .snapshot(vec![input.clone()])
        .unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    for _ in 0..2 {
        io.record_withdrawal(&cache.lock(), &input.id, None);
        let mut writer = io.archive.lock();
        io.flush_archive(&mut writer, &cache, &paths[2], &paths[0], u64::MAX, None)
            .unwrap();
        assert!(super::super::older_rows(&paths, &LoadedRows::default(), 0)
            .unwrap()
            .messages
            .is_empty());
        assert!(io.pending_withdrawals.lock().entries.is_empty());
    }
    let background = row("background", 1, "opaque background removal");
    io.withdraw(&paths, Some(background.clone()), &background.id)
        .unwrap();
    io.record_withdrawal(&cache.lock(), &background.id, None);
    let mut writer = io.archive.lock();
    io.flush_archive(&mut writer, &cache, &paths[2], &paths[0], u64::MAX, None)
        .unwrap();
    assert!(super::super::older_rows(&paths, &LoadedRows::default(), 0)
        .unwrap()
        .messages
        .is_empty());
    assert!(io.pending_withdrawals.lock().entries.is_empty());
}

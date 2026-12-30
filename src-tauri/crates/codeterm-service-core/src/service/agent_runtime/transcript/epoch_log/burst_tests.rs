use super::*;
use codeterm_types::host_transcript::HostTranscriptTarget;

fn row(index: usize, payload: &str) -> ChatMsg {
    ChatMsg {
        id: format!("record:{index}"),
        kind: "assistant".into(),
        content: payload.into(),
        ..Default::default()
    }
}

#[test]
fn a_2000_row_burst_and_5000_single_rows_remain_readable_to_the_first_row() {
    for (count, flush_each) in [(2000, None), (5000, Some(1000))] {
        let root = tempfile::tempdir().unwrap();
        let io = TranscriptIo::default();
        let cache = Mutex::new(ItemCache::default());
        cache.lock().bound_rereadable();
        let mut writer = io.archive.lock();
        let log = activate(
            &io,
            &mut cache.lock(),
            &mut writer,
            root.path().join("epoch"),
        );
        for index in 0..count {
            cache
                .lock()
                .show_live(row(index, "opaque event"), index as u64 + 1);
            if flush_each.is_some_and(|each| (index + 1) % each == 0) {
                io.flush_epoch_archive(&mut writer, &cache, &log).unwrap();
            }
        }
        assert!(!cache.lock().archive_rows_lost());
        io.flush_epoch_archive(&mut writer, &cache, &log).unwrap();
        let mut next = count - REREADABLE_CACHE_ROWS;
        let mut anchor = format!("record:{next}");
        while next > 0 {
            let page = retained::page_at_id(
                &log.paths(),
                &HostTranscriptTarget::Before { id: anchor },
                OLDER_PAGE_ROWS,
                chatbackend_history::PAGE_BYTES,
                0,
            )
            .unwrap()
            .unwrap();
            assert!(!page.lost);
            assert!(!page.messages.is_empty());
            let start = next - page.messages.len();
            assert_eq!(
                page.messages
                    .iter()
                    .map(|row| row.id.clone())
                    .collect::<Vec<_>>(),
                (start..next)
                    .map(|index| format!("record:{index}"))
                    .collect::<Vec<_>>()
            );
            anchor = page.messages[0].id.clone();
            next = start;
        }
        let first = retained::page_at_id(
            &log.paths(),
            &HostTranscriptTarget::Before { id: anchor },
            OLDER_PAGE_ROWS,
            chatbackend_history::PAGE_BYTES,
            0,
        )
        .unwrap()
        .unwrap();
        assert!(first.messages.is_empty());
        assert!(!first.lost && !first.more);
    }
}

#[test]
fn a_failed_epoch_write_recovers_through_the_retained_canonical_fence() {
    let root = tempfile::tempdir().unwrap();
    let blocked = root.path().join("epoch");
    std::fs::write(&blocked, b"blocked once").unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    cache.lock().bound_rereadable();
    let mut writer = io.archive.lock();
    let log = activate(&io, &mut cache.lock(), &mut writer, blocked.clone());
    for index in 0..2000 {
        cache
            .lock()
            .show_live(row(index, "opaque event"), index as u64 + 1);
    }
    assert!(io.flush_epoch_archive(&mut writer, &cache, &log).is_err());
    log.mark_write_failed(&io, &cache);
    assert!(log.is_lost());
    assert!(!log.permanently_lost());
    assert!(!cache.lock().archive_rows_lost());
    std::fs::remove_file(&blocked).unwrap();
    io.flush_epoch_archive(&mut writer, &cache, &log).unwrap();
    log.mark_recovered();
    assert!(!log.is_lost());
    let page = retained::page_at_id(
        &log.paths(),
        &HostTranscriptTarget::Around {
            id: "record:0".into(),
        },
        1,
        chatbackend_history::PAGE_BYTES,
        0,
    )
    .unwrap()
    .unwrap();
    assert_eq!(page.messages[0].id, "record:0");
    assert!(!page.lost);
}

#[test]
fn an_epoch_log_past_the_old_two_segment_limit_keeps_its_beginning_and_middle() {
    let root = tempfile::tempdir().unwrap();
    let io = TranscriptIo::default();
    let cache = Mutex::new(ItemCache::default());
    cache.lock().bound_rereadable();
    let mut writer = io.archive.lock();
    let log = activate(
        &io,
        &mut cache.lock(),
        &mut writer,
        root.path().join("epoch"),
    );
    let payload = "x".repeat(512 * 1024);
    for index in 0..144 {
        cache
            .lock()
            .show_live(row(index, &payload), index as u64 + 1);
        if (index + 1) % 8 == 0 {
            io.flush_epoch_archive(&mut writer, &cache, &log).unwrap();
        }
    }
    let paths = log.paths();
    assert!(
        std::fs::metadata(&paths[2]).unwrap().len() > 2 * chatbackend_history::ARCHIVE_ROTATE_BYTES
    );
    assert!(
        !paths[0].exists(),
        "epoch writes do not rotate over earlier history"
    );
    for index in [0, 80, 143] {
        let page = retained::page_at_id(
            &paths,
            &HostTranscriptTarget::Around {
                id: format!("record:{index}"),
            },
            1,
            chatbackend_history::PAGE_BYTES,
            0,
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.messages[0].id, format!("record:{index}"));
        assert_eq!(page.messages[0].content.len(), payload.len());
    }
}

use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

use super::*;

#[test]
fn completion_append_matches_only_the_declared_session_event() {
    let boundary = SessionFileTurnBoundary {
        event_pointer: "/sessionUpdate".into(),
        event_value: "turn_completed".into(),
        session_pointer: "/sessionId".into(),
    };
    let line =
        br#"{"sessionUpdate":"turn_completed","sessionId":"sess-1","usage":{"input_tokens":1}}"#;
    assert!(boundary.matches_append("sess-1", line));
    assert!(!boundary.matches_append("other", line));
    assert!(!boundary.matches_append(
        "sess-1",
        br#"{"sessionUpdate":"stop","sessionId":"sess-1"}"#
    ));
}

#[test]
fn second_settle_for_the_same_session_does_not_create_a_second_follow() {
    let mut follows = UsageFollows::default();
    let mut starts = 0;
    let mut start = || {
        starts += 1;
        Some(FollowWorker::noop())
    };
    assert!(follows.arm("tab", "sess-1", vec![PathBuf::from("a.jsonl")], &mut start));
    assert!(!follows.arm("tab", "sess-1", vec![PathBuf::from("a.jsonl")], &mut start));
    assert!(follows.arm("tab", "sess-2", vec![PathBuf::from("b.jsonl")], &mut start));
    assert_eq!(starts, 1);
    assert_eq!(follows.len(), 1);
    follows.remove("tab");
    assert_eq!(follows.len(), 0);
    assert!(!follows.has_worker());
}

#[test]
fn many_tabs_share_a_single_follow_worker() {
    let mut follows = UsageFollows::default();
    let mut worker_starts = 0usize;
    for index in 0..12 {
        let tab = format!("tab-{index}");
        let session = format!("sess-{index}");
        let path = PathBuf::from(format!("transcript-{index}.jsonl"));
        assert!(follows.arm(&tab, &session, vec![path], || {
            worker_starts += 1;
            Some(FollowWorker::noop())
        }));
    }
    assert_eq!(worker_starts, 1, "N tabs must share exactly one worker");
    assert_eq!(follows.len(), 12);
    assert!(follows.has_worker());
    for index in 0..12 {
        follows.remove(&format!("tab-{index}"));
    }
    assert_eq!(follows.len(), 0);
    assert!(!follows.has_worker());
}

#[test]
fn arm_then_remove_all_exits_shared_worker_thread() {
    let dir = tempfile::tempdir().unwrap();
    let path_a = dir.path().join("a.jsonl");
    let path_b = dir.path().join("b.jsonl");
    std::fs::write(&path_a, "").unwrap();
    std::fs::write(&path_b, "").unwrap();

    let (exit_tx, exit_rx) = mpsc::channel::<()>();
    let mut handle = None;
    let mut follows = UsageFollows::default();
    assert!(follows.arm("tab-a", "sess-a", vec![path_a], || {
        let (worker, join) = spawn_shared_worker_with_notify(move |_tab, _chunk| {
            let _keep_alive = &exit_tx;
            true
        })
        .unwrap();
        handle = Some(join);
        Some(worker)
    }));
    assert!(follows.arm("tab-b", "sess-b", vec![path_b], || {
        panic!("second tab must reuse existing shared worker");
    }));
    assert!(follows.has_worker());
    assert_eq!(exit_rx.try_recv(), Err(mpsc::TryRecvError::Empty));

    follows.remove("tab-a");
    assert!(follows.has_worker());
    assert_eq!(exit_rx.try_recv(), Err(mpsc::TryRecvError::Empty));

    follows.remove("tab-b");
    assert!(!follows.has_worker());
    assert_eq!(
        exit_rx.recv_timeout(Duration::from_secs(5)),
        Err(RecvTimeoutError::Disconnected),
        "worker thread must exit when the last tab is removed"
    );
    handle.take().unwrap().join().unwrap();
}

#[test]
fn dropping_service_with_armed_tabs_exits_worker_and_releases_service() {
    let dir = tempfile::tempdir().unwrap();
    let transcript = dir.path().join("session.jsonl");
    std::fs::write(&transcript, "").unwrap();

    let (mux, _tab) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let weak = fixture.service.weak_self();
    assert!(weak.upgrade().is_some());

    let (exit_tx, exit_rx) = mpsc::channel::<()>();
    let mut handle = None;
    {
        let weak_for_worker = weak.clone();
        let mut book = fixture.service.usage_follows().lock().unwrap();
        assert!(book.arm("tab-1", "sess-1", vec![transcript], || {
            let (worker, join) = spawn_shared_worker_with_notify(move |tab_id, chunk| {
                let _keep_alive = &exit_tx;
                let Some(svc) = weak_for_worker.upgrade() else {
                    return false;
                };
                svc.observe_bound_source_growth(tab_id, chunk);
                true
            })
            .unwrap();
            handle = Some(join);
            Some(worker)
        }));
        assert_eq!(book.len(), 1);
        assert!(book.has_worker());
    }

    drop(fixture);
    assert!(
        weak.upgrade().is_none(),
        "worker must not keep ServiceContext alive via a strong reference cycle"
    );
    assert_eq!(
        exit_rx.recv_timeout(Duration::from_secs(5)),
        Err(RecvTimeoutError::Disconnected),
        "worker thread must exit cleanly when ServiceContext drops with tabs still armed"
    );
    handle.take().unwrap().join().unwrap();
}

#[derive(Debug, PartialEq, Eq)]
enum WatchOp {
    Watch { path: PathBuf, ok: bool },
    Unwatch { path: PathBuf },
}

struct FailingFirstWatcher {
    fail_first: bool,
    ops: Arc<Mutex<Vec<WatchOp>>>,
}

impl DirWatcher for FailingFirstWatcher {
    fn watch(&mut self, path: &Path) -> Result<(), String> {
        if self.fail_first {
            self.fail_first = false;
            self.ops.lock().unwrap().push(WatchOp::Watch {
                path: path.to_path_buf(),
                ok: false,
            });
            return Err("transient watch failure".into());
        }
        self.ops.lock().unwrap().push(WatchOp::Watch {
            path: path.to_path_buf(),
            ok: true,
        });
        Ok(())
    }

    fn unwatch(&mut self, path: &Path) {
        self.ops.lock().unwrap().push(WatchOp::Unwatch {
            path: path.to_path_buf(),
        });
    }
}

#[test]
fn failed_watch_does_not_increment_parent_refs_so_later_tab_retries() {
    let dir = tempfile::tempdir().unwrap();
    let p1 = dir.path().join("t1.jsonl");
    let p2 = dir.path().join("t2.jsonl");
    let p3 = dir.path().join("t3.jsonl");
    std::fs::write(&p1, "").unwrap();
    std::fs::write(&p2, "").unwrap();
    std::fs::write(&p3, "").unwrap();

    let ops = Arc::new(Mutex::new(Vec::new()));
    let watcher = FailingFirstWatcher {
        fail_first: true,
        ops: Arc::clone(&ops),
    };
    let (tx, rx) = mpsc::channel::<FollowCmd>();
    let (worker, handle) = spawn_worker_with_watcher(watcher, tx, rx, |_, _| true).unwrap();

    // First tab fails watch -> parent_refs must NOT increment.
    worker.send(FollowCmd::Arm {
        tab_id: "tab-1".into(),
        paths: vec![p1],
    });
    // Second tab in the same directory must retry watch and succeed (refcount = 1).
    worker.send(FollowCmd::Arm {
        tab_id: "tab-2".into(),
        paths: vec![p2],
    });
    // Disarming tab-1 must NOT decrement parent_refs or unwatch the directory.
    worker.send(FollowCmd::Disarm {
        tab_id: "tab-1".into(),
    });
    // Third tab reuses the existing watch (refcount 1 -> 2, no new watch call).
    worker.send(FollowCmd::Arm {
        tab_id: "tab-3".into(),
        paths: vec![p3],
    });
    // Disarming tab-2 drops refcount 2 -> 1 (still watched).
    worker.send(FollowCmd::Disarm {
        tab_id: "tab-2".into(),
    });
    // Disarming tab-3 drops refcount 1 -> 0 and unwatches once.
    worker.send(FollowCmd::Disarm {
        tab_id: "tab-3".into(),
    });
    drop(worker);
    handle.join().unwrap();

    let expected_dir = dir.path().to_path_buf();
    assert_eq!(
        *ops.lock().unwrap(),
        vec![
            WatchOp::Watch {
                path: expected_dir.clone(),
                ok: false,
            },
            WatchOp::Watch {
                path: expected_dir.clone(),
                ok: true,
            },
            WatchOp::Unwatch { path: expected_dir },
        ]
    );
}

#[test]
fn huge_growth_is_read_in_bounded_chunks_preserving_lines() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("huge.jsonl");
    let mut payload = Vec::new();
    for i in 0..200 {
        payload.extend_from_slice(
            format!("{{\"seq\":{i},\"sessionUpdate\":\"turn_completed\",\"sessionId\":\"s1\"}}\n")
                .as_bytes(),
        );
    }
    std::fs::write(&path, &payload).unwrap();

    let cap = 256;
    let mut offset = 0u64;
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    read_growth_chunks(&path, &mut offset, cap, |chunk| {
        assert!(chunk.len() <= cap, "chunk exceeded cap");
        assert_eq!(chunk.last(), Some(&b'\n'), "chunk split a line");
        chunks.push(chunk.to_vec());
    });

    assert!(
        chunks.len() > 1,
        "huge growth must be read across multiple chunks"
    );
    let reassembled: Vec<u8> = chunks.into_iter().flatten().collect();
    assert_eq!(reassembled, payload);
    assert_eq!(offset, payload.len() as u64);

    let mut second_pass = 0usize;
    read_growth_chunks(&path, &mut offset, cap, |_| second_pass += 1);
    assert_eq!(second_pass, 0);

    let large_path = dir.path().join("production-cap.jsonl");
    let line = format!("{}\n", "x".repeat(1023));
    let reps = (MAX_GROWTH_READ_BYTES / line.len()) + 5;
    let large_payload = line.repeat(reps);
    std::fs::write(&large_path, large_payload.as_bytes()).unwrap();
    let mut large_offset = 0u64;
    let mut large_chunks = 0usize;
    let mut total_bytes = 0usize;
    read_growth_chunks(
        &large_path,
        &mut large_offset,
        MAX_GROWTH_READ_BYTES,
        |chunk| {
            assert!(chunk.len() <= MAX_GROWTH_READ_BYTES);
            assert_eq!(chunk.last(), Some(&b'\n'));
            large_chunks += 1;
            total_bytes += chunk.len();
        },
    );
    assert!(large_chunks >= 2);
    assert_eq!(total_bytes, large_payload.len());
}

#[test]
fn truncation_or_rotation_resets_offset_and_reads_from_start() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rotated.jsonl");
    let initial = format!("{}\n", "a".repeat(120));
    std::fs::write(&path, initial.as_bytes()).unwrap();

    let mut offset = 0u64;
    let mut read = Vec::new();
    read_growth_chunks(&path, &mut offset, 64, |chunk| {
        read.extend_from_slice(chunk);
    });
    assert_eq!(read, initial.as_bytes());
    assert_eq!(offset, initial.len() as u64);

    // Replace with shorter rotated content (len < offset): must reset to 0 and read 0..len.
    let rotated = b"rotated-line\n";
    std::fs::write(&path, rotated).unwrap();
    read.clear();
    read_growth_chunks(&path, &mut offset, 64, |chunk| {
        read.extend_from_slice(chunk);
    });
    assert_eq!(read, rotated);
    assert_eq!(offset, rotated.len() as u64);

    // Truncate to empty: offset resets to 0, then subsequent writes are read from byte 0.
    std::fs::write(&path, b"").unwrap();
    read.clear();
    read_growth_chunks(&path, &mut offset, 64, |chunk| {
        read.extend_from_slice(chunk);
    });
    assert!(read.is_empty());
    assert_eq!(offset, 0);

    let after_empty = b"fresh-after-truncate\n";
    std::fs::write(&path, after_empty).unwrap();
    read_growth_chunks(&path, &mut offset, 64, |chunk| {
        read.extend_from_slice(chunk);
    });
    assert_eq!(read, after_empty);
    assert_eq!(offset, after_empty.len() as u64);
}

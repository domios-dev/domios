use super::*;
use crate::backend::{sqlite::SqliteMemStore, EngineStore};
use std::sync::{mpsc, Arc};
use std::time::Duration;

#[test]
fn busy_acquisition_skips_checkpoint_with_one_warning() {
    let mut acquisitions = 0;
    let mut warnings = 0;
    let result = checkpoint(
        || {
            acquisitions += 1;
            None
        },
        || warnings += 1,
    );
    assert_eq!(result.unwrap(), (1, -1, -1));
    assert_eq!(acquisitions, 1);
    assert_eq!(warnings, 1);
}

#[test]
fn shutdown_checkpoint_returns_while_connection_holder_keeps_lock() {
    let directory = tempfile::tempdir().unwrap();
    let mem = Arc::new(SqliteMemStore::open_in_memory(directory.path()).unwrap());
    let held = mem.conn.lock();
    let worker_mem = mem.clone();
    let (reply, response) = mpsc::sync_channel(1);
    let worker = std::thread::spawn(move || {
        let _ = reply.send(worker_mem.checkpoint());
    });

    let result = response
        .recv_timeout(Duration::from_secs(1))
        .expect("checkpoint waited for the connection holder");
    assert_eq!(result.unwrap(), (1, -1, -1));
    assert!(mem.conn.try_lock().is_none());
    drop(held);
    worker.join().unwrap();
}

#[test]
fn available_connection_returns_checkpoint_row_without_warning() {
    let directory = tempfile::tempdir().unwrap();
    let mem = Arc::new(SqliteMemStore::open_in_memory(directory.path()).unwrap());
    let expected = mem
        .conn
        .lock()
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .unwrap();
    let actual = checkpoint(
        || mem.conn.try_lock(),
        || panic!("available connection was reported busy"),
    )
    .unwrap();
    assert_eq!(actual, expected);
    assert_eq!(mem.checkpoint().unwrap(), expected);
}

#[test]
fn checkpoint_and_fence_reports_busy_lock_and_nonzero_busy_as_leftovers() {
    assert!(classify_checkpoint_row((0, 0, 0)).is_ok());
    let busy_err = classify_checkpoint_row((1, 4, 2)).unwrap_err();
    assert!(busy_err.contains("busy=1"));

    let directory = tempfile::tempdir().unwrap();
    let mem = Arc::new(SqliteMemStore::open_in_memory(directory.path()).unwrap());
    let _held = mem.conn.lock();
    let err = mem
        .checkpoint_and_close_bounded(Duration::from_millis(20))
        .unwrap_err();
    assert!(err.contains("memory WAL checkpoint"));
}

#[test]
fn checkpoint_and_fence_rejects_post_checkpoint_writes() {
    let directory = tempfile::tempdir().unwrap();
    let mem = Arc::new(SqliteMemStore::open_in_memory(directory.path()).unwrap());
    mem.checkpoint_and_close_bounded(Duration::from_secs(2))
        .expect("clean checkpoint and fence");

    let write_attempt = mem.conn.lock().execute(
        "CREATE TABLE should_fail_after_fence (id INTEGER PRIMARY KEY)",
        [],
    );
    assert!(
        write_attempt.is_err(),
        "post-checkpoint writes must be refused by query_only fence"
    );
}

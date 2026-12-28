use parking_lot::{Mutex, MutexGuard};
use rusqlite::Connection;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

pub(super) fn checkpoint<'a>(
    acquire: impl FnOnce() -> Option<MutexGuard<'a, Connection>>,
    on_busy: impl FnOnce(),
) -> Result<(i64, i64, i64), String> {
    let Some(conn) = acquire() else {
        on_busy();
        return Ok((1, -1, -1));
    };
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })
    .map_err(|error| format!("wal_checkpoint(TRUNCATE) failed: {error}"))
}

pub(super) fn classify_checkpoint_row(row: (i64, i64, i64)) -> Result<(i64, i64, i64), String> {
    let (busy, log, checkpointed) = row;
    if busy != 0 {
        Err(format!(
            "memory WAL checkpoint incomplete (busy={busy}, log={log}, checkpointed={checkpointed})"
        ))
    } else {
        Ok(row)
    }
}

/// Runs a bounded WAL checkpoint and immediately arms `PRAGMA query_only = ON`
/// under the same connection lock so no post-checkpoint writer can append WAL frames.
pub(super) fn checkpoint_and_fence(
    conn: Arc<Mutex<Connection>>,
    timeout: Duration,
) -> Result<(i64, i64, i64), String> {
    let (tx, rx) = mpsc::sync_channel(1);
    let spawn = std::thread::Builder::new()
        .name("mem-wal-checkpoint".into())
        .spawn(move || {
            let started = Instant::now();
            let result = (|| {
                let Some(guard) = conn.try_lock_for(timeout) else {
                    return Err("memory WAL checkpoint timed out waiting for database lock".into());
                };
                let remaining = timeout.saturating_sub(started.elapsed());
                let _ = guard.busy_timeout(remaining);
                let row = guard
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })
                    .map_err(|error| format!("wal_checkpoint(TRUNCATE) failed: {error}"));
                let fence = guard
                    .execute_batch("PRAGMA query_only = ON")
                    .map_err(|error| format!("memory write fence failed: {error}"));
                let row = classify_checkpoint_row(row?)?;
                fence?;
                Ok(row)
            })();
            let _ = tx.send(result);
        });
    if let Err(error) = spawn {
        return Err(format!(
            "memory WAL checkpoint worker failed to start: {error}"
        ));
    }
    rx.recv_timeout(timeout)
        .map_err(|_| "memory WAL checkpoint exceeded shutdown deadline".to_string())?
}

#[cfg(test)]
mod tests;

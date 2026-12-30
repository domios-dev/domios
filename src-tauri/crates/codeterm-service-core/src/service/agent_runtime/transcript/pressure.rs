use super::*;
use std::time::Duration;

const PRESSURE_DEADLINE: Duration = Duration::from_secs(2);

struct ArchiveProgress {
    session: Arc<Session>,
    epoch: String,
    revision: u64,
    persist: bool,
    recovered: bool,
}

impl Drop for ArchiveProgress {
    fn drop(&mut self) {
        let io = &self.session.transcript_io;
        if self.recovered {
            let cache = self.session.cache.lock();
            if cache.counting_epoch() == self.epoch {
                *io.archive_wait_failed_epoch.lock() = None;
                if self.persist && !history_lost_at(&self.session, &cache) {
                    *io.archive_committed.lock() = Some((self.epoch.clone(), self.revision));
                }
            }
        }
        io.archive_running.store(false, Ordering::Release);
        io.archive_progress.notify_waiters();
        if pending(io) {
            start_archive_worker(&self.session);
        }
    }
}

pub(super) fn start_archive_worker(session: &Arc<Session>) {
    if session
        .transcript_io
        .archive_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    session
        .transcript_io
        .last_archive_tick_ms
        .store(now_ms(), Ordering::Relaxed);
    let worker = session.clone();
    drop(tokio::task::spawn_blocking(move || run_worker(worker)));
}

fn pending(io: &TranscriptIo) -> bool {
    io.archive_persist_requested.load(Ordering::Acquire)
        || io.archive_handoff_requested.load(Ordering::Acquire)
}

fn run_worker(session: Arc<Session>) {
    let (epoch, revision) = {
        let cache = session.cache.lock();
        (cache.counting_epoch().to_owned(), cache.revision())
    };
    let mut progress = ArchiveProgress {
        epoch,
        revision,
        persist: false,
        session: session.clone(),
        recovered: false,
    };
    let io = &session.transcript_io;
    let persist = io.archive_persist_requested.swap(false, Ordering::AcqRel);
    progress.persist = persist;
    let handoff = io.archive_handoff_requested.swap(false, Ordering::AcqRel);
    let mut recovered = !persist || !selected(&session) || persist_snapshot_now(&session);
    recovered &= if selected(&session) || has_epoch_log(&session) {
        archive_now(&session)
    } else {
        true
    };
    if handoff || (persist && !selected(&session)) {
        recovered &= preserve_stored_handoff_now(&session);
        if !selected(&session) {
            recovered &= persist_fallback_now(&session);
        }
    }
    progress.recovered = recovered;
}

fn wait_failed(session: &Session) -> bool {
    let cache = session.cache.lock();
    session
        .transcript_io
        .archive_wait_failed_epoch
        .lock()
        .as_deref()
        == Some(cache.counting_epoch())
}

async fn relieve(session: &Arc<Session>, force: bool) -> bool {
    for _ in 0..3 {
        if !session.cache.lock().archive_pressure()
            && (!force
                || (!pending(&session.transcript_io)
                    && !session
                        .transcript_io
                        .archive_running
                        .load(Ordering::Acquire)))
        {
            return true;
        }
        if !force && !selected(session) && !has_epoch_log(session) {
            return true;
        }
        let progress = session.transcript_io.archive_progress.notified();
        tokio::pin!(progress);
        progress.as_mut().enable();
        start_archive_worker(session);
        progress.await;
    }
    !session.cache.lock().archive_pressure()
        && (!force
            || (!pending(&session.transcript_io)
                && !session
                    .transcript_io
                    .archive_running
                    .load(Ordering::Acquire)))
}

pub(in crate::service::agent_runtime) async fn pressure_checkpoint(session: &Arc<Session>) {
    checkpoint_with_deadline(session, PRESSURE_DEADLINE, false).await;
}

pub(super) async fn flush_checkpoint(session: &Arc<Session>) {
    checkpoint_with_deadline(session, PRESSURE_DEADLINE, true).await;
}

pub(in crate::service::agent_runtime) async fn persist_final(
    session: &Arc<Session>,
    deadline: tokio::time::Instant,
) -> bool {
    let target = {
        let cache = session.cache.lock();
        (cache.counting_epoch().to_owned(), cache.revision())
    };
    let io = &session.transcript_io;
    io.final_flush_uncommitted.store(true, Ordering::Release);
    io.archive_persist_requested.store(true, Ordering::Release);
    let committed = tokio::time::timeout_at(deadline, async {
        for _ in 0..3 {
            let progress = io.archive_progress.notified();
            tokio::pin!(progress);
            progress.as_mut().enable();
            start_archive_worker(session);
            progress.await;
            if io
                .archive_committed
                .lock()
                .as_ref()
                .is_some_and(|(epoch, revision)| epoch == &target.0 && *revision >= target.1)
                && !pending(io)
                && !io.archive_running.load(Ordering::Acquire)
            {
                return true;
            }
            if session.cache.lock().counting_epoch() != target.0 {
                return false;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    io.final_flush_uncommitted
        .store(!committed, Ordering::Release);
    committed
}

async fn checkpoint_with_deadline(session: &Arc<Session>, deadline: Duration, force: bool) {
    if wait_failed(session) {
        if force {
            start_archive_worker(session);
        }
        return;
    }
    let epoch = session.cache.lock().counting_epoch().to_owned();
    if matches!(
        tokio::time::timeout(deadline, relieve(session, force)).await,
        Ok(true)
    ) {
        return;
    }
    let cache = session.cache.lock();
    if cache.counting_epoch() != epoch {
        return;
    }
    *session.transcript_io.archive_wait_failed_epoch.lock() = Some(epoch.clone());
    drop(cache);
    log::debug!("[runtime-transcript] archive pressure deadline expired; live events continue");
}

#[cfg(test)]
mod tests;

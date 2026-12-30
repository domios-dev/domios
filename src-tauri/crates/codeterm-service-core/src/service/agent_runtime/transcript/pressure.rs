use super::*;
use std::time::Duration;

const PRESSURE_DEADLINE: Duration = Duration::from_secs(2);

struct ArchiveProgress<'a>(&'a TranscriptIo);

impl Drop for ArchiveProgress<'_> {
    fn drop(&mut self) {
        self.0.archive_running.store(false, Ordering::Release);
        self.0.archive_progress.notify_waiters();
    }
}

pub(super) fn start_archive_worker(session: &Arc<Session>) {
    if wait_failed(session) {
        return;
    }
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
    drop(tokio::task::spawn_blocking(move || {
        let _progress = ArchiveProgress(&worker.transcript_io);
        archive_now(&worker);
    }));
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

async fn relieve(session: &Arc<Session>) -> bool {
    for _ in 0..3 {
        if !session.cache.lock().archive_pressure() {
            return true;
        }
        if !selected(session) && !has_epoch_log(session) {
            return true;
        }
        let progress = session.transcript_io.archive_progress.notified();
        tokio::pin!(progress);
        progress.as_mut().enable();
        start_archive_worker(session);
        progress.await;
    }
    !session.cache.lock().archive_pressure()
}

pub(in crate::service::agent_runtime) async fn pressure_checkpoint(session: &Arc<Session>) {
    checkpoint_with_deadline(session, PRESSURE_DEADLINE).await;
}

async fn checkpoint_with_deadline(session: &Arc<Session>, deadline: Duration) {
    if wait_failed(session) {
        return;
    }
    let epoch = session.cache.lock().counting_epoch().to_owned();
    if matches!(
        tokio::time::timeout(deadline, relieve(session)).await,
        Ok(true)
    ) {
        return;
    }
    let cache = session.cache.lock();
    if cache.counting_epoch() != epoch {
        return;
    }
    *session.transcript_io.archive_wait_failed_epoch.lock() = Some(epoch.clone());
    if let Some(log) = session
        .transcript_io
        .epoch_log
        .lock()
        .as_ref()
        .filter(|log| log.epoch == epoch)
    {
        log.mark_lost();
    }
    drop(cache);
    log::debug!("[runtime-transcript] archive pressure deadline expired; live events continue");
}

#[cfg(test)]
mod tests;

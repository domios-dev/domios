use super::*;

struct ArchiveProgress<'a>(&'a TranscriptIo);

impl Drop for ArchiveProgress<'_> {
    fn drop(&mut self) {
        self.0.archive_running.store(false, Ordering::Release);
        self.0.archive_progress.notify_waiters();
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
    drop(tokio::task::spawn_blocking(move || {
        let _progress = ArchiveProgress(&worker.transcript_io);
        archive_now(&worker);
    }));
}

pub(in crate::service::agent_runtime) async fn pressure_checkpoint(
    session: &Arc<Session>,
) -> Result<(), RuntimeFailure> {
    for _ in 0..3 {
        if !session.cache.lock().archive_pressure() {
            return Ok(());
        }
        if !selected(session) && !has_epoch_log(session) {
            return Ok(());
        }
        let progress = session.transcript_io.archive_progress.notified();
        tokio::pin!(progress);
        progress.as_mut().enable();
        start_archive_worker(session);
        progress.await;
    }
    if session.cache.lock().archive_pressure() {
        Err(RuntimeFailure::HookFailed(
            "Runtime transcript archive remains backpressured".into(),
        ))
    } else {
        Ok(())
    }
}

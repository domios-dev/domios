use super::{engine, ServiceContext, Session};
use std::{sync::Arc, time::Duration};
use tokio::time::Instant;

const LIVE_LIMIT: Duration = Duration::from_secs(15 * 60);

pub(super) struct Live {
    pub epoch: u64,
    pub generation: u64,
    pub started_at: u64,
    deadline: Instant,
}

impl Live {
    pub fn new(epoch: u64, generation: u64) -> Self {
        Self {
            epoch,
            generation,
            started_at: chrono::Utc::now().timestamp_millis().max(0) as u64,
            deadline: Instant::now() + LIVE_LIMIT,
        }
    }
}

pub(super) fn watch(svc: &ServiceContext, session: &Arc<Session>, epoch: u64, generation: u64) {
    let deadline = session
        .compaction
        .lock()
        .live
        .as_ref()
        .map(|live| live.deadline);
    let Some(deadline) = deadline else {
        return;
    };
    let process = session.process.lock().clone();
    let mut ended = process.as_ref().map(|process| process.ended.clone());
    session.control_changes.send_replace(());
    let mut changes = session.control_changes.subscribe();
    let svc = svc.clone();
    let session = Arc::clone(session);
    drop(crate::async_runtime::spawn(async move {
        loop {
            if session.context.lock().epoch != epoch {
                return;
            }
            if !session
                .compaction
                .lock()
                .live
                .as_ref()
                .is_some_and(|live| live.epoch == epoch && live.generation == generation)
            {
                return;
            }
            if ended.as_ref().is_some_and(|ended| ended.borrow().is_some()) {
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => break,
                change = changes.changed() => { if change.is_err() { break; } },
                change = async {
                    match ended.as_mut() {
                        Some(ended) => ended.changed().await,
                        None => std::future::pending().await,
                    }
                } => { if change.is_err() { break; } },
            }
        }
        if session.context.lock().epoch == epoch && engine::validate_binding(&svc, &session).is_ok()
        {
            super::clear_live_status(&svc, &session, epoch, Some(generation));
        }
    }));
}

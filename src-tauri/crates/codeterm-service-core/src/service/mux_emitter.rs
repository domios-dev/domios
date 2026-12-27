use super::{MuxEmitCause, MuxEmitPending, MuxEmitStats, PublishedMuxState, ServiceContext};
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const MUX_PACE_INTERVAL: Duration = Duration::from_millis(80);

fn is_paced_causes(causes: u64) -> bool {
    let paced = MuxEmitCause::TabStatus.bit()
        | MuxEmitCause::ContextFeed.bit()
        | MuxEmitCause::ProviderSignal.bit()
        | MuxEmitCause::RuntimeSignal.bit()
        | MuxEmitCause::BackgroundWork.bit()
        | MuxEmitCause::Watcher.bit();
    causes != 0 && (causes & !paced) == 0
}

struct EmitPacer {
    last_emit_at: Option<Instant>,
    interval: Duration,
}

impl EmitPacer {
    fn new(interval: Duration) -> Self {
        Self {
            last_emit_at: None,
            interval,
        }
    }

    fn wait_for(&self, causes: u64, has_focus: bool, now: Instant) -> Option<Duration> {
        if has_focus || !is_paced_causes(causes) {
            return None;
        }
        let last = self.last_emit_at?;
        let remaining = self
            .interval
            .saturating_sub(now.saturating_duration_since(last));
        (!remaining.is_zero()).then_some(remaining)
    }

    fn note_emitted(&mut self, now: Instant) {
        self.last_emit_at = Some(now);
    }
}

#[derive(Default)]
pub(super) struct MuxEmitter(parking_lot::Mutex<EmitterState>);

#[derive(Default)]
struct EmitterState {
    sender: Option<Emitter<ServiceContext>>,
    worker: Option<std::thread::JoinHandle<()>>,
    stopped: bool,
}

struct Pending<T> {
    latest: Option<T>,
    focuses: Vec<String>,
    snapshot_requested: bool,
    causes: u64,
}

struct Emitter<T> {
    wake: mpsc::SyncSender<()>,
    pending: Arc<parking_lot::Mutex<Pending<T>>>,
}

impl<T> Emitter<T> {
    fn channel() -> (Self, mpsc::Receiver<()>) {
        let (wake, receiver) = mpsc::sync_channel(1);
        let pending = Arc::new(parking_lot::Mutex::new(Pending {
            latest: None,
            focuses: Vec::new(),
            snapshot_requested: false,
            causes: 0,
        }));
        (Self { wake, pending }, receiver)
    }

    fn request(
        &self,
        state: T,
        focus: Option<String>,
        cause: Option<MuxEmitCause>,
    ) -> Option<(T, bool, Vec<String>, u64)> {
        let mut pending = self.pending.lock();
        pending.latest = Some(state);
        if let Some(cause) = cause {
            pending.causes |= cause.bit();
        }
        pending.snapshot_requested |= focus.is_none();
        pending.focuses.extend(focus);
        match self.wake.try_send(()) {
            Ok(()) | Err(mpsc::TrySendError::Full(())) => None,
            Err(mpsc::TrySendError::Disconnected(())) => {
                let state = pending.latest.take()?;
                Some((
                    state,
                    std::mem::take(&mut pending.snapshot_requested),
                    std::mem::take(&mut pending.focuses),
                    std::mem::take(&mut pending.causes),
                ))
            }
        }
    }
}

impl MuxEmitter {
    pub(super) fn request(
        &self,
        service: &ServiceContext,
        focus: Option<String>,
        cause: Option<MuxEmitCause>,
    ) {
        let mut emitter = self.0.lock();
        if emitter.stopped {
            return;
        }
        if emitter.sender.is_none() {
            let (sender, receiver) = Emitter::channel();
            let pending = sender.pending.clone();
            match std::thread::Builder::new()
                .name("mux-emit".into())
                .spawn(move || run(receiver, pending, emit))
            {
                Ok(worker) => {
                    emitter.sender = Some(sender);
                    emitter.worker = Some(worker);
                }
                Err(error) => {
                    log::error!("[events] mux emitter spawn failed: {error}");
                    drop(emitter);
                    emit(
                        service.clone(),
                        focus.is_none(),
                        focus.into_iter().collect(),
                        cause.map_or(0, MuxEmitCause::bit),
                    );
                    return;
                }
            }
        }
        if let Some(sender) = emitter.sender.as_ref() {
            if let Some((state, snapshot_requested, focuses, causes)) =
                sender.request(service.clone(), focus, cause)
            {
                emitter.sender = None;
                drop(emitter);
                log::error!("[events] mux emitter disconnected");
                emit(state, snapshot_requested, focuses, causes);
            }
        }
    }
    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn shutdown(&self) -> Result<(), String> {
        let worker = {
            let mut emitter = self.0.lock();
            emitter.stopped = true;
            drop(emitter.sender.take());
            emitter.worker.take()
        };
        if let Some(worker) = worker {
            worker
                .join()
                .map_err(|_| "mux emitter worker panicked during shutdown".to_string())?;
        }
        Ok(())
    }
}

fn run<T>(
    receiver: mpsc::Receiver<()>,
    pending: Arc<parking_lot::Mutex<Pending<T>>>,
    emit: impl FnMut(T, bool, Vec<String>, u64),
) {
    run_with_pace(receiver, pending, MUX_PACE_INTERVAL, emit);
}

fn run_with_pace<T>(
    receiver: mpsc::Receiver<()>,
    pending: Arc<parking_lot::Mutex<Pending<T>>>,
    pace: Duration,
    mut emit: impl FnMut(T, bool, Vec<String>, u64),
) {
    let mut pacer = EmitPacer::new(pace);
    while receiver.recv().is_ok() {
        loop {
            let wait = {
                let pending = pending.lock();
                if pending.latest.is_none() {
                    None
                } else {
                    pacer.wait_for(pending.causes, !pending.focuses.is_empty(), Instant::now())
                }
            };
            let Some(remaining) = wait else { break };
            match receiver.recv_timeout(remaining) {
                Ok(()) => continue,
                Err(mpsc::RecvTimeoutError::Timeout | mpsc::RecvTimeoutError::Disconnected) => {
                    break
                }
            }
        }
        let batch = {
            let mut pending = pending.lock();
            pending.latest.take().map(|state| {
                (
                    state,
                    std::mem::take(&mut pending.snapshot_requested),
                    std::mem::take(&mut pending.focuses),
                    std::mem::take(&mut pending.causes),
                )
            })
        };
        if let Some((state, snapshot_requested, focuses, causes)) = batch {
            emit(state, snapshot_requested, focuses, causes);
            pacer.note_emitted(Instant::now());
        }
    }
}

fn emit(service: ServiceContext, snapshot_requested: bool, focuses: Vec<String>, causes: u64) {
    if snapshot_requested {
        emit_snapshot(&service, causes);
    }
    for tab_id in focuses {
        service
            .ui
            .emit_native("tab-focused", serde_json::json!({"tab_id": tab_id}));
    }
}

pub(super) fn emit_snapshot(service: &ServiceContext, causes: u64) {
    let stats = service.ext::<Arc<MuxEmitStats>>();
    stats.pending_since_ms.store(0, Ordering::Relaxed);
    service
        .ext::<MuxEmitPending>()
        .0
        .store(false, Ordering::Release);
    let snapshot = super::status_reconciliation::snapshot_with_reconciled_status(
        &service.mux,
        &service.agent_tracker,
        &service.agent_registry,
    );
    let mut desk_unchanged = false;
    let unchanged = match service
        .ext::<Arc<PublishedMuxState>>()
        .publish_frame(snapshot.generation, &snapshot)
    {
        Ok(Some(frame)) => {
            // A pure status batch that only moved a working ticker leaves the desk as it was.
            desk_unchanged = frame.ticker_only && causes == MuxEmitCause::TabStatus.bit();
            service
                .events
                .publish_generic("mux-state-changed", frame.event.clone());
            service.events.broadcast("mux-state-changed", frame.event);
            false
        }
        Ok(None) => {
            stats.unchanged.fetch_add(1, Ordering::Relaxed);
            true
        }
        Err(error) => {
            log::error!("[mux-snapshot] publication failed: {error}");
            false
        }
    };
    if !unchanged && !desk_unchanged && causes != MuxEmitCause::ContextFeed.bit() {
        let submit = if is_paced_causes(causes) {
            super::session_persist::submit_session_snapshot_paced(
                service,
                &service.mux,
                crate::session::store::SaveIntent::PreserveDesk,
            )
        } else {
            super::session_persist::submit_session_snapshot_with_intent(
                service,
                &service.mux,
                crate::session::store::SaveIntent::PreserveDesk,
            )
        };
        if let Err(error) = submit {
            log::warn!("[session-persist] coalesced desk submission failed: {error}");
        }
    }
    if !unchanged && !stats.frozen.load(Ordering::Acquire) {
        stats.fires.fetch_add(1, Ordering::Relaxed);
        stats.causes.fire(causes);
        service.ui.emit_native(
            "mux-state-changed",
            serde_json::json!({"generation": snapshot.generation}),
        );
    }
}

#[cfg(test)]
mod tests;

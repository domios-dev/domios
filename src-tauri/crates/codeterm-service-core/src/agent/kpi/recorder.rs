//! Off-thread KPI writer. Choke points hand over an already-built event and return;
//! sqlite and provider-file parsing happen on a dedicated std thread, never on the
//! Tauri async runtime and never inside a delivery's critical section.

use std::collections::BTreeSet;
use std::sync::mpsc::{channel, sync_channel, Sender, SyncSender};
use std::sync::{Arc, OnceLock};

use super::attribution::KpiAttribution;
use super::background::REASON_UNBOUND_BACKGROUND;
use super::usage::{UsageCursor, UsageIngestor, UsageRecord, UsageSource};
use crate::agent::kpi_ledger::{
    KpiEventInput, KpiEventKind, KpiLedger, UsageAuditReport, UsageBinding, UsageCandidate,
    UsageRebuildOutcome,
};

type RebuildReply = SyncSender<Result<UsageRebuildOutcome, String>>;

const MAINTENANCE_INITIAL_DELAY: std::time::Duration = std::time::Duration::from_secs(60);
const MAINTENANCE_READ_QUIET_SECS: u64 = 15;
const MAINTENANCE_QUIET_ATTEMPTS: usize = 4;
const PRUNE_BATCH_SIZE: usize = 1_000;
const MAX_PRUNE_BATCHES_PER_PASS: usize = 200;
const PRUNE_BATCH_YIELD: std::time::Duration = std::time::Duration::from_millis(10);

enum KpiCommand {
    Event(KpiEventInput),
    RuntimeUsage {
        candidate: UsageCandidate,
        refused: Option<&'static str>,
    },
    Ingest {
        source: UsageSource,
        attribution: Box<KpiAttribution>,
    },
    /// Records sessions a tab is or was bound to.
    Bind(Vec<UsageBinding>),
    /// Reads every source bound to the tab, past sessions included, with its live identity.
    IngestTab {
        tab_id: String,
        attribution: Box<KpiAttribution>,
    },
    /// Reads every bound source through its end with its stored identity.
    CatchUp,
    Audit {
        /// Bindings known only from history, counted but not recorded.
        history: Vec<UsageBinding>,
        reply: AuditReply,
    },
    RebuildUsage(RebuildReply),
    Drain(SyncSender<()>),
    #[cfg(any(test, feature = "test-support"))]
    Shutdown,
}

struct MaintenanceTask {
    stop: Arc<(parking_lot::Mutex<bool>, parking_lot::Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MaintenanceTask {
    fn spawn(ledger: Arc<KpiLedger>) -> Option<Self> {
        let stop = Arc::new((parking_lot::Mutex::new(false), parking_lot::Condvar::new()));
        let worker_stop = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("kpi-maintenance".into())
            .spawn(move || {
                let _ = codeterm_util::thread_priority::lower_current("kpi-maintenance");
                run_maintenance(
                    ledger,
                    worker_stop,
                    MAINTENANCE_INITIAL_DELAY,
                    MAINTENANCE_READ_QUIET_SECS,
                    PRUNE_BATCH_YIELD,
                    super::attribution::now_epoch_secs,
                );
            })
            .ok()?;
        Some(Self {
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for MaintenanceTask {
    fn drop(&mut self) {
        let (stopped, wake) = &*self.stop;
        *stopped.lock() = true;
        wake.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn wait_for_stop_or_timeout(
    stop: &(parking_lot::Mutex<bool>, parking_lot::Condvar),
    duration: std::time::Duration,
) -> bool {
    let (stopped, wake) = stop;
    let mut guard = stopped.lock();
    if *guard {
        return true;
    }
    if duration.is_zero() {
        return false;
    }
    let _ = wake.wait_for(&mut guard, duration);
    *guard
}

fn wait_for_read_quiet(
    ledger: &KpiLedger,
    stop: &(parking_lot::Mutex<bool>, parking_lot::Condvar),
    quiet_secs: u64,
    now_fn: &impl Fn() -> u64,
) -> Option<bool> {
    if quiet_secs == 0 {
        return Some(!*stop.0.lock());
    }
    for _ in 0..MAINTENANCE_QUIET_ATTEMPTS {
        let now = now_fn();
        let last_read = ledger.last_read_at();
        let elapsed = now.saturating_sub(last_read);
        if last_read == 0 || elapsed >= quiet_secs {
            return Some(!*stop.0.lock());
        }
        let wait = std::time::Duration::from_secs(quiet_secs - elapsed);
        if wait_for_stop_or_timeout(stop, wait) {
            return None;
        }
    }
    Some(false)
}

fn run_maintenance(
    ledger: Arc<KpiLedger>,
    stop: Arc<(parking_lot::Mutex<bool>, parking_lot::Condvar)>,
    initial_delay: std::time::Duration,
    read_quiet_secs: u64,
    batch_yield: std::time::Duration,
    now_fn: impl Fn() -> u64,
) {
    if wait_for_stop_or_timeout(&stop, initial_delay) {
        return;
    }
    for _ in 0..KpiLedger::DEAD_INDEXES.len() {
        match wait_for_read_quiet(&ledger, &stop, read_quiet_secs, &now_fn) {
            Some(true) => {}
            Some(false) | None => return,
        }
        match ledger.drop_next_dead_index() {
            Ok(Some(name)) => {
                log::debug!("[kpi] dropped superseded index {name}");
            }
            Ok(None) => break,
            Err(error) => {
                log::warn!("[kpi] dead index cleanup failed: {error}");
                break;
            }
        }
        if wait_for_stop_or_timeout(&stop, batch_yield) {
            return;
        }
    }
    let now_secs = now_fn();
    let mut total_pruned = 0u64;
    for _ in 0..MAX_PRUNE_BATCHES_PER_PASS {
        if *stop.0.lock() {
            break;
        }
        match ledger.prune_unread_events(now_secs, PRUNE_BATCH_SIZE) {
            Ok(deleted) => {
                total_pruned += deleted;
                if deleted < PRUNE_BATCH_SIZE as u64 {
                    break;
                }
            }
            Err(error) => {
                log::warn!("[kpi] retention prune failed: {error}");
                break;
            }
        }
        if wait_for_stop_or_timeout(&stop, batch_yield) {
            return;
        }
    }
    if total_pruned > 0 {
        log::debug!("[kpi] pruned {total_pruned} unread unattributed coordination events");
    }
}

type AuditReply = SyncSender<Result<UsageAuditReport, String>>;

/// Receives the distinct plan ids of one committed batch; unattributed rows add none.
pub type CommitListener = Box<dyn Fn(Vec<String>) + Send + Sync>;

struct RecorderInner {
    tx: Option<Sender<KpiCommand>>,
    worker: parking_lot::Mutex<Option<std::thread::JoinHandle<()>>>,
    on_commit: Arc<OnceLock<CommitListener>>,
    /// Read side for callers that project ledger aggregates; writes stay on the thread.
    ledger: Arc<KpiLedger>,
    providers: Arc<OnceLock<Arc<crate::agent::registry::AgentRegistry>>>,
    maintenance: parking_lot::Mutex<Option<MaintenanceTask>>,
}

impl RecorderInner {
    fn tx(&self) -> &Sender<KpiCommand> {
        self.tx
            .as_ref()
            .expect("recorder sender lives until final drop")
    }
}

impl Drop for RecorderInner {
    fn drop(&mut self) {
        drop(self.maintenance.get_mut().take());
        drop(self.tx.take());
        if let Some(worker) = self.worker.get_mut().take() {
            if worker.join().is_err() {
                log::warn!("[kpi] ledger worker panicked during shutdown");
            }
        }
    }
}

/// Cheap to clone; a disabled recorder holds no channel, no thread and no db file.
#[derive(Clone, Default)]
pub struct KpiRecorder {
    inner: Option<Arc<RecorderInner>>,
    /// Set when the flag was on but the ledger would not open, so a not-recording
    /// surface reports that failure instead of telling the owner to turn on a live setting.
    open_error: Option<Arc<str>>,
}

impl KpiRecorder {
    pub fn disabled() -> Self {
        Self::default()
    }

    /// Opens (and creates) the ledger only when the flag is on — a disabled instance
    /// touches no disk at all.
    pub fn from_config(
        config: &crate::config::schema::AppConfig,
        data_dir: &std::path::Path,
    ) -> Self {
        Self::open_from_config(config, data_dir, None)
    }

    /// [`Self::from_config`] plus the usage history this recorder stamps facts from.
    pub fn from_config_with_quota(
        config: &crate::config::schema::AppConfig,
        data_dir: &std::path::Path,
        quota: codeterm_usage::UsageStoreHandle,
    ) -> Self {
        Self::open_from_config(config, data_dir, Some(quota))
    }

    fn open_from_config(
        config: &crate::config::schema::AppConfig,
        data_dir: &std::path::Path,
        quota: Option<codeterm_usage::UsageStoreHandle>,
    ) -> Self {
        if !crate::agent::kpi_ledger::kpi_ledger_enabled(config) {
            return Self::disabled();
        }
        match KpiLedger::open(data_dir) {
            Ok(ledger) => {
                let recorder = Self::open_ledger(Arc::new(ledger), quota);
                recorder.start_background_maintenance();
                recorder
            }
            Err(e) => {
                log::warn!("[kpi] ledger open failed: {} — KPI collection disabled", e);
                Self {
                    inner: None,
                    open_error: Some(Arc::from(e)),
                }
            }
        }
    }

    /// True only for the configured-on-but-unopenable case; an opt-out reads false.
    pub fn open_failed(&self) -> bool {
        self.open_error.is_some()
    }

    /// The host's own text for why a configured ledger did not open.
    pub fn open_error(&self) -> Option<&str> {
        self.open_error.as_deref()
    }

    pub fn with_ledger(ledger: Arc<KpiLedger>) -> Self {
        Self::open_ledger(ledger, None)
    }

    /// Same ledger thread as [`Self::with_ledger`], with this instance's usage history
    /// for quota stamps. Tests pass their own store; production passes the service store.
    pub fn with_quota(ledger: Arc<KpiLedger>, quota: codeterm_usage::UsageStoreHandle) -> Self {
        Self::open_ledger(ledger, Some(quota))
    }

    fn open_ledger(
        ledger: Arc<KpiLedger>,
        quota: Option<codeterm_usage::UsageStoreHandle>,
    ) -> Self {
        let reader = Arc::clone(&ledger);
        let on_commit: Arc<OnceLock<CommitListener>> = Arc::default();
        let listener = Arc::clone(&on_commit);
        let providers = Arc::new(OnceLock::<Arc<crate::agent::registry::AgentRegistry>>::new());
        let parser_providers = providers.clone();
        let (tx, rx) = channel::<KpiCommand>();
        let quota_store = quota;
        let worker = std::thread::Builder::new()
            .name("kpi-ledger".into())
            .spawn(move || {
                let mut ingestor = UsageIngestor::default();
                let mut pending: Vec<KpiEventInput> = Vec::new();
                while let Ok(first) = rx.recv() {
                    let mut committed = Committed::default();
                    // Whatever else is already queued joins this commit; the loop never
                    // waits for a batch to fill.
                    for cmd in std::iter::once(first).chain(rx.try_iter()) {
                        match cmd {
                            KpiCommand::Event(event) => pending.push(event),
                            KpiCommand::RuntimeUsage {
                                mut candidate,
                                refused,
                            } => {
                                flush(&ledger, &mut pending, &mut committed);
                                let fact_ms = super::quota_stamp::fact_time_ms(
                                    candidate.event.timestamp,
                                    candidate.ts_end_ms,
                                );
                                super::quota_stamp::stamp_fact(
                                    quota_store.as_deref(),
                                    &mut candidate.event,
                                    fact_ms,
                                );
                                if let Some(session_id) = candidate.session_id.as_deref() {
                                    match ledger.claim_usage_session_source(
                                        &candidate.event.provider,
                                        session_id,
                                        codeterm_plugin::token_usage::UsageAccounting::RuntimeTurn,
                                    ) {
                                        Ok(true) => {}
                                        Ok(false) => continue,
                                        Err(error) => {
                                            log::warn!(
                                                "[kpi] runtime source ownership failed: {error}"
                                            );
                                            continue;
                                        }
                                    }
                                }
                                let written = match refused {
                                    Some(reason) => {
                                        ledger.reject_usage_candidate(&candidate, reason)
                                    }
                                    None => ledger.record_usage_candidate(&candidate),
                                };
                                if let Err(error) = written {
                                    log::warn!("[kpi] runtime usage fact write failed: {error}");
                                }
                                if refused.is_some() {
                                    continue;
                                }
                                match ledger.record_runtime_usage(&candidate.event) {
                                    Ok(()) => committed.record(&[candidate.event]),
                                    Err(error) => {
                                        log::warn!("[kpi] runtime usage archive failed: {error}")
                                    }
                                }
                            }
                            KpiCommand::Ingest {
                                source,
                                attribution,
                            } => {
                                flush(&ledger, &mut pending, &mut committed);
                                ingest_into_ledger(
                                    &ledger,
                                    &mut ingestor,
                                    &source,
                                    None,
                                    &attribution,
                                    &mut committed,
                                    parser_providers.get(),
                                    quota_store.as_deref(),
                                );
                            }
                            KpiCommand::Bind(bindings) => {
                                flush(&ledger, &mut pending, &mut committed);
                                super::bindings::register(&ledger, &bindings);
                            }
                            KpiCommand::IngestTab {
                                tab_id,
                                attribution,
                            } => {
                                flush(&ledger, &mut pending, &mut committed);
                                super::bindings::ingest_tab(
                                    &ledger,
                                    &mut ingestor,
                                    &tab_id,
                                    &attribution,
                                    &mut committed,
                                    parser_providers.get(),
                                    quota_store.as_deref(),
                                );
                            }
                            KpiCommand::CatchUp => {
                                flush(&ledger, &mut pending, &mut committed);
                                super::bindings::catch_up(
                                    &ledger,
                                    &mut ingestor,
                                    &mut committed,
                                    parser_providers.get(),
                                    quota_store.as_deref(),
                                );
                            }
                            KpiCommand::Audit { history, reply } => {
                                flush(&ledger, &mut pending, &mut committed);
                                let report = super::bindings::audit(
                                    &ledger,
                                    &history,
                                    parser_providers.get(),
                                );
                                let _ = reply.send(report);
                            }
                            KpiCommand::RebuildUsage(reply) => {
                                flush(&ledger, &mut pending, &mut committed);
                                // Bound sources are read through their end first, so the
                                // re-derivation below covers every response they hold.
                                super::bindings::catch_up(
                                    &ledger,
                                    &mut ingestor,
                                    &mut committed,
                                    parser_providers.get(),
                                    quota_store.as_deref(),
                                );
                                let outcome = super::rebuild::rebuild_usage(
                                    &ledger,
                                    &mut ingestor,
                                    parser_providers.get(),
                                    quota_store.as_deref(),
                                );
                                if let Ok(outcome) = &outcome {
                                    committed.touch(outcome.plans.iter().cloned());
                                }
                                let _ = reply.send(outcome);
                            }
                            KpiCommand::Drain(ack) => {
                                flush(&ledger, &mut pending, &mut committed);
                                committed.notify(&listener);
                                let _ = ack.send(());
                            }
                            #[cfg(any(test, feature = "test-support"))]
                            KpiCommand::Shutdown => {
                                flush(&ledger, &mut pending, &mut committed);
                                committed.notify(&listener);
                                return;
                            }
                        }
                    }
                    flush(&ledger, &mut pending, &mut committed);
                    committed.notify(&listener);
                }
            })
            .expect("spawn kpi-ledger thread");
        Self {
            inner: Some(Arc::new(RecorderInner {
                tx: Some(tx),
                worker: parking_lot::Mutex::new(Some(worker)),
                on_commit,
                ledger: reader,
                providers,
                maintenance: parking_lot::Mutex::new(None),
            })),
            open_error: None,
        }
    }

    /// Installs the one commit listener; a later call is ignored.
    pub fn on_commit(&self, listener: impl Fn(Vec<String>) + Send + Sync + 'static) {
        if let Some(inner) = &self.inner {
            let _ = inner.on_commit.set(Box::new(listener));
        }
    }

    fn start_background_maintenance(&self) {
        if let Some(inner) = &self.inner {
            let mut slot = inner.maintenance.lock();
            if slot.is_none() {
                *slot = MaintenanceTask::spawn(Arc::clone(&inner.ledger));
            }
        }
    }

    /// `None` when the flag is off — the caller then renders its not-recording state
    /// instead of falling back to any other source.
    pub fn ledger(&self) -> Option<Arc<KpiLedger>> {
        self.inner.as_ref().map(|inner| Arc::clone(&inner.ledger))
    }

    /// Stops background threads and closes `kpi.db` so Windows test fixtures can remove
    /// their temp dir even while detached service clones outlive the fixture.
    #[cfg(any(test, feature = "test-support"))]
    pub fn shutdown_for_test(&self) -> Result<(), String> {
        let Some(inner) = &self.inner else {
            return Ok(());
        };
        drop(inner.maintenance.lock().take());
        let _ = inner.tx().send(KpiCommand::Shutdown);
        if let Some(worker) = inner.worker.lock().take() {
            if worker.join().is_err() {
                return Err("kpi ledger worker panicked during fixture shutdown".into());
            }
        }
        inner.ledger.release_file()
    }

    /// Choke points must gate attribution work on this — when off, nothing is resolved.
    pub fn is_enabled(&self) -> bool {
        self.inner.is_some()
    }

    pub fn record(&self, event: KpiEventInput) {
        if let Some(inner) = &self.inner {
            let _ = inner.tx().send(KpiCommand::Event(event));
        }
    }

    pub fn set_provider_registry(&self, providers: Arc<crate::agent::registry::AgentRegistry>) {
        if let Some(inner) = &self.inner {
            let _ = inner.providers.set(providers);
        }
    }

    pub fn record_runtime_usage(&self, candidate: UsageCandidate, refused: Option<&'static str>) {
        if let Some(inner) = &self.inner {
            let _ = inner
                .tx()
                .send(KpiCommand::RuntimeUsage { candidate, refused });
        }
    }

    pub fn request_ingest(&self, source: UsageSource, attribution: KpiAttribution) {
        if let Some(inner) = &self.inner {
            let _ = inner.tx().send(KpiCommand::Ingest {
                source,
                attribution: Box::new(attribution),
            });
        }
    }

    pub fn register_bindings(&self, bindings: Vec<UsageBinding>) {
        if bindings.is_empty() {
            return;
        }
        if let Some(inner) = &self.inner {
            let _ = inner.tx().send(KpiCommand::Bind(bindings));
        }
    }

    pub fn request_tab_ingest(&self, tab_id: &str, attribution: KpiAttribution) {
        if let Some(inner) = &self.inner {
            let _ = inner.tx().send(KpiCommand::IngestTab {
                tab_id: tab_id.to_string(),
                attribution: Box::new(attribution),
            });
        }
    }

    pub fn request_catch_up(&self) {
        if let Some(inner) = &self.inner {
            let _ = inner.tx().send(KpiCommand::CatchUp);
        }
    }

    /// Runs on the ledger thread so transcript counts and ledger rows are read together.
    pub fn usage_audit(&self, history: Vec<UsageBinding>) -> Result<UsageAuditReport, String> {
        let Some(inner) = &self.inner else {
            return Err("kpi ledger is not recording".to_string());
        };
        let (reply_tx, reply_rx) = sync_channel(1);
        inner
            .tx()
            .send(KpiCommand::Audit {
                history,
                reply: reply_tx,
            })
            .map_err(|_| "kpi ledger thread stopped".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "kpi ledger thread stopped".to_string())?
    }

    /// Blocks until the ledger thread has re-derived the token rows of every recorded source.
    pub fn rebuild_usage(&self) -> Result<UsageRebuildOutcome, String> {
        let Some(inner) = &self.inner else {
            return Err("kpi ledger is not recording".to_string());
        };
        let (reply_tx, reply_rx) = sync_channel(1);
        inner
            .tx()
            .send(KpiCommand::RebuildUsage(reply_tx))
            .map_err(|_| "kpi ledger thread stopped".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "kpi ledger thread stopped".to_string())?
    }

    /// Blocks until every command queued before this call has been applied. The ack is an
    /// explicit ordering signal on the same FIFO channel, not a timed wait.
    pub fn drain(&self) {
        let Some(inner) = &self.inner else { return };
        let (ack_tx, ack_rx) = sync_channel::<()>(0);
        if inner.tx().send(KpiCommand::Drain(ack_tx)).is_ok() {
            let _ = ack_rx.recv();
        }
    }
}

#[derive(Default)]
pub(super) struct Committed {
    wrote: bool,
    plans: BTreeSet<String>,
}

impl Committed {
    fn record(&mut self, events: &[KpiEventInput]) {
        self.wrote |= !events.is_empty();
        self.plans
            .extend(events.iter().filter_map(|event| event.plan_id.clone()));
    }

    fn touch(&mut self, plans: impl IntoIterator<Item = String>) {
        self.wrote = true;
        self.plans.extend(plans);
    }

    fn notify(&mut self, listener: &OnceLock<CommitListener>) {
        let committed = std::mem::take(self);
        if !committed.wrote {
            return;
        }
        if let Some(listener) = listener.get() {
            listener(committed.plans.into_iter().collect());
        }
    }
}

fn flush(ledger: &KpiLedger, pending: &mut Vec<KpiEventInput>, committed: &mut Committed) {
    if pending.is_empty() {
        return;
    }
    if let Err(e) = ledger.insert_many(pending) {
        log::warn!(
            "[kpi] batch insert of {} events failed: {}",
            pending.len(),
            e
        );
    } else {
        committed.record(pending);
    }
    pending.clear();
}

/// Resumes from the ledger's persisted watermark on this source's first ingest of the
/// current process — without this, a daemon restart re-reads every session file from
/// byte/rowid zero and re-inserts every already-recorded row.
fn seed_cursor_from_ledger(ledger: &KpiLedger, ingestor: &mut UsageIngestor, source: &UsageSource) {
    if ingestor.cursor(source).is_some() {
        return;
    }
    let key = source.key();
    match ledger.load_usage_cursor(&key) {
        Ok(Some(state)) => ingestor.seed_cursor(source, UsageCursor::from_persisted(state)),
        Ok(None) => {}
        Err(e) => log::warn!("[kpi] usage cursor load {} failed: {}", key, e),
    }
}

/// Reject reason for a response whose transcript offers no request input before it.
pub const REASON_NO_INPUT_ANCHOR: &str = "no_input_anchor";

/// `(start, end)` in epoch milliseconds: the last request-bearing input before the
/// response to the response's last line. Block-to-block gaps inside the response are
/// not generation time. Records without millisecond stamps fall back to their observed
/// seconds. No input anchor, or no positive span, is `None`.
pub(super) fn response_span_ms(record: &UsageRecord) -> Option<(u64, u64)> {
    let stamps: Vec<u64> = if record.stamps_ms.is_empty() {
        record.observed.iter().map(|(ts, _)| ts * 1000).collect()
    } else {
        record.stamps_ms.clone()
    };
    let end = *stamps.iter().max()?;
    let start = record.input_stamp_ms?;
    (end > start).then_some((start, end))
}

/// Token rows require reported tokens and a complete settle envelope; empty totals skip.
fn usage_event(
    attribution: &KpiAttribution,
    record: &UsageRecord,
    quota: Option<&codeterm_usage::UsageStore>,
) -> Option<KpiEventInput> {
    match usage_candidate(attribution, record, quota)? {
        (event, None) => Some(event),
        (_, Some(reason)) => {
            log::warn!("[kpi] transcript token_usage refused: incomplete envelope ({reason})");
            None
        }
    }
}

/// The event plus the first envelope gap, if any; `None` for records that are not usage.
fn usage_candidate(
    attribution: &KpiAttribution,
    record: &UsageRecord,
    quota: Option<&codeterm_usage::UsageStore>,
) -> Option<(KpiEventInput, Option<&'static str>)> {
    match record.tokens {
        Some(tokens) if tokens.total() > 0 => {
            let mut stamped = attribution.clone();
            let span = response_span_ms(record);
            stamped.duration_ms = span.map(|(start, end)| end - start);
            let ts_end = span.map(|(_, end)| end / 1000);
            let reason = if stamped.tab_id.is_empty() && stamped.role.is_none() {
                Some(REASON_UNBOUND_BACKGROUND)
            } else {
                stamped.token_usage_refuse_reason().map(|reason| {
                    if span.is_none() && reason == "duration_ms" {
                        REASON_NO_INPUT_ANCHOR
                    } else {
                        reason
                    }
                })
            };
            let mut event = stamped.token_event_at(
                tokens,
                ts_end.unwrap_or(record.timestamp),
                record.key.clone(),
            );
            let at_ms =
                super::quota_stamp::fact_time_ms(record.timestamp, span.map(|(_, end)| end));
            super::quota_stamp::stamp_fact(quota, &mut event, at_ms);
            Some((event, reason))
        }
        Some(_) => None,
        None => Some((
            KpiEventInput {
                dedup_key: Some(record.key.clone()),
                ..attribution.event_at(KpiEventKind::Compaction, 0, record.timestamp)
            },
            None,
        )),
    }
}

/// Usage fact/reject rows for the same records `usage_event` turns into ledger events.
fn record_usage_facts(
    ledger: &KpiLedger,
    attribution: &KpiAttribution,
    source: &UsageSource,
    records: &[UsageRecord],
    quota: Option<&codeterm_usage::UsageStore>,
) {
    for record in records {
        let Some((event, reason)) = usage_candidate(attribution, record, quota) else {
            continue;
        };
        if event.kind != KpiEventKind::TokenUsage {
            continue;
        }
        let ts_end_ms = response_span_ms(record).map(|(_, end)| end);
        let candidate = UsageCandidate {
            event,
            session_id: source.session_id.clone().or_else(|| Some(source.key())),
            response_id: Some(record.key.clone()),
            ts_end_ms,
        };
        let written = match reason {
            Some(reason) => ledger.reject_usage_candidate(&candidate, reason),
            None => ledger.record_usage_candidate(&candidate),
        };
        if let Err(e) = written {
            log::warn!("[kpi] usage fact write failed: {e}");
        }
    }
}

/// `bound_session` is the provider session a per-session file belongs to; it owns the
/// accounting authority when the source itself carries no session scope.
pub(super) fn ingest_into_ledger(
    ledger: &KpiLedger,
    ingestor: &mut UsageIngestor,
    source: &UsageSource,
    bound_session: Option<&str>,
    attribution: &KpiAttribution,
    committed: &mut Committed,
    providers: Option<&Arc<crate::agent::registry::AgentRegistry>>,
    quota: Option<&codeterm_usage::UsageStore>,
) {
    let owner_session = source.session_id.as_deref().or(bound_session);
    if let Some(session_id) = owner_session {
        match ledger.usage_session_source(&attribution.provider, session_id) {
            Ok(Some(codeterm_plugin::token_usage::UsageAccounting::RuntimeTurn)) => return,
            Ok(_) => {}
            Err(error) => {
                log::warn!("[kpi] transcript source ownership failed: {error}");
                return;
            }
        }
    }
    if let Err(error) = ledger.remember_usage_provider(&source.key(), &attribution.provider) {
        log::warn!("[kpi] source ownership failed: {error}");
        return;
    }
    seed_cursor_from_ledger(ledger, ingestor, source);
    let cursor_before = ingestor.cursor(source);
    let parsed = match providers {
        Some(registry) => match registry.provider_arc(&attribution.provider) {
            Some(provider) => {
                let now = super::attribution::now_epoch_secs();
                ingestor.ingest_with_parser(
                    source,
                    &|record| provider.parse_usage_record(record, now),
                    provider
                        .usage_sql_query(source.session_id.is_some())
                        .as_deref(),
                )
            }
            None => Err(format!(
                "usage provider {} unavailable",
                attribution.provider
            )),
        },
        None => ingestor.ingest(source),
    };
    let batch = match parsed {
        Ok(batch) => batch,
        Err(e) => {
            log::warn!("[kpi] usage ingest {} failed: {}", source.path.display(), e);
            return;
        }
    };
    let cursor = ingestor.cursor(source).unwrap_or_default();
    if batch.is_empty() && cursor_before == Some(cursor) {
        return;
    }
    // The cursor commits past every byte this pass read, so consumed but unrecorded
    // usage is gone for good and must be logged, whether unreadable or merely empty.
    if batch.unreadable_lines > 0 {
        log::warn!(
            "[kpi] {}: {} unreadable lines in {} consumed bytes; their usage is unrecoverable",
            source.path.display(),
            batch.unreadable_lines,
            batch.consumed
        );
    } else if batch.consumed_without_recording() {
        log::debug!(
            "[kpi] {}: consumed {} bytes carrying no usage record",
            source.path.display(),
            batch.consumed
        );
    }
    let events: Vec<KpiEventInput> = batch
        .records
        .iter()
        .filter_map(|record| usage_event(attribution, record, quota))
        .collect();
    // A transcript that reported usage owns its session even when every row is refused.
    let reported_usage = batch
        .records
        .iter()
        .any(|record| record.tokens.is_some_and(|tokens| tokens.total() > 0));
    if reported_usage {
        if let Some(session_id) = owner_session {
            match ledger.claim_usage_session_source(
                &attribution.provider,
                session_id,
                codeterm_plugin::token_usage::UsageAccounting::Transcript,
            ) {
                Ok(true) => {}
                Ok(false) => {
                    ingestor.forget(source);
                    return;
                }
                Err(error) => {
                    ingestor.forget(source);
                    log::warn!("[kpi] transcript source ownership failed: {error}");
                    return;
                }
            }
        }
    }
    record_usage_facts(ledger, attribution, source, &batch.records, quota);
    match ledger.insert_usage_batch(&events, &source.key(), cursor.persisted()) {
        Ok(()) => committed.record(&events),
        Err(e) => {
            ingestor.forget(source);
            log::warn!("[kpi] usage insert failed: {}", e);
        }
    }
}

#[cfg(test)]
mod maintenance_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::kpi_ledger::{identity_missing, TokenCounts};
    use crate::multiplexer::types::AgentRole;

    fn tokens() -> TokenCounts {
        TokenCounts {
            input: 10,
            uncached_input: 8,
            output: 2,
        }
    }

    fn settle_attribution(duration_ms: Option<u64>) -> KpiAttribution {
        let mut attribution = KpiAttribution::for_tab("tab-obs")
            .plan(Some(identity_missing::NO_PLAN.into()), None)
            .role(Some(AgentRole::Worker), None)
            .provider(Some("fixture-provider".into()))
            .model(Some("fixture-model".into()))
            .workspace(Some("ws-obs".into()))
            .team(Some(identity_missing::NO_TEAM.into()))
            .effort(Some(identity_missing::EFFORT_NOT_REPORTED.into()))
            .work_unit(Some("tab:tab-obs".into()))
            .duration_ms(duration_ms);
        attribution.mark_quota_stamped();
        attribution
    }

    #[test]
    fn observed_duration_span_requires_positive_time() {
        let single = UsageRecord {
            timestamp: 100,
            key: "usage:line:single".into(),
            tokens: Some(tokens()),
            observed: vec![(100, tokens())],
            input_stamp_ms: None,
            stamps_ms: Vec::new(),
        };
        assert_eq!(response_span_ms(&single), None);

        let spanned = UsageRecord {
            timestamp: 110,
            key: "usage:response:span".into(),
            tokens: Some(tokens()),
            observed: vec![(100, tokens()), (110, tokens())],
            input_stamp_ms: Some(90_000),
            stamps_ms: Vec::new(),
        };
        assert_eq!(response_span_ms(&spanned), Some((90_000, 110_000)));
    }

    #[test]
    fn observed_duration_usage_event_skips_single_snapshot_zero() {
        let record = UsageRecord {
            timestamp: 100,
            key: "usage:line:zero-span".into(),
            tokens: Some(tokens()),
            observed: vec![(100, tokens())],
            input_stamp_ms: None,
            stamps_ms: Vec::new(),
        };
        assert!(
            usage_event(&settle_attribution(None), &record, None).is_none(),
            "single-snapshot span must not insert duration_ms=0"
        );
        assert!(
            usage_event(&settle_attribution(Some(0)), &record, None).is_none(),
            "Some(0) prestamp must still refuse"
        );
    }

    #[test]
    fn observed_duration_usage_event_ignores_prestamp_and_keeps_response_local_span() {
        let first = UsageRecord {
            timestamp: 110,
            key: "usage:response:a".into(),
            tokens: Some(tokens()),
            observed: vec![(100, tokens()), (110, tokens())],
            input_stamp_ms: Some(100_000),
            stamps_ms: Vec::new(),
        };
        let second = UsageRecord {
            timestamp: 500,
            key: "usage:response:b".into(),
            tokens: Some(tokens()),
            observed: vec![(480, tokens()), (500, tokens())],
            input_stamp_ms: Some(480_000),
            stamps_ms: Vec::new(),
        };
        let wall = settle_attribution(Some(7_200_000));
        let a = usage_event(&wall, &first, None).expect("inserts");
        let b = usage_event(&wall, &second, None).expect("inserts");
        assert_eq!((a.duration_ms, a.timestamp), (Some(10_000), 110));
        assert_eq!((b.duration_ms, b.timestamp), (Some(20_000), 500));
    }

    #[test]
    fn observed_duration_single_line_response_starts_at_preceding_event() {
        let record = |preceded_by: Option<u64>| UsageRecord {
            timestamp: 130,
            key: "usage:response:one-line".into(),
            tokens: Some(tokens()),
            observed: vec![(130, tokens())],
            input_stamp_ms: preceded_by.map(|s: u64| s * 1000),
            stamps_ms: Vec::new(),
        };
        let event =
            usage_event(&settle_attribution(None), &record(Some(100)), None).expect("inserts");
        assert_eq!((event.duration_ms, event.timestamp), (Some(30_000), 130));
        assert!(usage_event(&settle_attribution(None), &record(None), None).is_none());
        assert!(usage_event(&settle_attribution(None), &record(Some(130)), None).is_none());
        assert!(usage_event(&settle_attribution(None), &record(Some(140)), None).is_none());
    }

    #[test]
    fn observed_duration_same_second_pair_keeps_millisecond_duration() {
        let record = UsageRecord {
            timestamp: 130,
            key: "usage:response:same-second".into(),
            tokens: Some(tokens()),
            observed: vec![(130, tokens())],
            stamps_ms: vec![130_834],
            input_stamp_ms: Some(130_100),
        };
        let event = usage_event(&settle_attribution(None), &record, None).expect("inserts");
        assert_eq!((event.duration_ms, event.timestamp), (Some(734), 130));
        assert_eq!(response_span_ms(&record), Some((130_100, 130_834)));
    }
}

use super::{
    engine::Session,
    events,
    model::{ItemCache, RuntimeFailure, RuntimePhase, REREADABLE_CACHE_ROWS},
};
use crate::service::tab_chat::chatbackend_history::{
    self,
    retained::{self, LoadedRows, RetainedPage},
    ChatBackendHistory,
};
use crate::service::tab_chat::runtime_stored::bootstrap_origin;
use codeterm_plugin::agent_runtime::{AgentRuntimeCapability, RuntimeContext};
use codeterm_types::agent::chat_types::ChatMsg;
use parking_lot::Mutex;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
};

/// Shortest gap between mid-turn appends to the session log, which bounds what a
/// crash can lose without a sync for every streamed row.
const ARCHIVE_TICK_MS: u64 = 5_000;

mod archive;
pub(super) use archive::{older_session_rows, session_page_at_id};
mod epoch_log;
mod pressure;
pub(crate) use epoch_log::cleanup_epoch_logs;
pub(crate) use epoch_log::{has_epoch_log, start_epoch_log};
pub(super) use pressure::pressure_checkpoint;

struct ArchiveWriter {
    path: PathBuf,
    log: ChatBackendHistory,
}

#[derive(Default)]
pub(super) struct TranscriptIo {
    read_failed: AtomicBool,
    write_failed: AtomicBool,
    archive_failed: AtomicBool,
    handoff_saved: AtomicBool,
    archive: Mutex<Option<ArchiveWriter>>,
    epoch_log: Mutex<Option<epoch_log::EpochLog>>,
    pending_withdrawals: Mutex<archive::Withdrawals>,
    last_archive_tick_ms: AtomicU64,
    archive_running: AtomicBool,
    archive_progress: tokio::sync::Notify,
    archive_wait_failed_epoch: Mutex<Option<String>>,
}

impl TranscriptIo {
    /// Append the rows changed since the last call. The writer lock spans taking
    /// and writing them, so a later append can never land older row versions.
    fn append_archive(
        &self,
        cache: &Mutex<ItemCache>,
        path: &Path,
        rotated: &Path,
        rotate_at: u64,
        tab: &str,
    ) {
        let mut writer = self.archive.lock();
        if let Err(error) = self.flush_archive(&mut writer, cache, path, rotated, rotate_at, None) {
            warn_once(&self.archive_failed, tab, "archive", error);
        }
    }

    /// Records `row` as taken back, with its order number, so its gap never reads as lost history.
    fn withdraw(
        &self,
        [rotated, _, path]: &[PathBuf; 3],
        row: Option<ChatMsg>,
        id: &str,
    ) -> std::io::Result<()> {
        let mut writer = self.archive.lock();
        let log = archive_log(
            &mut writer,
            path,
            rotated,
            chatbackend_history::ARCHIVE_ROTATE_BYTES,
        )?;
        if let Some(row) = row {
            log.try_upsert(&[bounded_row(row).0])?;
        }
        log.remove(id);
        Ok(())
    }

    fn read_rows(&self, path: &Path, tab: &str) -> Vec<ChatMsg> {
        match chatbackend_history::try_read_messages(path) {
            Ok(rows) => rows,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => {
                warn_once(&self.read_failed, tab, "restore", error);
                Vec::new()
            }
        }
    }

    fn write_rows(&self, writer: &mut ChatBackendHistory, rows: Vec<ChatMsg>, tab: &str) {
        if let Err(error) = writer.snapshot(rows) {
            warn_once(&self.write_failed, tab, "persist", error);
        }
    }
}

/// The session log at `path`, opened anew when the writer still belongs to another thread.
fn archive_log<'a>(
    writer: &'a mut Option<ArchiveWriter>,
    path: &Path,
    rotated: &Path,
    rotate_at: u64,
) -> std::io::Result<&'a mut ChatBackendHistory> {
    if writer.as_ref().is_some_and(|current| current.path != path) {
        *writer = None;
    }
    let full = match std::fs::metadata(path) {
        Ok(metadata) => metadata.len() >= rotate_at,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    if full {
        *writer = None;
        // Windows refuses while a reader has the file open: the log grows on and the next append tries again.
        if let Err(error) = std::fs::rename(path, rotated) {
            log::debug!("[runtime-transcript] rotation put off: {error}");
        }
    }
    let current = writer.get_or_insert_with(|| ArchiveWriter {
        path: path.to_path_buf(),
        log: ChatBackendHistory::open_at(path.to_path_buf()),
    });
    Ok(&mut current.log)
}

fn warn_once(flag: &AtomicBool, tab: &str, operation: &str, error: impl std::fmt::Display) {
    if !flag.swap(true, Ordering::Relaxed) {
        log::warn!("[runtime-transcript] tab={tab} {operation} failed; continuing: {error}");
    }
}

fn same_binding(current: &RuntimeContext, expected: &RuntimeContext) -> bool {
    current.epoch == expected.epoch
        && current.thread_id == expected.thread_id
        && current.binding_nonce == expected.binding_nonce
        && current.cwd == expected.cwd
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FallbackMirrorFlush {
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SwitchFallbackMirror {
    Flushed(FallbackMirrorFlush),
    PostStopFailed(String),
}

pub(crate) fn enabled(capability: &AgentRuntimeCapability) -> bool {
    !capability.stored_history
        && !capability
            .request_methods
            .get("readHistory")
            .is_some_and(|methods| !methods.is_empty())
}

pub(crate) fn uses_fallback_mirror(capability: &AgentRuntimeCapability) -> bool {
    !capability.stored_history && !enabled(capability)
}

pub(super) fn is_fallback_mirror_session(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| uses_fallback_mirror(&capability))
}

fn selected(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| enabled(&capability))
}

pub(super) fn history_lost_at(session: &Session, cache: &ItemCache) -> bool {
    if cache.archive_rows_lost() {
        return true;
    }
    let epoch = cache.counting_epoch();
    if session
        .transcript_io
        .archive_wait_failed_epoch
        .lock()
        .as_deref()
        == Some(epoch)
    {
        return true;
    }
    {
        let pending = session.transcript_io.pending_withdrawals.lock();
        if pending.epoch == epoch && pending.lost {
            return true;
        }
    }
    session
        .transcript_io
        .epoch_log
        .lock()
        .as_ref()
        .is_some_and(|log| log.epoch == epoch && log.permanently_lost())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn settle_restored_row(mut row: ChatMsg, at: u64) -> (ChatMsg, bool) {
    // Whether it was already used may not have been saved, so an approval ends with its host run.
    let expired = row.system_subtype.as_deref() == Some("action_denied")
        && row
            .tool_input
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
            .is_some_and(|input| input.remove("approval").is_some());
    if row.tool_status.as_deref() != Some("running") {
        return (row, expired);
    }
    row.tool_status = Some("interrupted".into());
    row.tool_interrupted = Some(true);
    row.tool_completed_at_ms = row.tool_completed_at_ms.or(Some(at));
    (row, true)
}

#[cfg(test)]
pub(super) fn settle_restored_rows(rows: Vec<ChatMsg>, at: u64) -> Vec<ChatMsg> {
    settle_restored_rows_for_session(None, None, rows, at)
}

fn settle_restored_rows_for_session(
    provider: Option<&str>,
    thread: Option<&str>,
    rows: Vec<ChatMsg>,
    at: u64,
) -> Vec<ChatMsg> {
    super::inbound::expand_owner_digest_rows_for_session(provider, thread, rows)
        .into_iter()
        .map(|row| settle_restored_row(row, at).0)
        .collect()
}

pub(crate) fn persisted(
    provider: &str,
    thread: &str,
    capability: &AgentRuntimeCapability,
) -> std::io::Result<Option<Vec<ChatMsg>>> {
    if !enabled(capability) {
        return Ok(None);
    }
    match chatbackend_history::read_tail(&chatbackend_history::runtime_path(provider, thread)) {
        Ok(window) => Ok(Some(settle_restored_rows_for_session(
            Some(provider),
            Some(thread),
            window.keep_last(REREADABLE_CACHE_ROWS).messages,
            now_ms(),
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// The rows this host retained for one thread: its restart snapshot, else the
/// session log of a session that never settled a turn. `None` when neither exists.
pub(crate) fn retained(
    provider: &str,
    thread: &str,
    capability: &AgentRuntimeCapability,
) -> std::io::Result<Option<Vec<ChatMsg>>> {
    if !enabled(capability) {
        return Ok(None);
    }
    if let Some(rows) = persisted(provider, thread, capability)? {
        return Ok(Some(rows));
    }
    Ok(closed_rows(provider, thread)?
        .map(|mut rows| rows.split_off(rows.len().saturating_sub(REREADABLE_CACHE_ROWS))))
}

/// A thread's kept rows when this host is the record of its history; an absent
/// record is an empty conversation. `None` when the provider holds the history.
pub(super) fn kept_rows(
    provider: &str,
    thread: &str,
    capability: &AgentRuntimeCapability,
) -> std::io::Result<Option<Vec<ChatMsg>>> {
    if !enabled(capability) {
        return Ok(None);
    }
    retained(provider, thread, capability).map(|rows| Some(rows.unwrap_or_default()))
}

/// Domios-held read-only fallback mirror for provider-held runtimes (`readHistory`
/// or `storedHistory`). Returns `Ok(None)` when no non-empty mirror exists.
pub(crate) fn fallback_rows(provider: &str, thread: &str) -> std::io::Result<Option<Vec<ChatMsg>>> {
    match chatbackend_history::read_tail(&chatbackend_history::runtime_fallback_path(
        provider, thread,
    )) {
        Ok(window) => {
            let rows = settle_restored_rows_for_session(
                Some(provider),
                Some(thread),
                window.keep_last(REREADABLE_CACHE_ROWS).messages,
                now_ms(),
            );
            Ok((!rows.is_empty()).then_some(rows))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn session_unloaded(worker: &Session) -> bool {
    matches!(worker.state.lock().phase, RuntimePhase::Unloaded { .. })
}

fn persist_fallback_checked(worker: &Session) -> Result<Option<FallbackMirrorFlush>, String> {
    let context = worker.context.lock().clone();
    let Some(thread) = context.thread_id.as_deref() else {
        return Ok(None);
    };
    let has_older = worker.older_history.available(worker);
    let shared = ChatBackendHistory::runtime_fallback_shared(&worker.provider, thread);
    let weak = Arc::downgrade(&shared);
    let outcome = {
        let mut history = shared.lock();
        let (tail, cache_truncated) = {
            let cache = worker.cache.lock();
            let count = cache.rows().len();
            (
                cache.tail(REREADABLE_CACHE_ROWS),
                cache.has_evicted() || count > REREADABLE_CACHE_ROWS,
            )
        };
        let (rows, bytes_truncated) = bounded_rows_checked(tail);
        if !same_binding(&worker.context.lock(), &context) {
            Err(
                "provider_switch_superseded: source transcript binding changed during flush"
                    .to_owned(),
            )
        } else if rows.is_empty() {
            Ok(None)
        } else {
            match history.snapshot(rows) {
                Ok(()) => Ok(Some(FallbackMirrorFlush {
                    truncated: has_older || cache_truncated || bytes_truncated,
                })),
                Err(error) => Err(format!(
                    "provider_switch_history_unavailable: source transcript mirror flush failed: {error}"
                )),
            }
        }
    };
    drop(shared);
    if session_unloaded(worker) {
        ChatBackendHistory::release_runtime_if_same(&worker.provider, thread, &weak);
    }
    outcome
}

pub(super) async fn flush_switch_fallback_mirror(
    session: &Arc<Session>,
) -> Result<Option<FallbackMirrorFlush>, String> {
    let worker = session.clone();
    tokio::task::spawn_blocking(move || persist_fallback_checked(&worker))
        .await
        .map_err(|error| {
            format!(
                "provider_switch_history_unavailable: source transcript mirror flush task failed: {error}"
            )
        })?
}

fn persist_fallback_now(worker: &Session) {
    let context = worker.context.lock().clone();
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    let shared = ChatBackendHistory::runtime_fallback_shared(&worker.provider, thread);
    let weak = Arc::downgrade(&shared);
    {
        let mut history = shared.lock();
        let rows = bounded_rows(worker.cache.lock().tail(REREADABLE_CACHE_ROWS));
        let current = !rows.is_empty() && {
            let current = worker.context.lock();
            same_binding(&current, &context)
        };
        if current {
            worker
                .transcript_io
                .write_rows(&mut history, rows, &context.tab_id);
        }
    }
    drop(shared);
    if session_unloaded(worker) {
        ChatBackendHistory::release_runtime_if_same(&worker.provider, thread, &weak);
    }
}

pub(crate) fn schedule_fallback_mirror(session: &Arc<Session>) {
    if selected(session) {
        return;
    }
    let worker = session.clone();
    drop(tokio::task::spawn_blocking(move || {
        persist_fallback_now(&worker)
    }));
}

async fn persist_fallback(session: &Arc<Session>) {
    let worker = session.clone();
    if let Err(error) = tokio::task::spawn_blocking(move || persist_fallback_now(&worker)).await {
        let tab = session.context.lock().tab_id.clone();
        warn_once(
            &session.transcript_io.write_failed,
            &tab,
            "fallback mirror",
            error,
        );
    }
}

/// The host's own durable transcript for one thread, when the runtime keeps it.
/// `None` means the record is absent from this host's authority or unreadable.
pub(super) fn durable_rows(
    provider: &str,
    thread: &str,
    capability: &AgentRuntimeCapability,
) -> Option<Vec<ChatMsg>> {
    if !enabled(capability) {
        return None;
    }
    match chatbackend_history::read_tail(&chatbackend_history::runtime_path(provider, thread)) {
        Ok(window) => Some(window.messages),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
        Err(_) => None,
    }
}

/// Where one host-kept session's rows are, oldest file first: the rotated log, the
/// restart snapshot and the current log.
fn retained_paths(provider: &str, thread: &str) -> [PathBuf; 3] {
    [
        chatbackend_history::archive_rotated_path(provider, thread),
        chatbackend_history::runtime_path(provider, thread),
        chatbackend_history::archive_path(provider, thread),
    ]
}

/// Every retained row of one host-kept session, newest record winning. `None` when none exists.
pub(crate) fn closed_rows(provider: &str, thread: &str) -> std::io::Result<Option<Vec<ChatMsg>>> {
    retained::all(&retained_paths(provider, thread)).map(|rows| {
        rows.map(|rows| {
            settle_restored_rows_for_session(Some(provider), Some(thread), rows, now_ms())
        })
    })
}

const OLDER_PAGE_ROWS: usize = 200;

/// The page ending `skip` rows above the first `loaded` row.
#[cfg(test)]
pub(super) fn older_rows(
    paths: &[PathBuf; 3],
    loaded: &LoadedRows,
    skip: usize,
) -> std::io::Result<RetainedPage> {
    let page = retained::page_before(
        paths,
        loaded,
        skip,
        OLDER_PAGE_ROWS,
        chatbackend_history::PAGE_BYTES,
    )?;
    // Memory holds later rows only, so with no log at all the earlier ones are gone.
    let mut page = page.unwrap_or(RetainedPage {
        messages: Vec::new(),
        more: false,
        lost: true,
    });
    page.messages = settle_restored_rows(page.messages, now_ms());
    Ok(page)
}

pub(super) fn older_thread_rows(
    provider: &str,
    thread: &str,
    loaded: &LoadedRows,
    skip: usize,
) -> std::io::Result<RetainedPage> {
    let mut page = retained::page_before(
        &retained_paths(provider, thread),
        loaded,
        skip,
        OLDER_PAGE_ROWS,
        chatbackend_history::PAGE_BYTES,
    )?
    .unwrap_or(RetainedPage {
        messages: Vec::new(),
        more: false,
        lost: true,
    });
    page.messages =
        settle_restored_rows_for_session(Some(provider), Some(thread), page.messages, now_ms());
    Ok(page)
}

/// Takes back a row shown for a message that never reached the agent, from the session log too.
pub(super) fn withdraw(session: &Arc<Session>, id: &str) {
    let epoch_log = epoch_log::current(session);
    let keeps_archive = selected(session) || epoch_log.is_some();
    let row = {
        let mut cache = session.cache.lock();
        let row = cache.get(id).cloned();
        cache.withdraw(id);
        if keeps_archive {
            session
                .transcript_io
                .record_withdrawal(&cache, id, row.clone());
        }
        row
    };
    super::host_transcript::publish_retained(session);
    if epoch_log.is_some() {
        pressure::start_archive_worker(session);
        return;
    }
    let (thread, tab) = {
        let context = session.context.lock();
        (context.thread_id.clone(), context.tab_id.clone())
    };
    let Some(thread) = thread.filter(|_| keeps_archive) else {
        return;
    };
    let worker = session.clone();
    let id = id.to_owned();
    drop(tokio::task::spawn_blocking(move || {
        let io = &worker.transcript_io;
        let paths = retained_paths(&worker.provider, &thread);
        if let Err(error) = io.withdraw(&paths, row, &id) {
            warn_once(&io.archive_failed, &tab, "withdrawal", error);
        }
        // A restart before the next settled turn reads the snapshot first.
        let shared = ChatBackendHistory::runtime_shared(&worker.provider, &thread);
        let weak = Arc::downgrade(&shared);
        shared.lock().remove(&id);
        drop(shared);
        if session_unloaded(&worker) {
            ChatBackendHistory::release_runtime_if_same(&worker.provider, &thread, &weak);
        }
    }));
}

fn archive_now(worker: &Session) {
    let context = worker.context.lock().clone();
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    if let Some(log) = epoch_log::current(worker) {
        let io = &worker.transcript_io;
        let mut writer = io.archive.lock();
        if let Err(error) = io.flush_epoch_archive(&mut writer, &worker.cache, &log) {
            log.mark_write_failed(io, &worker.cache);
            warn_once(&io.archive_failed, &context.tab_id, "epoch archive", error);
        } else {
            log.mark_recovered();
        }
        return;
    }
    if !selected(worker) {
        return;
    }
    worker.transcript_io.append_archive(
        &worker.cache,
        &chatbackend_history::archive_path(&worker.provider, thread),
        &chatbackend_history::archive_rotated_path(&worker.provider, thread),
        chatbackend_history::ARCHIVE_ROTATE_BYTES,
        &context.tab_id,
    );
}

/// Flush the session log as the runtime stops. The restart snapshot stays as the
/// last settled turn left it, so restore never sees a half-finished one.
pub(crate) async fn archive(session: &Arc<Session>) {
    if !selected(session) && !has_epoch_log(session) {
        preserve_stored_handoff(session).await;
        persist_fallback(session).await;
        return;
    }
    let worker = session.clone();
    if let Err(error) = tokio::task::spawn_blocking(move || archive_now(&worker)).await {
        let tab = session.context.lock().tab_id.clone();
        warn_once(
            &session.transcript_io.archive_failed,
            &tab,
            "archive",
            error,
        );
    }
    preserve_stored_handoff(session).await;
}

fn archive_tick_due(last: &AtomicU64, now_ms: u64) -> bool {
    let previous = last.load(Ordering::Relaxed);
    now_ms.saturating_sub(previous) >= ARCHIVE_TICK_MS
        && last
            .compare_exchange(previous, now_ms, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
}

/// Mid-turn append, off the event loop and rate-limited before any other work.
pub(crate) fn archive_tick(session: &Arc<Session>) {
    let pressure = session.cache.lock().archive_pressure();
    if (!pressure && !archive_tick_due(&session.transcript_io.last_archive_tick_ms, now_ms()))
        || (!selected(session) && !has_epoch_log(session))
    {
        return;
    }
    pressure::start_archive_worker(session);
}

pub(crate) async fn restore(session: &Arc<Session>) -> Result<(), RuntimeFailure> {
    if !selected(session) {
        return Ok(());
    }
    session.cache.lock().track_archive();
    let worker = session.clone();
    let result = tokio::task::spawn_blocking(move || {
        let context = worker.context.lock().clone();
        let Some(thread) = context.thread_id.as_deref() else {
            return Ok(());
        };
        let path = chatbackend_history::runtime_path(&worker.provider, thread);
        let mut rows = worker.transcript_io.read_rows(&path, &context.tab_id);
        if rows.is_empty() {
            // A first turn that never settled left no snapshot; its rows are only in the session log.
            match older_thread_rows(&worker.provider, thread, &LoadedRows::default(), 0) {
                Ok(page) => rows = page.messages,
                Err(error) => warn_once(
                    &worker.transcript_io.read_failed,
                    &context.tab_id,
                    "restore",
                    error,
                ),
            }
        }
        bootstrap_origin::hydrate(&context, &worker.provider, &mut rows);
        let current = {
            let current = worker.context.lock();
            same_binding(&current, &context)
        };
        if !current || !worker.maps.lock().prepare_restore(&context) {
            return Err(RuntimeFailure::Superseded);
        }
        let ordinal = apply_restored_rows_with_provider(
            &worker.cache,
            &worker.maps,
            &context,
            Some(&worker.provider),
            rows,
            || {
                let current = worker.context.lock();
                same_binding(&current, &context)
            },
        )?;
        let mut current = worker.context.lock();
        if !same_binding(&current, &context) {
            return Err(RuntimeFailure::Superseded);
        }
        current.restored_row_ordinal =
            Some(ordinal.max(current.restored_row_ordinal.unwrap_or_default()));
        Ok(())
    })
    .await;
    match result {
        Ok(result) => result,
        Err(error) => {
            let tab = session.context.lock().tab_id.clone();
            warn_once(&session.transcript_io.read_failed, &tab, "restore", error);
            Ok(())
        }
    }
}

#[cfg(test)]
pub(super) fn apply_restored_rows(
    cache: &Mutex<ItemCache>,
    maps: &Mutex<events::RuntimeMaps>,
    context: &RuntimeContext,
    rows: Vec<ChatMsg>,
    is_current: impl Fn() -> bool,
) -> Result<u64, RuntimeFailure> {
    apply_restored_rows_with_provider(cache, maps, context, None, rows, is_current)
}

fn apply_restored_rows_with_provider(
    cache: &Mutex<ItemCache>,
    maps: &Mutex<events::RuntimeMaps>,
    context: &RuntimeContext,
    provider: Option<&str>,
    rows: Vec<ChatMsg>,
    is_current: impl Fn() -> bool,
) -> Result<u64, RuntimeFailure> {
    apply_restored_rows_at_with_provider(cache, maps, context, provider, rows, now_ms(), is_current)
}

#[cfg(test)]
pub(super) fn apply_restored_rows_at(
    cache: &Mutex<ItemCache>,
    maps: &Mutex<events::RuntimeMaps>,
    context: &RuntimeContext,
    rows: Vec<ChatMsg>,
    at: u64,
    is_current: impl Fn() -> bool,
) -> Result<u64, RuntimeFailure> {
    apply_restored_rows_at_with_provider(cache, maps, context, None, rows, at, is_current)
}

fn apply_restored_rows_at_with_provider(
    cache: &Mutex<ItemCache>,
    maps: &Mutex<events::RuntimeMaps>,
    context: &RuntimeContext,
    provider: Option<&str>,
    rows: Vec<ChatMsg>,
    at: u64,
    is_current: impl Fn() -> bool,
) -> Result<u64, RuntimeFailure> {
    let thread = context
        .thread_id
        .as_deref()
        .ok_or(RuntimeFailure::Superseded)?;
    if !is_current() {
        return Err(RuntimeFailure::Superseded);
    }
    let mut settled = Vec::new();
    let rows: Vec<ChatMsg> =
        super::inbound::expand_owner_digest_rows_for_session(provider, Some(thread), rows)
            .into_iter()
            .map(|row| {
                let (row, changed) = settle_restored_row(row, at);
                if changed {
                    settled.push(row.clone());
                }
                row
            })
            .collect();
    let ordinal = {
        let mut cache = cache.lock();
        cache.restore_transcript(rows.clone());
        if !settled.is_empty() {
            cache.mark_archive_rows(&settled);
        }
        cache.next_ordinal()
    };
    for row in rows {
        if !is_current() {
            return Err(RuntimeFailure::Superseded);
        }
        let mut maps = maps.lock();
        if !events::reconcile_history_current(&mut maps, context, thread, row) {
            return Err(RuntimeFailure::Superseded);
        }
    }
    Ok(ordinal)
}

pub(crate) async fn persist(session: &Arc<Session>) {
    if !selected(session) {
        if has_epoch_log(session) {
            let worker = session.clone();
            if let Err(error) = tokio::task::spawn_blocking(move || archive_now(&worker)).await {
                if let Some(log) = epoch_log::current(session) {
                    log.mark_lost();
                }
                warn_once(
                    &session.transcript_io.archive_failed,
                    &session.context.lock().tab_id,
                    "epoch archive task",
                    error,
                );
            }
        }
        preserve_stored_handoff(session).await;
        persist_fallback(session).await;
        return;
    }
    let worker = session.clone();
    let result = tokio::task::spawn_blocking(move || {
        let context = worker.context.lock().clone();
        let Some(thread) = context.thread_id.as_deref() else {
            return;
        };
        let shared = ChatBackendHistory::runtime_shared(&worker.provider, thread);
        let weak = Arc::downgrade(&shared);
        let wrote = {
            let mut history = shared.lock();
            let rows = bounded_rows(worker.cache.lock().tail(REREADABLE_CACHE_ROWS));
            let current = {
                let current = worker.context.lock();
                same_binding(&current, &context)
            };
            if current {
                worker
                    .transcript_io
                    .write_rows(&mut history, rows, &context.tab_id);
            }
            current
        };
        drop(shared);
        if session_unloaded(&worker) {
            ChatBackendHistory::release_runtime_if_same(&worker.provider, thread, &weak);
        }
        if wrote {
            archive_now(&worker);
        }
    })
    .await;
    if let Err(error) = result {
        let tab = session.context.lock().tab_id.clone();
        warn_once(&session.transcript_io.write_failed, &tab, "persist", error);
    }
}

async fn preserve_stored_handoff(session: &Arc<Session>) {
    if session.transcript_io.handoff_saved.load(Ordering::Relaxed)
        || !session
            .adapter
            .lock()
            .as_ref()
            .and_then(|adapter| adapter.agent_runtime())
            .is_some_and(|capability| capability.stored_history)
    {
        return;
    }
    let context = session.context.lock().clone();
    let Some(thread) = &context.thread_id else {
        return;
    };
    let Some(origin) = session.cache.lock().handoff_origin() else {
        return;
    };
    if !same_binding(&session.context.lock(), &context) {
        return;
    }
    let thread = thread.clone();
    let worker = session.clone();
    let result = tokio::task::spawn_blocking(move || {
        origin.save(&worker.provider, &thread)?;
        if same_binding(&worker.context.lock(), &context) {
            worker
                .transcript_io
                .handoff_saved
                .store(true, Ordering::Relaxed);
        }
        Ok::<(), std::io::Error>(())
    })
    .await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => warn_once(
            &session.transcript_io.archive_failed,
            &session.context.lock().tab_id,
            "handoff archive",
            error,
        ),
        Err(error) => warn_once(
            &session.transcript_io.archive_failed,
            &session.context.lock().tab_id,
            "handoff archive",
            error,
        ),
    }
}

fn bounded_rows_checked(rows: Vec<ChatMsg>) -> (Vec<ChatMsg>, bool) {
    let mut retained = Vec::new();
    let mut bytes = 0;
    let mut truncated = false;
    for row in rows.into_iter().rev() {
        let (row, size) = bounded_row(row);
        if bytes + size > chatbackend_history::TAIL_BYTES as usize {
            truncated = true;
            break;
        }
        bytes += size;
        retained.push(row);
    }
    retained.reverse();
    (retained, truncated)
}

fn bounded_rows(rows: Vec<ChatMsg>) -> Vec<ChatMsg> {
    bounded_rows_checked(rows).0
}

fn bounded_row(mut row: ChatMsg) -> (ChatMsg, usize) {
    let mut size =
        serde_json::to_vec(&row).map_or(usize::MAX, |bytes| bytes.len().saturating_add(1));
    if size > chatbackend_history::TAIL_BYTES as usize {
        row = ChatMsg {
            id: row.id,
            seq: row.seq,
            kind: row.kind,
            content: "[Runtime transcript row truncated: history budget exceeded]".into(),
            ..Default::default()
        };
        size = serde_json::to_vec(&row).map_or(usize::MAX, |bytes| bytes.len().saturating_add(1));
    }
    (row, size)
}

#[cfg(test)]
mod tests;

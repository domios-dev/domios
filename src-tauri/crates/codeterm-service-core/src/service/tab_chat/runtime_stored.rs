use super::results::{
    ChatBackfillResult, ChatOffsetKind, ChatStartKind, ChatStartResult, KnownChatWindow,
};
use super::resume_cursor::{ChatEpoch, ResumeCursor};
use super::session_window::SessionSnapshot;
use super::snapshot_rows::SNAPSHOT_ROW_LIMIT;
use crate::{
    agent::{chat_types::ChatMsg, provider::AgentProvider},
    service::ServiceContext,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::LazyLock,
};

pub(crate) mod bootstrap_origin;
pub(crate) mod compact_origin;
pub(crate) mod handoff_origin;
pub(super) mod history_window;
mod projection;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoredHistoryFailure {
    Missing,
    Corrupt,
    Unavailable,
    BindingChanged,
}

impl StoredHistoryFailure {
    fn tag(self) -> &'static str {
        match self {
            Self::Missing => "runtime_history_missing",
            Self::Corrupt => "runtime_history_corrupt",
            Self::Unavailable => "runtime_history_unavailable",
            Self::BindingChanged => "runtime_history_binding_changed",
        }
    }

    pub fn from_error(error: &str) -> Option<Self> {
        [
            Self::Missing,
            Self::Corrupt,
            Self::Unavailable,
            Self::BindingChanged,
        ]
        .into_iter()
        .find(|kind| {
            error
                .strip_prefix(kind.tag())
                .is_some_and(|tail| tail.starts_with(": "))
        })
    }

    fn projection(error: String) -> String {
        if Self::from_error(&error).is_some() {
            error
        } else {
            Self::Corrupt.error(error)
        }
    }

    pub(super) fn error(self, detail: impl std::fmt::Display) -> String {
        format!("{}: {detail}", self.tag())
    }
}

const WINDOW_BYTES: u64 = super::session_window::SNAPSHOT_WINDOW_BYTES;
const INITIAL_WINDOW_BYTES: u64 = 128 * 1024;
const INITIAL_EXPANDED_BYTES: u64 = 512 * 1024;
const BACKFILL_WINDOW_BYTES: u64 = 256 * 1024;
pub const INITIAL_MIN_ROWS: usize = 24;
const TAIL_FINGERPRINT_BYTES: u64 = 256;
/// The window's "from the end" offset, `SOURCE_END` in chat-core's `transcript.ts`.
const SOURCE_END: u64 = (1 << 53) - 1;
static STARTING: LazyLock<parking_lot::Mutex<HashSet<(String, String)>>> =
    LazyLock::new(Default::default);

struct Starting {
    key: (String, String),
}

impl Drop for Starting {
    fn drop(&mut self) {
        STARTING.lock().remove(&self.key);
    }
}

fn start_runtime(svc: &ServiceContext, tab: &str, nonce: Option<&str>) {
    let Some(nonce) = nonce else { return };
    let key = (tab.to_owned(), nonce.to_owned());
    if !STARTING.lock().insert(key.clone()) {
        return;
    }
    let starting = Starting { key };
    let svc = svc.clone();
    crate::async_runtime::spawn_blocking(move || {
        let current = svc.mux.read().get_tab(&starting.key.0).is_some_and(|tab| {
            !tab.frozen && tab.session_binding_nonce.as_deref() == Some(&starting.key.1)
        });
        if current && !crate::service::agent_runtime::engine::person_stopped(&starting.key.0) {
            match crate::async_runtime::block_on(
                crate::service::agent_runtime::engine::ensure_if_not_stopped(&svc, &starting.key.0),
            ) {
                Ok(session) => {
                    if crate::service::agent_runtime::engine::validate_binding(&svc, &session)
                        .is_err()
                    {
                        return;
                    }
                    let context = session.context.lock().clone();
                    let rows = session.cache.lock().tail(200);
                    super::structured_sink::emit_chat_msgs(
                        svc.ui.as_ref(),
                        &starting.key.0,
                        &rows,
                        None,
                        context.thread_id.as_deref(),
                        Some(&context.binding_nonce),
                    );
                }
                Err(reason) => log::debug!(
                    "[chat-attach] tab={} background runtime failed: {reason}",
                    starting.key.0
                ),
            }
        }
    });
}

struct Window {
    messages: Vec<ChatMsg>,
    session: String,
    nonce: Option<String>,
    start: u64,
    end: u64,
}

struct StoredWindow {
    messages: Vec<ChatMsg>,
    start: u64,
    end: u64,
    elapsed_ms: u128,
    read_us: u128,
    projection_us: u128,
}

enum StoredInput {
    Text(String, u64, u64),
    Records(codeterm_plugin::jsonl_window::records::RecordWindow),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct StoredTailStamp {
    incarnation_id: String,
    tail_hash: String,
    mtime_nanos: i128,
}

impl StoredTailStamp {
    fn capture(
        path: &Path,
        boot_id: &super::registry::BootIncarnationId,
        offset: u64,
    ) -> Option<Self> {
        let mut file = std::fs::File::open(path).ok()?;
        let metadata = file.metadata().ok()?;
        if offset > metadata.len() {
            return None;
        }
        let modified = metadata.modified().ok()?;
        let mtime_nanos = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as i128)
            .unwrap_or_else(|error| -(error.duration().as_nanos() as i128));
        let start = offset.saturating_sub(TAIL_FINGERPRINT_BYTES);
        let len = (offset - start) as usize;
        let mut sample = vec![0u8; len];
        if len > 0 {
            file.seek(SeekFrom::Start(start)).ok()?;
            file.read_exact(&mut sample).ok()?;
        }
        let mut hash = Sha256::new();
        hash.update(b"domios-stored-tail-v1\0");
        hash.update(offset.to_le_bytes());
        hash.update(&sample);
        Some(Self {
            incarnation_id: boot_id.as_str().to_owned(),
            tail_hash: format!("{:x}", hash.finalize()),
            mtime_nanos,
        })
    }

    fn encode(&self) -> String {
        format!(
            "{}|t:{}|m:{}",
            self.incarnation_id, self.tail_hash, self.mtime_nanos
        )
    }

    fn parse(raw: &str) -> Option<Self> {
        let (incarnation_id, rest) = raw.split_once("|t:")?;
        let (tail_hash, mtime_raw) = rest.split_once("|m:")?;
        if incarnation_id.is_empty() || tail_hash.is_empty() {
            return None;
        }
        let mtime_nanos = mtime_raw.parse::<i128>().ok()?;
        Some(Self {
            incarnation_id: incarnation_id.to_owned(),
            tail_hash: tail_hash.to_owned(),
            mtime_nanos,
        })
    }
}

fn encode_stored_cursor(epoch: ChatEpoch, stamp: &StoredTailStamp, offset: u64) -> Option<String> {
    ResumeCursor::Bytes {
        epoch,
        incarnation: stamp.encode(),
        offset,
    }
    .encode()
    .ok()
}

fn stored_attach_kind(
    known: &KnownChatWindow,
    epoch: &ChatEpoch,
    path: &Path,
    boot_id: &super::registry::BootIncarnationId,
    total: u64,
) -> ChatStartKind {
    if known.source_session_id != epoch.source_session_id
        || known.session_binding_nonce != epoch.session_binding_nonce
        || known.end_offset > known.file_length
        || known.file_length > total
        || total.saturating_sub(known.end_offset) > INITIAL_WINDOW_BYTES
    {
        return ChatStartKind::Snapshot;
    }
    let Ok(ResumeCursor::Bytes {
        epoch: cursor_epoch,
        incarnation: cursor_incarnation,
        offset,
    }) = ResumeCursor::decode(&known.cursor)
    else {
        return ChatStartKind::Snapshot;
    };
    if cursor_epoch != *epoch || offset != known.end_offset {
        return ChatStartKind::Snapshot;
    }
    let Some(expected) = StoredTailStamp::parse(&cursor_incarnation) else {
        return ChatStartKind::Snapshot;
    };
    let Some(actual) = StoredTailStamp::capture(path, boot_id, known.end_offset) else {
        return ChatStartKind::Snapshot;
    };
    if expected.incarnation_id != actual.incarnation_id
        || expected.tail_hash != actual.tail_hash
        || !super::resume::boundary(path, known.end_offset).unwrap_or(false)
    {
        return ChatStartKind::Snapshot;
    }
    if total == known.file_length {
        if expected.mtime_nanos == actual.mtime_nanos {
            ChatStartKind::Unchanged
        } else {
            ChatStartKind::Snapshot
        }
    } else {
        ChatStartKind::Delta
    }
}

#[cfg(test)]
fn read_window(path: &Path, before: Option<u64>) -> Result<(String, u64, u64), String> {
    read_window_with_budget(path, before, WINDOW_BYTES)
}

fn read_window_with_budget(
    path: &Path,
    before: Option<u64>,
    budget: u64,
) -> Result<(String, u64, u64), String> {
    let total = std::fs::metadata(path)
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
        .len();
    let end = before.unwrap_or(total).min(total);
    let page = codeterm_plugin::jsonl_window::page_before(path, end, budget)
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?;
    if page.end > 0 && page.start >= page.end {
        return Err("Stored history record exceeds backward scan limit".into());
    }
    let (bytes, start) = codeterm_plugin::jsonl_window::read_range(path, page.start, page.end)
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?;
    let records =
        String::from_utf8(bytes).map_err(|error| StoredHistoryFailure::Corrupt.error(error))?;
    let records = if records.len() as u64 > WINDOW_BYTES {
        projection::oversized_record(&records, WINDOW_BYTES as usize)?
    } else {
        records
    };
    Ok((records, start, page.end))
}

fn read_range_text(path: &Path, from: u64, until: u64) -> Result<(String, u64, u64), String> {
    let (mut bytes, start) = codeterm_plugin::jsonl_window::read_range(path, from, until)
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?;
    let Some(last_newline) = bytes.iter().rposition(|byte| *byte == b'\n') else {
        return Ok((String::new(), start, start));
    };
    bytes.truncate(last_newline + 1);
    let end = start + bytes.len() as u64;
    let records =
        String::from_utf8(bytes).map_err(|error| StoredHistoryFailure::Corrupt.error(error))?;
    Ok((records, start, end))
}

fn store_environment(
    svc: &ServiceContext,
    tab: &crate::multiplexer::types::Tab,
    provider_id: &str,
) -> Option<std::sync::Arc<std::collections::BTreeMap<String, Option<String>>>> {
    use crate::service::agent_runtime::session_store;
    session_store::overlay_for_binding(
        tab.restorable_launch
            .session_store
            .as_ref()
            .filter(|store| store.provider == provider_id),
    )
    .or_else(|| session_store::default_overlay_for_provider(svc, provider_id))
}

/// Whether `session` has more than `bytes` of stored history; `None` when no file holds all of it.
pub(crate) fn stores_more_than(
    svc: &ServiceContext,
    tab_id: &str,
    session: &str,
    bytes: u64,
) -> Option<bool> {
    let tab = svc.mux.read().get_tab(tab_id).cloned()?;
    let provider = svc
        .agent_registry
        .provider_arc(tab.agent_type.as_deref()?)?;
    let cwd = tab.cwd.as_deref().unwrap_or_default();
    let store_env = store_environment(svc, &tab, provider.id());
    codeterm_plugin::provider_account::with_context(None, || {
        codeterm_plugin::provider_account::with_store_environment(store_env, || {
            let path = provider.session_file_path_checked(cwd, session).ok()??;
            let larger = std::fs::metadata(path).ok()?.len() > bytes;
            // The file of a fork may hold only its own part, so a small one proves nothing alone.
            (larger || provider.runtime_stored_history_available(cwd, session)).then_some(larger)
        })
    })
}

/// Whether a chat attach of this tab can page `session` from disk. A bounded live cache
/// relies on it: rows the cache leaves out stay reachable only through those pages.
pub(crate) fn readable(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &dyn AgentProvider,
    cwd: &str,
    session: &str,
) -> bool {
    let Some(tab) = svc.mux.read().get_tab(tab_id).cloned() else {
        return false;
    };
    let store_env = store_environment(svc, &tab, provider.id());
    codeterm_plugin::provider_account::with_context(None, || {
        codeterm_plugin::provider_account::with_store_environment(store_env, || {
            provider.runtime_stored_history_available(cwd, session)
                && provider
                    .session_file_path_checked(cwd, session)
                    .is_ok_and(|path| path.is_some_and(|path| path.is_file()))
        })
    })
}

fn read_with_budgets(
    svc: &ServiceContext,
    tab_id: &str,
    before: Option<u64>,
    budgets: &[u64],
    min_rows: usize,
) -> Result<Option<Window>, String> {
    let tab = svc
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or("Tab not found")?;
    if tab.is_transcript_router() {
        return Err("Attached transcript history requires its exact owner".into());
    }
    let Some(provider_id) = super::snapshot_source::runtime_backing_provider(svc, &tab) else {
        return Ok(None);
    };
    let Some(provider) = svc.agent_registry.provider_arc(&provider_id) else {
        return Ok(None);
    };
    let Some(session) = super::snapshot_source::runtime_backing_session(&tab, provider.id()) else {
        return Ok(None);
    };
    let store_env = store_environment(svc, &tab, provider.id());
    let Some(mut stored) =
        codeterm_plugin::provider_account::with_store_environment(store_env, || {
            read_stored_window_adaptive(
                provider.as_ref(),
                tab.cwd.as_deref().unwrap_or_default(),
                &session,
                before,
                crate::service::agent_runtime::engine::has_live_bound_session(&tab)
                    || tab.agent_booting,
                budgets,
                min_rows,
            )
        })?
    else {
        return Ok(None);
    };
    bootstrap_origin::restore(
        tab_id,
        provider.id(),
        &session,
        tab.cwd.as_deref().unwrap_or_default(),
        &mut stored.messages,
    );
    let current = svc.mux.read().get_tab(tab_id).is_some_and(|current| {
        current.agent_type == tab.agent_type
            && current.agent_session_id == tab.agent_session_id
            && current.session_binding_nonce == tab.session_binding_nonce
            && current.backing == tab.backing
    });
    if !current {
        return Err("Transcript binding changed during stored read".into());
    }
    log::debug!(
        "[chat-attach] tab={tab_id} phase=stored_snapshot elapsed_ms={} read_us={} projection_us={} bytes={} rows={}",
        stored.elapsed_ms,
        stored.read_us,
        stored.projection_us,
        stored.end.saturating_sub(stored.start),
        stored.messages.len()
    );
    Ok(Some(Window {
        messages: stored.messages,
        session,
        nonce: tab.session_binding_nonce,
        start: stored.start,
        end: stored.end,
    }))
}

fn read(svc: &ServiceContext, tab_id: &str, before: Option<u64>) -> Result<Option<Window>, String> {
    read_with_budgets(svc, tab_id, before, &[WINDOW_BYTES], 0)
}

fn project_stored_input(
    provider: &dyn AgentProvider,
    session: &str,
    input: StoredInput,
    started: std::time::Instant,
    read_us: u128,
) -> Result<StoredWindow, String> {
    let projecting = std::time::Instant::now();
    let (mut messages, start, end) = match input {
        StoredInput::Text(records, start, end) => (
            if records.is_empty() {
                Vec::new()
            } else {
                provider
                    .runtime_stored_history(session, &records)
                    .map_err(|error| StoredHistoryFailure::Corrupt.error(error))?
            },
            start,
            end,
        ),
        StoredInput::Records(window) => {
            let start = window.meta.from_offset;
            let end = window.meta.new_offset;
            let messages = if window.records.is_empty() {
                Vec::new()
            } else {
                provider
                    .runtime_stored_records(session, &window)
                    .map_err(|error| StoredHistoryFailure::Corrupt.error(error))?
            };
            (messages, start, end)
        }
    };
    stamp_stored_item_cursors(&mut messages);
    for row in &mut messages {
        bootstrap_origin::clear(row);
    }
    handoff_origin::restore(provider.id(), session, &mut messages);
    compact_origin::restore(provider.id(), session, &mut messages);
    let messages: Vec<ChatMsg> = messages.into_iter().map(ChatMsg::with_segments).collect();
    let messages = crate::service::agent_runtime::inbound::expand_owner_digest_rows_for_session(
        Some(provider.id()),
        Some(session),
        messages,
    );
    let projection_us = projecting.elapsed().as_micros();
    Ok(StoredWindow {
        messages,
        start,
        end,
        elapsed_ms: started.elapsed().as_millis(),
        read_us,
        projection_us,
    })
}

fn read_stored_window_at_path(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    before: Option<u64>,
    budget: u64,
) -> Result<StoredWindow, String> {
    let started = std::time::Instant::now();
    let reading = std::time::Instant::now();
    let input = if provider.record_source("storedHistory").is_some() {
        StoredInput::Records(
            super::jsonl_kernel::stored_window_with_limit(
                provider,
                session,
                path,
                before,
                budget,
                WINDOW_BYTES,
            )
            .map_err(|error| StoredHistoryFailure::Corrupt.error(error))?,
        )
    } else {
        let (records, start, end) = read_window_with_budget(path, before, budget)
            .map_err(StoredHistoryFailure::projection)?;
        StoredInput::Text(records, start, end)
    };
    let read_us = reading.elapsed().as_micros();
    project_stored_input(provider, session, input, started, read_us)
}

fn read_stored_delta(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    from: u64,
    until: u64,
) -> Result<StoredWindow, String> {
    let started = std::time::Instant::now();
    let reading = std::time::Instant::now();
    let input = if provider.record_source("storedHistory").is_some() {
        StoredInput::Records(
            super::jsonl_kernel::stored_range(provider, session, path, from, until, WINDOW_BYTES)
                .map_err(|error| StoredHistoryFailure::Corrupt.error(error))?,
        )
    } else {
        let (records, start, end) =
            read_range_text(path, from, until).map_err(StoredHistoryFailure::projection)?;
        StoredInput::Text(records, start, end)
    };
    let read_us = reading.elapsed().as_micros();
    project_stored_input(provider, session, input, started, read_us)
}

fn read_stored_tail_at_path(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    budgets: &[u64],
    before: Option<u64>,
    min_rows: usize,
) -> Result<StoredWindow, String> {
    let mut last = None;
    for &budget in budgets {
        let window = read_stored_window_at_path(provider, path, session, before, budget)?;
        if window.start == 0 || page_has_conversation(&window.messages, min_rows) {
            return Ok(window);
        }
        last = Some(window);
    }
    Ok(last.expect("budgets must not be empty"))
}

fn page_has_conversation(messages: &[ChatMsg], min_rows: usize) -> bool {
    messages.len() >= min_rows
        && (min_rows == 0
            || messages.iter().any(|message| {
                matches!(message.kind.as_str(), "user" | "assistant")
                    && (!message.content.trim().is_empty()
                        || message
                            .attachments
                            .as_ref()
                            .is_some_and(|files| !files.is_empty()))
            }))
}

fn read_stored_window_adaptive(
    provider: &dyn AgentProvider,
    cwd: &str,
    session: &str,
    before: Option<u64>,
    live_session_may_be_unmaterialized: bool,
    budgets: &[u64],
    min_rows: usize,
) -> Result<Option<StoredWindow>, String> {
    // An offset inside the source came from a page already read from it, so its head is not read again.
    let continues = before.is_some_and(|offset| offset < SOURCE_END);
    if !provider
        .agent_runtime()
        .is_some_and(|capability| capability.stored_history)
        || !(continues || provider.runtime_stored_history_available(cwd, session))
    {
        return Ok(None);
    }
    let path = provider
        .session_file_path_checked(cwd, session)
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
        .ok_or_else(|| {
            StoredHistoryFailure::Missing.error("Provider has no recorded runtime session")
        })?;
    if !path
        .try_exists()
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
    {
        return if live_session_may_be_unmaterialized {
            Ok(None)
        } else {
            Err(StoredHistoryFailure::Missing.error(format!(
                "Stored runtime history is unavailable for session {session}"
            )))
        };
    }
    Ok(Some(read_stored_tail_at_path(
        provider,
        path.as_path(),
        session,
        budgets,
        before,
        min_rows,
    )?))
}

fn read_stored_window(
    provider: &dyn AgentProvider,
    cwd: &str,
    session: &str,
    before: Option<u64>,
    live_session_may_be_unmaterialized: bool,
) -> Result<Option<StoredWindow>, String> {
    read_stored_window_adaptive(
        provider,
        cwd,
        session,
        before,
        live_session_may_be_unmaterialized,
        &[WINDOW_BYTES],
        0,
    )
}

fn stamp_stored_item_cursors(messages: &mut [ChatMsg]) {
    for row in messages {
        if row.source_record.is_none() && row.runtime_source_item_id.is_none() && !row.id.is_empty()
        {
            row.runtime_source_item_id = Some(row.id.clone());
        }
    }
}

pub(crate) fn session_is_absent_or_empty(
    svc: &ServiceContext,
    provider_id: &str,
    cwd: &str,
    session: &str,
) -> bool {
    let Some(provider) = svc.agent_registry.provider_arc(provider_id) else {
        return false;
    };
    let Some(capability) = provider.agent_runtime() else {
        return false;
    };
    if capability.stored_history {
        return match read_stored_window(provider.as_ref(), cwd, session, None, true) {
            Ok(Some(window)) => window.messages.is_empty(),
            Ok(None) => match provider.session_file_path_checked(cwd, session) {
                Ok(None) => true,
                Ok(Some(path)) => matches!(path.try_exists(), Ok(false)),
                Err(_) => false,
            },
            Err(_) => false,
        };
    }
    if crate::service::agent_runtime::transcript::enabled(&capability) {
        return match crate::service::agent_runtime::engine::retained_transcript(
            provider_id,
            session,
            &capability,
        ) {
            Ok(None) => true,
            Ok(Some(messages)) => messages.is_empty(),
            Err(_) => false,
        };
    }
    true
}

pub(super) fn archived_messages(
    svc: &ServiceContext,
    archive: &crate::multiplexer::types::ContextEpochArchive,
) -> Result<Option<Vec<ChatMsg>>, String> {
    if let Some(capability) = svc
        .agent_registry
        .with_provider(&archive.provider, |provider| provider.agent_runtime())
        .flatten()
    {
        let retained_visit = super::session_segments::is_retained_visit(archive);
        if archive.visit.is_some() && !capability.stored_history && !retained_visit {
            return Err("Recorded runtime visit has no account-scoped stored history".into());
        }
        if let Some(messages) = crate::service::agent_runtime::engine::retained_transcript(
            &archive.provider,
            &archive.session_id,
            &capability,
        )
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
        {
            return Ok(Some(messages));
        }
        if crate::service::agent_runtime::transcript::enabled(&capability) {
            return Ok(Some(Vec::new()));
        }
        if !capability.stored_history {
            if let Some(messages) = crate::service::agent_runtime::transcript::fallback_rows(
                &archive.provider,
                &archive.session_id,
            )
            .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
            {
                return Ok(Some(messages));
            }
            if retained_visit {
                return Err(StoredHistoryFailure::Missing
                    .error("Recorded runtime visit transcript mirror is unavailable"));
            }
        }
    }
    Ok(
        archived_window(svc, &archive.provider, &archive.cwd, &archive.session_id)?
            .map(|(messages, _)| messages),
    )
}

pub(super) fn archived_window(
    svc: &ServiceContext,
    provider_id: &str,
    cwd: &str,
    session: &str,
) -> Result<Option<(Vec<ChatMsg>, u64)>, String> {
    let Some(provider) = svc.agent_registry.provider_arc(provider_id) else {
        return Ok(None);
    };
    if !provider
        .agent_runtime()
        .is_some_and(|capability| capability.stored_history)
    {
        return Ok(None);
    }
    let Some(window) = read_stored_window(provider.as_ref(), cwd, session, None, false)? else {
        let present = provider
            .session_file_path_checked(cwd, session)
            .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
            .map(|path| path.try_exists())
            .transpose()
            .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
            .unwrap_or(false);
        let failure = if present {
            StoredHistoryFailure::Unavailable
        } else {
            StoredHistoryFailure::Missing
        };
        return Err(failure.error(format!(
            "Stored runtime history is unavailable for session {session}"
        )));
    };
    Ok(Some((window.messages, window.start)))
}

pub(super) fn visit_window(
    svc: &ServiceContext,
    provider_id: &str,
    cwd: &str,
    session: &str,
    before: Option<u64>,
) -> Result<(Vec<ChatMsg>, u64, u64), String> {
    let provider = svc
        .agent_registry
        .provider_arc(provider_id)
        .ok_or("Provider is unavailable")?;
    let window = read_stored_window(provider.as_ref(), cwd, session, before, false)?
        .ok_or("Provider has no account-scoped stored history")?;
    Ok((window.messages, window.start, window.end))
}

pub fn start(
    svc: &ServiceContext,
    tab_id: &str,
    subscription: &str,
) -> Result<Option<ChatStartResult>, String> {
    start_with_known(svc, tab_id, subscription, None, true)
}

fn binding_matches(
    svc: &ServiceContext,
    tab_id: &str,
    tab: &crate::multiplexer::types::Tab,
) -> Result<(), String> {
    let current = svc.mux.read().get_tab(tab_id).is_some_and(|current| {
        current.agent_type == tab.agent_type
            && current.agent_session_id == tab.agent_session_id
            && current.session_binding_nonce == tab.session_binding_nonce
            && current.backing == tab.backing
    });
    if !current {
        return Err("Transcript binding changed during stored read".into());
    }
    Ok(())
}

struct ResolvedStart {
    kind: ChatStartKind,
    file_length: u64,
    start: u64,
    end: u64,
    messages: Vec<ChatMsg>,
    cursor: Option<String>,
}

fn stored_snapshot_for_cache(
    messages: &[ChatMsg],
    start: u64,
    end: u64,
    total: u64,
) -> SessionSnapshot {
    SessionSnapshot {
        row_record_starts: vec![start; messages.len()],
        messages: messages.to_vec(),
        total,
        start_offset: start,
        end_offset: end,
        bytes_read: end.saturating_sub(start),
        ..Default::default()
    }
}

pub fn start_with_known(
    svc: &ServiceContext,
    tab_id: &str,
    subscription: &str,
    known_window: Option<&KnownChatWindow>,
    follow_tail: bool,
) -> Result<Option<ChatStartResult>, String> {
    let tab = svc
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or("Tab not found")?;
    if tab.is_transcript_router() {
        return Err("Attached transcript history requires its exact owner".into());
    }
    let Some(provider_id) = super::snapshot_source::runtime_backing_provider(svc, &tab) else {
        return Ok(None);
    };
    let Some(provider) = svc.agent_registry.provider_arc(&provider_id) else {
        return Ok(None);
    };
    if !provider
        .agent_runtime()
        .is_some_and(|capability| capability.stored_history)
    {
        return Ok(None);
    }
    let Some(session_owned) = super::snapshot_source::runtime_backing_session(&tab, provider.id())
    else {
        return Ok(None);
    };
    let session = session_owned.as_str();
    let cwd = tab.cwd.as_deref().unwrap_or_default();
    let nonce = tab.session_binding_nonce.clone();
    let epoch = ChatEpoch {
        source_session_id: session.to_owned(),
        session_binding_nonce: nonce.clone(),
    };
    let store_env = store_environment(svc, &tab, provider.id());
    let live_unmaterialized =
        crate::service::agent_runtime::engine::has_live_bound_session(&tab) || tab.agent_booting;
    let known_matches_epoch = known_window.is_some_and(|known| {
        known.source_session_id == epoch.source_session_id
            && known.session_binding_nonce == epoch.session_binding_nonce
    });
    let warm_candidate = known_matches_epoch || svc.chat_registry.row_cache.has_tab(tab_id);
    let source = svc.chat_registry.jsonl_source(tab_id);

    let resolved = codeterm_plugin::provider_account::with_store_environment(
        store_env,
        || -> Result<Option<ResolvedStart>, String> {
            // Warm clients and cached tabs already proved availability for this incarnation;
            // skipping the 256 KiB head scan avoids redundant I/O and QuickJS on every switch.
            let mut availability_checked = false;
            if !warm_candidate {
                availability_checked = true;
                if !provider.runtime_stored_history_available(cwd, session) {
                    return Ok(None);
                }
            }
            let path = match provider
                .session_file_path_checked(cwd, session)
                .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
            {
                Some(path) => path,
                None => {
                    if !availability_checked
                        && !provider.runtime_stored_history_available(cwd, session)
                    {
                        return Ok(None);
                    }
                    return Err(StoredHistoryFailure::Missing
                        .error("Provider has no recorded runtime session"));
                }
            };
            if !path
                .try_exists()
                .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
            {
                if !availability_checked && !provider.runtime_stored_history_available(cwd, session)
                {
                    return Ok(None);
                }
                return if live_unmaterialized {
                    Ok(None)
                } else {
                    Err(StoredHistoryFailure::Missing.error(format!(
                        "Stored runtime history is unavailable for session {session}"
                    )))
                };
            }
            let total = std::fs::metadata(&path)
                .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
                .len();

            // Fast-path 1: client already holds this exact boot-salted incarnation and tail stamp.
            if let Some(known) = known_window.filter(|_| known_matches_epoch) {
                if let Some(incarnation) = super::resume::capture_incarnation(
                    &source,
                    &epoch,
                    &path,
                    known.end_offset,
                    None,
                ) {
                    let kind =
                        stored_attach_kind(known, &epoch, &path, &incarnation.boot_id, total);
                    if kind == ChatStartKind::Unchanged {
                        return Ok(Some(ResolvedStart {
                            kind: ChatStartKind::Unchanged,
                            file_length: total,
                            start: known.end_offset,
                            end: known.end_offset,
                            messages: Vec::new(),
                            cursor: Some(known.cursor.clone()),
                        }));
                    }
                    if kind == ChatStartKind::Delta {
                        let mut delta = read_stored_delta(
                            provider.as_ref(),
                            &path,
                            session,
                            known.end_offset,
                            total,
                        )?;
                        let same_incarnation = super::resume::capture_incarnation(
                            &source,
                            &epoch,
                            &path,
                            delta.end,
                            Some(&incarnation),
                        )
                        .is_some_and(|current| current == incarnation);
                        if same_incarnation {
                            if delta.end == known.end_offset {
                                return Ok(Some(ResolvedStart {
                                    kind: ChatStartKind::Unchanged,
                                    file_length: known.file_length,
                                    start: known.end_offset,
                                    end: known.end_offset,
                                    messages: Vec::new(),
                                    cursor: Some(known.cursor.clone()),
                                }));
                            }
                            if !(follow_tail && delta.messages.len() > SNAPSHOT_ROW_LIMIT) {
                                bootstrap_origin::restore(
                                    tab_id,
                                    provider.id(),
                                    session,
                                    cwd,
                                    &mut delta.messages,
                                );
                                let cursor = StoredTailStamp::capture(
                                    &path,
                                    &incarnation.boot_id,
                                    delta.end,
                                )
                                .and_then(|stamp| {
                                    encode_stored_cursor(epoch.clone(), &stamp, delta.end)
                                });
                                svc.chat_registry.row_cache.drop_tab(tab_id);
                                return Ok(Some(ResolvedStart {
                                    kind: ChatStartKind::Delta,
                                    file_length: total,
                                    start: delta.start,
                                    end: delta.end,
                                    messages: delta.messages,
                                    cursor,
                                }));
                            }
                        }
                    }
                }
            }

            // Fast-path 2: server RowCache serves an exact unchanged tail hit (same boot incarnation, tail hash, and mtime).
            if let Some(incarnation) =
                super::resume::capture_incarnation(&source, &epoch, &path, total, None)
            {
                if let Some(stamp) = StoredTailStamp::capture(&path, &incarnation.boot_id, total) {
                    let encoded_stamp = stamp.encode();
                    if let Some(entry) = svc
                        .chat_registry
                        .row_cache
                        .get(tab_id, &epoch, &encoded_stamp, total)
                        .filter(|entry| entry.file_length() == total)
                    {
                        if let Some(snap) = entry.resume(&epoch, &encoded_stamp, total, |_| None) {
                            if snap.start_offset == 0
                                || page_has_conversation(&snap.messages, INITIAL_MIN_ROWS)
                            {
                                let cursor =
                                    encode_stored_cursor(epoch.clone(), &stamp, snap.end_offset);
                                return Ok(Some(ResolvedStart {
                                    kind: ChatStartKind::Snapshot,
                                    file_length: total,
                                    start: snap.start_offset,
                                    end: snap.end_offset,
                                    messages: snap.messages,
                                    cursor,
                                }));
                            }
                        }
                    }
                }
            }

            // Cold tail-first read: start with 128 KiB and expand only when too few rows fit.
            if !availability_checked && !provider.runtime_stored_history_available(cwd, session) {
                return Ok(None);
            }
            let mut stored = read_stored_tail_at_path(
                provider.as_ref(),
                &path,
                session,
                &[INITIAL_WINDOW_BYTES, INITIAL_EXPANDED_BYTES, WINDOW_BYTES],
                None,
                INITIAL_MIN_ROWS,
            )?;
            bootstrap_origin::restore(tab_id, provider.id(), session, cwd, &mut stored.messages);
            let total =
                std::fs::metadata(&path).map_or(stored.end, |meta| meta.len().max(stored.end));
            let cursor =
                super::resume::capture_incarnation(&source, &epoch, &path, stored.end, None)
                    .and_then(|incarnation| {
                        let stamp =
                            StoredTailStamp::capture(&path, &incarnation.boot_id, stored.end)?;
                        let cursor = encode_stored_cursor(epoch.clone(), &stamp, stored.end)?;
                        let snap = stored_snapshot_for_cache(
                            &stored.messages,
                            stored.start,
                            stored.end,
                            total,
                        );
                        svc.chat_registry
                            .row_cache
                            .insert(tab_id, &epoch, cursor.clone(), &snap);
                        Some(cursor)
                    });
            log::debug!(
            "[chat-attach] tab={tab_id} phase=stored_snapshot elapsed_ms={} read_us={} projection_us={} bytes={} rows={}",
            stored.elapsed_ms,
            stored.read_us,
            stored.projection_us,
            stored.end.saturating_sub(stored.start),
            stored.messages.len()
        );
            Ok(Some(ResolvedStart {
                kind: ChatStartKind::Snapshot,
                file_length: total,
                start: stored.start,
                end: stored.end,
                messages: stored.messages,
                cursor,
            }))
        },
    )?;

    let Some(ResolvedStart {
        kind,
        file_length,
        start,
        end,
        messages,
        cursor,
    }) = resolved
    else {
        return Ok(None);
    };
    binding_matches(svc, tab_id, &tab)?;
    if kind != ChatStartKind::Unchanged && !messages.is_empty() {
        super::structured_sink::seed_snapshot(tab_id, Some(session), nonce.as_deref(), &messages);
    }
    if !tab.frozen && tab.agent_type.is_some() {
        start_runtime(svc, tab_id, nonce.as_deref());
    }
    Ok(Some(ChatStartResult {
        kind,
        file_length: Some(file_length),
        text: String::new(),
        offset_kind: ChatOffsetKind::Bytes,
        start_offset: start,
        offset: end,
        pending: false,
        messages: Some(messages),
        archived_messages: None,
        cursor,
        source_session_id: Some(session.to_owned()),
        session_binding_nonce: nonce,
        subscription_id: Some(subscription.to_owned()),
        source_missing: false,
    }))
}

pub fn backfill(
    svc: &ServiceContext,
    tab_id: &str,
    before: u64,
) -> Result<Option<ChatBackfillResult>, String> {
    Ok(read_with_budgets(
        svc,
        tab_id,
        Some(before),
        &[BACKFILL_WINDOW_BYTES, WINDOW_BYTES],
        1,
    )?
    .map(|window| ChatBackfillResult {
        text: String::new(),
        offset_kind: ChatOffsetKind::Bytes,
        start_offset: window.start,
        end_offset: window.end,
        messages: window.messages,
        source_session_id: Some(window.session),
        session_binding_nonce: window.nonce,
        older_lost: false,
    }))
}

pub(super) fn messages(
    svc: &ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<Option<(Vec<ChatMsg>, usize)>, String> {
    Ok(read(svc, tab_id, None)?.map(|window| {
        let total = window.messages.len();
        (window.messages.into_iter().skip(since).collect(), total)
    }))
}

#[cfg(test)]
mod tests;

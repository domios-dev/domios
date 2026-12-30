//! Tauri sink for structured chat deltas from DB-backed providers and event streams.
//! Emits `tab-chat-msg-{id}` events carrying already-parsed `ChatMsg`s;
//! the frontend merges them by id. Mirrored to the SSE bus so the web
//! mirror's chat view streams too.

use crate::ports::host::UiEvents;
use crate::service::ServiceContext;
use std::sync::Arc;

use crate::agent::chat_types::ChatMsg;
use crate::multiplexer::commands::MuxState;
use crate::service::chat_send_transaction::{LiveProvenance, TurnPosition};
use crate::session::lifecycle::TabLifecycleJournal;

pub(crate) mod append;
mod input_claims;
mod sequence;

/// Rows a client reads outside the live stream replace its copies, which may lag what the
/// tracker last sent, so this stream's next live rows go out in full.
pub fn seed_snapshot(tab: &str, session: Option<&str>, nonce: Option<&str>, rows: &[ChatMsg]) {
    sequence::seed_snapshot(tab, session, nonce, rows);
    append::reset(&sequence::Stream::new(tab, session, nonce));
}

pub(super) fn clear_tab(tab: &str) {
    sequence::clear_tab(tab);
    append::clear_tab(tab);
}

pub trait StructuredSink: Send + Sync {
    fn observe(&self, _tab: &str, _records: &[crate::agent::chat_types::RichMessage]) {}
    fn emit(&self, tab_id: &str, messages: Vec<ChatMsg>, cursor: Option<String>);
    fn emit_from(
        &self,
        tab_id: &str,
        messages: Vec<ChatMsg>,
        _from: Option<String>,
        cursor: Option<String>,
    ) {
        self.emit(tab_id, messages, cursor);
    }
}

pub(crate) use codeterm_types::api_contracts::LiveRuntimeOrigin;
use codeterm_types::api_contracts::{ChatMsgEvent, ChatRowAppend};

pub(crate) fn live_runtime_origin(
    live: bool,
    before: &codeterm_plugin::agent_runtime::RuntimeContext,
    current: &codeterm_plugin::agent_runtime::RuntimeContext,
    thread: &str,
    item: &ChatMsg,
) -> Option<LiveRuntimeOrigin> {
    let turn = current.active_turn_id.as_deref()?;
    (live
        && !current.tab_id.is_empty()
        && !current.binding_nonce.is_empty()
        && current.epoch > 0
        && !thread.is_empty()
        && before.tab_id == current.tab_id
        && before.epoch == current.epoch
        && before.binding_nonce == current.binding_nonce
        && before.thread_id == current.thread_id
        && current.thread_id.as_deref() == Some(thread)
        && !turn.is_empty()
        && turn.len() <= 128
        && !turn.bytes().any(|byte| byte.is_ascii_control())
        && item.tool_flow_id.as_deref() == Some(turn)
        && item.inherited_from_session_id.is_none())
    .then(|| LiveRuntimeOrigin {
        kind: "runtime_live",
        turn: turn.to_owned(),
    })
}

pub fn emit_chat_msgs(
    ui: &dyn UiEvents,
    tab_id: &str,
    messages: &[ChatMsg],
    cursor: Option<&str>,
    source_session_id: Option<&str>,
    session_binding_nonce: Option<&str>,
) {
    if let Some(session) = runtime_owner(tab_id, source_session_id, session_binding_nonce) {
        {
            let mut cache = session.cache.lock();
            for message in messages {
                cache.reconcile(message.clone());
            }
        }
        crate::service::agent_runtime::host_transcript::publish_to(ui, &session, None);
        return;
    }
    let mut messages: Vec<_> = messages
        .iter()
        .cloned()
        .map(ChatMsg::with_segments)
        .collect();
    sequence::assign(
        tab_id,
        source_session_id,
        session_binding_nonce,
        &mut messages,
    );
    append::forget(
        &sequence::Stream::new(tab_id, source_session_id, session_binding_nonce),
        |id| messages.iter().any(|row| row.id == id),
    );
    publish_chat_msgs(
        ui,
        tab_id,
        ChatEmission {
            traced: &messages,
            messages: &messages,
            appends: None,
        },
        cursor,
        source_session_id,
        session_binding_nonce,
        None,
    );
}

/// Flushes committed rows without reapplying a producer's potentially older copy.
pub(crate) fn emit_cached_runtime_chat_msgs(
    ui: &dyn UiEvents,
    tab_id: &str,
    _messages: &[ChatMsg],
    _cursor: Option<&str>,
    source_session_id: Option<&str>,
    session_binding_nonce: Option<&str>,
) {
    if let Some(session) = runtime_owner(tab_id, source_session_id, session_binding_nonce) {
        crate::service::agent_runtime::host_transcript::publish_to(ui, &session, None);
    }
}

/// For sources that re-send every revised row (chat backends, structured pollers): a row
/// that only grew since this stream last sent it goes out as an append, like a live row.
#[cfg(test)]
fn emit_tracked_chat_msgs(
    ui: &dyn UiEvents,
    tab_id: &str,
    mut rows: Vec<ChatMsg>,
    cursor: Option<&str>,
    source_session_id: Option<&str>,
    session_binding_nonce: Option<&str>,
) {
    sequence::assign(tab_id, source_session_id, session_binding_nonce, &mut rows);
    let stream = sequence::Stream::new(tab_id, source_session_id, session_binding_nonce);
    // An append resolves against rows committed before its event, so a row repeated within
    // one batch, or older than the tracker keeps, goes out in full.
    let first_tracked = rows.len().saturating_sub(append::ROWS_PER_STREAM);
    let repeated: std::collections::HashSet<String> = {
        let mut seen = std::collections::HashSet::new();
        rows.iter()
            .filter(|row| !seen.insert(row.id.as_str()))
            .map(|row| row.id.clone())
            .collect()
    };
    append::forget(&stream, |id| {
        repeated.contains(id) || rows[..first_tracked].iter().any(|row| row.id == id)
    });
    let mut full = Vec::new();
    let mut appends = Vec::new();
    for (index, row) in rows.iter_mut().enumerate() {
        let tracked = index >= first_tracked && !repeated.contains(&row.id);
        match tracked
            .then(|| append::track(stream.clone(), &mut *row))
            .flatten()
        {
            Some(append) => appends.push(append),
            None => full.push(row.clone()),
        }
    }
    publish_chat_msgs(
        ui,
        tab_id,
        ChatEmission {
            traced: &rows,
            messages: &full,
            appends: (!appends.is_empty()).then_some(appends.as_slice()),
        },
        cursor,
        source_session_id,
        session_binding_nonce,
        None,
    );
}

/// A live runtime row goes out in full the first time and after any change other than
/// growth of its text; while it only grows, the event carries just the appended suffix.
pub(crate) fn emit_live_runtime_chat_msg(
    ui: &dyn UiEvents,
    tab_id: &str,
    _message: &ChatMsg,
    _cursor: Option<&str>,
    source_session_id: Option<&str>,
    session_binding_nonce: Option<&str>,
    origin: Option<&LiveRuntimeOrigin>,
) {
    if let Some(session) = runtime_owner(tab_id, source_session_id, session_binding_nonce) {
        crate::service::agent_runtime::host_transcript::publish_to(ui, &session, origin);
    }
}

fn runtime_owner(
    tab: &str,
    thread: Option<&str>,
    nonce: Option<&str>,
) -> Option<Arc<crate::service::agent_runtime::engine::Session>> {
    crate::service::agent_runtime::engine::for_tab(tab).filter(|session| {
        let context = session.context.lock();
        context.thread_id.as_deref() == thread && Some(context.binding_nonce.as_str()) == nonce
    })
}

struct ChatEmission<'a> {
    /// The complete rows the event describes, for host diagnostics.
    traced: &'a [ChatMsg],
    messages: &'a [ChatMsg],
    appends: Option<&'a [ChatRowAppend]>,
}

fn publish_chat_msgs(
    ui: &dyn UiEvents,
    tab_id: &str,
    emission: ChatEmission<'_>,
    cursor: Option<&str>,
    source_session_id: Option<&str>,
    session_binding_nonce: Option<&str>,
    origin: Option<&LiveRuntimeOrigin>,
) {
    let event = format!("tab-chat-msg-{}", tab_id);
    let trace = crate::service::agent_runtime::model::responsiveness::binding(
        tab_id,
        source_session_id,
        session_binding_nonce,
    );
    let payload = ChatMsgEvent {
        diagnostic_epoch: trace.and_then(|trace| trace.epoch()),
        diagnostic_live: trace.and(origin),
        tab_id,
        messages: emission.messages,
        cursor,
        start_offset: None,
        offset: None,
        source_session_id,
        session_binding_nonce,
        appends: emission.appends,
    };
    if let Some(trace) = trace {
        for row in emission.traced {
            trace.row("host_emit_begin", row);
        }
    }
    ui.emit(
        &event,
        serde_json::to_value(&payload).unwrap_or(serde_json::Value::Null),
    );
    if let Some(trace) = trace {
        for row in emission.traced {
            trace.row("host_emit_end", row);
        }
    }
}

pub struct TauriStructuredSink {
    journal: Arc<TabLifecycleJournal>,
    service: std::sync::Weak<ServiceContext>,
    mux: MuxState,
    source_session_id: Option<String>,
    session_binding_nonce: Option<String>,
    send_ledger: Option<Arc<crate::service::chat_send_transaction::ChatSendLedger>>,
}

impl StructuredSink for TauriStructuredSink {
    fn observe(&self, tab: &str, records: &[crate::agent::chat_types::RichMessage]) {
        if let (Some(session), Some(nonce), Some(svc)) = (
            self.source_session_id.as_deref(),
            self.session_binding_nonce.as_deref(),
            self.service.upgrade(),
        ) {
            crate::service::provider_signals::apply_structured(&svc, tab, session, nonce, records);
        }
    }

    fn emit(&self, tab_id: &str, messages: Vec<ChatMsg>, cursor: Option<String>) {
        self.emit_from(tab_id, messages, None, cursor);
    }

    fn emit_from(
        &self,
        tab_id: &str,
        messages: Vec<ChatMsg>,
        from: Option<String>,
        cursor: Option<String>,
    ) {
        let messages: Vec<_> = messages.into_iter().map(ChatMsg::with_segments).collect();
        let (Some(svc), Some(session)) =
            (self.service.upgrade(), self.source_session_id.as_deref())
        else {
            return;
        };
        if let (Some(session_id), Some(binding_nonce)) = (
            self.source_session_id.as_deref(),
            self.session_binding_nonce.as_deref(),
        ) {
            crate::service::public_send_readiness::note_bootstrap_turn(
                &self.mux,
                tab_id,
                session_id,
                binding_nonce,
                &messages,
            );
        }
        let statuses = reconcile_current_session_turns(
            &self.journal,
            &self.mux,
            self.send_ledger.as_deref(),
            tab_id,
            self.source_session_id.as_deref(),
            self.session_binding_nonce.as_deref(),
            &messages,
            None,
        );
        let published = input_claims::apply(session, messages, &statuses, |status| {
            self.send_ledger
                .as_ref()
                .and_then(|ledger| ledger.claimed_input_content(status))
        })
        .and_then(|messages| {
            super::host_pty_transcript::publish_structured(
                &svc,
                tab_id,
                session,
                self.session_binding_nonce.as_deref(),
                &messages,
                from.as_deref(),
                cursor.as_deref(),
            )
        });
        if let Err(error) = published {
            super::host_pty_transcript::invalidate(
                &svc,
                tab_id,
                session,
                self.session_binding_nonce.as_deref(),
            );
            log::warn!("[chat-transcript] structured input batch not published: {error}");
            return;
        }
        emit_delivery_statuses(&svc, statuses);
        let pty_id = self
            .mux
            .read()
            .get_tab(tab_id)
            .and_then(|tab| tab.pty_id.clone());
        if let Some(pty_id) = pty_id {
            crate::service::pty_io::submit_transaction::wake_submit_cycle(&pty_id);
        }
        if let Some(service) = self.service.upgrade() {
            service.run_watcher.check_pending_cron(&service, tab_id);
        }
    }
}

pub fn make_sink(
    journal: Arc<TabLifecycleJournal>,
    svc: &ServiceContext,
    mux: MuxState,
    source_session_id: Option<String>,
    session_binding_nonce: Option<String>,
    send_ledger: Option<Arc<crate::service::chat_send_transaction::ChatSendLedger>>,
) -> Arc<dyn StructuredSink> {
    Arc::new(TauriStructuredSink {
        journal,
        service: svc.weak_self(),
        mux,
        source_session_id,
        session_binding_nonce,
        send_ledger,
    })
}

pub struct ChatBackendStructuredSink {
    inner: Arc<dyn StructuredSink>,
    history: super::chatbackend_history::SharedHistory,
}

impl ChatBackendStructuredSink {
    pub fn new(
        inner: Arc<dyn StructuredSink>,
        plugin_id: &str,
        session_id: &str,
        meta: Option<&serde_json::Value>,
    ) -> Self {
        let history = super::chatbackend_history::ChatBackendHistory::shared(plugin_id, session_id);
        if let Some(cfg) = meta {
            history.lock().ensure_meta(cfg);
        }
        Self { inner, history }
    }
}

impl StructuredSink for ChatBackendStructuredSink {
    fn emit(&self, tab_id: &str, messages: Vec<ChatMsg>, cursor: Option<String>) {
        self.emit_from(tab_id, messages, None, cursor);
    }

    fn emit_from(
        &self,
        tab_id: &str,
        messages: Vec<ChatMsg>,
        from: Option<String>,
        cursor: Option<String>,
    ) {
        let messages = drop_already_stored_inbound(messages);
        if messages.is_empty() {
            return;
        }
        if let Err(error) = self.history.lock().try_upsert(&messages) {
            log::warn!("[chatbackend] transcript not published: {error}");
            return;
        }
        self.inner.emit_from(tab_id, messages, from, cursor);
    }
}

fn drop_already_stored_inbound(messages: Vec<ChatMsg>) -> Vec<ChatMsg> {
    messages
        .into_iter()
        .filter(|msg| !is_already_stored_inbound(msg))
        .collect()
}

fn is_already_stored_inbound(msg: &ChatMsg) -> bool {
    msg.kind == "user"
        && crate::message_markers::parse_host_injected(&msg.content).is_some_and(|marker| {
            matches!(
                marker.kind.as_str(),
                "tab"
                    | "cli"
                    | "report"
                    | "system"
                    | "reminder"
                    | "mesh"
                    | "telegram"
                    | "pebble"
                    | "plugin"
            )
        })
}

/// Adapter that turns a JSONL [`DeltaSink`] (RichMessage) into the structured
/// `tab-chat-msg-{id}` stream: it flattens each RichMessage via
/// `rich_to_chat_msgs_live` and emits `ChatMsg`s — the SAME shape the snapshot and
/// the DB-backed providers use. This is what lets JSONL providers (claude,
/// codex) and sqlite providers (opencode) share one client rendering path.
pub struct FlattenDeltaSink {
    journal: Arc<TabLifecycleJournal>,
    service: std::sync::Weak<ServiceContext>,
    mux: MuxState,
    source_session_id: Option<String>,
    session_binding_nonce: Option<String>,
    send_ledger: Option<Arc<crate::service::chat_send_transaction::ChatSendLedger>>,
    /// Monotonic stream `seq`, seeded past the snapshot's message count. Ids come
    /// from each row's uuid or record anchor; only an unanchored row uses it.
    base: std::sync::atomic::AtomicUsize,
}

impl super::tailer::DeltaSink for FlattenDeltaSink {
    fn emit(
        &self,
        tab_id: &str,
        messages: Vec<crate::agent::chat_types::RichMessage>,
        start_offset: u64,
        offset: u64,
    ) {
        self.emit_inner(tab_id, messages, start_offset, offset, None);
    }

    fn emit_sourced(
        &self,
        tab_id: &str,
        messages: Vec<crate::agent::chat_types::RichMessage>,
        range: super::tailer::SourceRange,
    ) {
        self.emit_inner(
            tab_id,
            messages,
            range.start_offset,
            range.offset,
            Some(range),
        );
    }
}

impl FlattenDeltaSink {
    fn emit_inner(
        &self,
        tab_id: &str,
        messages: Vec<crate::agent::chat_types::RichMessage>,
        start_offset: u64,
        offset: u64,
        source_range: Option<super::tailer::SourceRange>,
    ) {
        use std::sync::atomic::Ordering;
        let (Some(svc), Some(session)) =
            (self.service.upgrade(), self.source_session_id.as_deref())
        else {
            return;
        };
        let Some(range) = source_range
            .as_ref()
            .filter(|range| range.offset > range.start_offset)
        else {
            if let Err(error) = super::host_pty_transcript::publish_notices(
                &svc,
                tab_id,
                session,
                self.session_binding_nonce.as_deref(),
                &messages,
                start_offset,
            ) {
                log::warn!("[chat-transcript] source notice not published: {error}");
            }
            return;
        };
        let projected = super::host_pty_transcript::project_sourced_rows(
            &svc, tab_id, session, &messages, range,
        );
        if let (Some(session), Some(nonce), Some(svc)) = (
            self.source_session_id.as_deref(),
            self.session_binding_nonce.as_deref(),
            self.service.upgrade(),
        ) {
            crate::service::provider_signals::apply(&svc, tab_id, session, nonce, &messages);
            crate::service::background_work::apply(&svc, tab_id, session, nonce, &messages);
            if let Some(context) = messages
                .iter()
                .rev()
                .find_map(|message| message.context_usage.clone())
            {
                crate::service::context_feed::apply(&svc, tab_id, session, nonce, context);
            }
        }
        let mut out: Vec<ChatMsg> = Vec::new();
        let mut positions = Vec::new();
        for r in &messages {
            let base = self.base.fetch_add(1, Ordering::Relaxed);
            let flattened = super::rich_to_chat_msgs_live(r, base);
            positions.extend(
                std::iter::repeat(TurnPosition {
                    record_start: r.record_start,
                    record_row: r.record_row,
                })
                .take(flattened.len()),
            );
            out.extend(flattened);
        }
        if out.is_empty() && start_offset == offset {
            return;
        }
        if let (Some(session_id), Some(binding_nonce)) = (
            self.source_session_id.as_deref(),
            self.session_binding_nonce.as_deref(),
        ) {
            crate::service::public_send_readiness::note_bootstrap_turn(
                &self.mux,
                tab_id,
                session_id,
                binding_nonce,
                &out,
            );
        }
        let provenance = source_range.map(|range| LiveProvenance {
            source_session_id: self.source_session_id.clone().unwrap_or_default(),
            source_binding_nonce: self.session_binding_nonce.clone(),
            range,
            positions,
        });
        if let Some(incarnation) = provenance
            .as_ref()
            .and_then(|p| p.range.incarnation.as_ref())
        {
            super::stamp_record_incarnation(&mut out, &incarnation.durable_id);
        }
        let statuses = reconcile_current_session_turns(
            &self.journal,
            &self.mux,
            self.send_ledger.as_deref(),
            tab_id,
            self.source_session_id.as_deref(),
            self.session_binding_nonce.as_deref(),
            &out,
            provenance.as_ref(),
        );
        let published = projected
            .and_then(|rows| {
                input_claims::apply(session, rows, &statuses, |status| {
                    self.send_ledger
                        .as_ref()
                        .and_then(|ledger| ledger.claimed_input_content(status))
                })
            })
            .and_then(|rows| {
                super::host_pty_transcript::publish_sourced_rows(
                    &svc,
                    tab_id,
                    session,
                    self.session_binding_nonce.as_deref(),
                    rows,
                    &provenance.as_ref().expect("sourced file batch").range,
                )
            });
        if let Err(error) = published {
            super::host_pty_transcript::invalidate(
                &svc,
                tab_id,
                session,
                self.session_binding_nonce.as_deref(),
            );
            log::warn!("[chat-transcript] file input batch not published: {error}");
            return;
        }
        emit_delivery_statuses(&svc, statuses);
    }
}

pub fn make_flatten_sink(
    journal: Arc<TabLifecycleJournal>,
    svc: &ServiceContext,
    mux: MuxState,
    base_start: usize,
    source_session_id: Option<String>,
    session_binding_nonce: Option<String>,
    send_ledger: Option<Arc<crate::service::chat_send_transaction::ChatSendLedger>>,
) -> Arc<dyn super::tailer::DeltaSink> {
    Arc::new(FlattenDeltaSink {
        journal,
        service: svc.weak_self(),
        mux,
        source_session_id,
        session_binding_nonce,
        send_ledger,
        base: std::sync::atomic::AtomicUsize::new(base_start),
    })
}

fn reconcile_current_session_turns(
    journal: &TabLifecycleJournal,
    mux: &MuxState,
    ledger: Option<&crate::service::chat_send_transaction::ChatSendLedger>,
    tab_id: &str,
    source_session_id: Option<&str>,
    source_binding_nonce: Option<&str>,
    messages: &[ChatMsg],
    provenance: Option<&LiveProvenance>,
) -> Vec<crate::service::chat_send_transaction::ChatSendStatus> {
    note_current_session_conversation(
        journal,
        mux,
        ledger,
        tab_id,
        source_session_id,
        source_binding_nonce,
        messages,
    );
    current_binding_turn_confirmations(
        mux,
        ledger,
        tab_id,
        source_session_id,
        source_binding_nonce,
        messages,
        provenance,
    )
}

fn emit_delivery_statuses(
    svc: &ServiceContext,
    statuses: Vec<crate::service::chat_send_transaction::ChatSendStatus>,
) {
    for status in statuses {
        svc.ui.emit(
            "chat-send-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
    }
}

fn note_current_session_conversation(
    journal: &TabLifecycleJournal,
    mux: &MuxState,
    ledger: Option<&crate::service::chat_send_transaction::ChatSendLedger>,
    tab_id: &str,
    source_session_id: Option<&str>,
    source_binding_nonce: Option<&str>,
    messages: &[ChatMsg],
) {
    let Some(session_id) = source_session_id.filter(|_| ledger.is_some()) else {
        return;
    };
    if !source_is_current_binding(mux, tab_id, session_id, source_binding_nonce)
        || !messages.iter().any(|message| message.kind == "user")
    {
        return;
    }
    let Some(key) = mux.read().lifecycle_key(tab_id) else {
        return;
    };
    if let Err(error) = journal.note_conversation_started(key, session_id) {
        log::warn!("[conversation-evidence] Tab {tab_id}: {error}");
    }
}

/// The full live confirmation gate: only turns attributed to the tab's CURRENT
/// bound session (id + nonce) may consume pending sends from the ledger.
pub(crate) fn current_binding_turn_confirmations(
    mux: &MuxState,
    ledger: Option<&crate::service::chat_send_transaction::ChatSendLedger>,
    tab_id: &str,
    source_session_id: Option<&str>,
    source_binding_nonce: Option<&str>,
    messages: &[ChatMsg],
    provenance: Option<&LiveProvenance>,
) -> Vec<crate::service::chat_send_transaction::ChatSendStatus> {
    let (Some(ledger), Some(source_session_id)) = (ledger, source_session_id) else {
        return Vec::new();
    };
    if let Some(nonce) = source_binding_nonce {
        ledger.reconcile_provisional_launch(tab_id, Some((source_session_id, nonce)));
    }
    if !source_is_current_binding(mux, tab_id, source_session_id, source_binding_nonce) {
        return Vec::new();
    }
    crate::service::chat_send_transaction::delivered_turn_confirmations(
        ledger,
        tab_id,
        source_session_id,
        source_binding_nonce,
        messages,
        provenance,
    )
}

fn source_is_current_binding(
    mux: &MuxState,
    tab_id: &str,
    source_session_id: &str,
    source_binding_nonce: Option<&str>,
) -> bool {
    let current = {
        let mux = mux.read();
        mux.get_tab(tab_id).map(|tab| {
            (
                tab.agent_session_id.clone(),
                tab.session_binding_nonce.clone(),
            )
        })
    };
    current.is_some_and(|(session_id, binding_nonce)| {
        session_id.as_deref() == Some(source_session_id)
            && binding_nonce.as_deref() == source_binding_nonce
    })
}

#[cfg(test)]
mod offset_tests;

#[cfg(test)]
mod tests;

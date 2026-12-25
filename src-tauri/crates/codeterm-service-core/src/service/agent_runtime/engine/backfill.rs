use super::{RuntimePhase, Session};
use crate::service::tab_chat::runtime_stored::bootstrap_origin;
use crate::service::{
    agent_runtime::model::{HistoryBackfill, REREADABLE_CACHE_BYTES, REREADABLE_CACHE_ROWS},
    ServiceContext,
};
use codeterm_plugin::agent_runtime::*;
use codeterm_types::agent::chat_types::ChatMsg;
use std::{
    collections::HashSet,
    future::Future,
    sync::{Arc, LazyLock},
    time::Instant,
};

use super::super::{model::RuntimeFailure, process::Process};

#[path = "backfill/restored_status.rs"]
mod restored_status;

#[path = "backfill/older.rs"]
pub(in crate::service::agent_runtime) mod older;

const STARTUP_HISTORY_PAGES: u32 = 2;
const HISTORY_CONCURRENCY: usize = 2;
static HISTORY_READS: LazyLock<tokio::sync::Semaphore> =
    LazyLock::new(|| tokio::sync::Semaphore::new(HISTORY_CONCURRENCY));

pub(super) trait HistoryPort {
    fn read(
        &mut self,
        cursor: Option<String>,
    ) -> impl Future<Output = Result<RuntimeResult, RuntimeFailure>> + Send;
    fn questions(
        &mut self,
        questions: Vec<RuntimeHistoryQuestion>,
    ) -> impl Future<Output = Result<(), RuntimeFailure>> + Send;
    fn page_landed(&mut self, _ordinal: u32) {}
    fn restored_state(&mut self, _state: RuntimeTurnState) {}
}

/// History replay of one epoch: requested newest first; a plugin that answers ascending
/// is replayed whole before Ready and lands as one block.
#[derive(Clone)]
pub(super) struct Replay {
    epoch: u64,
    generation: u64,
    thread: String,
    cursor: Option<String>,
    cursors: HashSet<String>,
    history: RuntimeHistory,
    answers: Vec<ChatMsg>,
    ascending: Vec<ChatMsg>,
    has_open_turn: bool,
    pub pages: u32,
    pub rows: usize,
    seen_rows: usize,
    bytes: usize,
    pub descending: bool,
    pub done: bool,
    startup_limit: Option<u32>,
}

/// Whether the session still runs this thread in this epoch, with the history this generation began.
fn is_current(session: &Session, epoch: u64, generation: u64, thread: &str, ready: bool) -> bool {
    let (state_epoch, phase_ready) = {
        let state = session.state.lock();
        (state.epoch, matches!(state.phase, RuntimePhase::Ready))
    };
    let (context_epoch, current_thread) = {
        let context = session.context.lock();
        (context.epoch, context.thread_id.clone())
    };
    state_epoch == epoch
        && context_epoch == epoch
        && (!ready || phase_ready)
        && current_thread.as_deref() == Some(thread)
        && session.cache.lock().backfill_current(generation)
}

/// Brings rows as the agent stored them to the form the chat shows.
async fn prepared(
    session: &Session,
    thread: &str,
    mut rows: Vec<ChatMsg>,
) -> Result<Vec<ChatMsg>, RuntimeFailure> {
    for row in &mut rows {
        super::super::subscriber::reconcile_finished_item(session, thread, row);
    }
    let context = session.context.lock().clone();
    let provider = session.provider.clone();
    let thread = thread.to_owned();
    tokio::task::spawn_blocking(move || {
        bootstrap_origin::hydrate(&context, &provider, &mut rows);
        super::super::inbound::expand_owner_digest_rows_for_session(
            Some(&provider),
            Some(&thread),
            rows,
        )
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))
}

impl Replay {
    pub fn new(epoch: u64, generation: u64, thread: &str) -> Self {
        Self {
            epoch,
            generation,
            thread: thread.into(),
            cursor: None,
            cursors: HashSet::new(),
            history: RuntimeHistory::default(),
            answers: Vec::new(),
            ascending: Vec::new(),
            has_open_turn: false,
            pages: 0,
            rows: 0,
            seen_rows: 0,
            bytes: 0,
            descending: false,
            done: false,
            startup_limit: None,
        }
    }

    pub fn bound_startup(&mut self) {
        self.startup_limit = Some(STARTUP_HISTORY_PAGES);
    }

    /// Startup has enough. Older pages come from the stored file, or on demand from the agent.
    fn filled(&self) -> bool {
        match self.startup_limit {
            Some(limit) => self.pages >= limit,
            None => self.rows >= REREADABLE_CACHE_ROWS || self.bytes >= REREADABLE_CACHE_BYTES,
        }
    }

    /// Whether a reader can still ask the agent for pages this replay did not read.
    fn leaves_older(&self) -> bool {
        !self.done && self.descending && self.startup_limit.is_none()
    }

    fn current(&self, session: &Session, ready: bool) -> bool {
        is_current(session, self.epoch, self.generation, &self.thread, ready)
    }

    async fn page<P: HistoryPort>(
        &mut self,
        session: &Session,
        port: &mut P,
        ready: bool,
    ) -> Result<(), RuntimeFailure> {
        if !self.current(session, ready) {
            return Err(RuntimeFailure::Superseded);
        }
        let started = Instant::now();
        log::debug!(
            "[chat_backfill] tab={} page={} cursor_bytes={} phase=read",
            session.context.lock().tab_id,
            self.pages + 1,
            self.cursor.as_ref().map_or(0, String::len)
        );
        let result = port.read(self.cursor.clone()).await;
        log::debug!(
            "[chat_backfill] page={} elapsed_us={} ok={}",
            self.pages + 1,
            started.elapsed().as_micros(),
            result.is_ok()
        );
        let RuntimeResult::HistoryPage {
            thread_id,
            items,
            next_cursor,
            mut open_items,
            questions,
            order,
        } = result?
        else {
            return Err(RuntimeFailure::HookFailed(
                "History result is invalid".into(),
            ));
        };
        if thread_id != self.thread || !self.current(session, ready) {
            return Err(RuntimeFailure::Superseded);
        }
        let descending = order == Some(HistoryOrder::Desc);
        if self.pages == 0 {
            self.descending = descending;
        } else if descending != self.descending {
            return Err(RuntimeFailure::HookFailed(
                "History order changed between pages".into(),
            ));
        }
        self.answers.extend(
            items
                .iter()
                .filter(|item| {
                    item.kind == "user"
                        && serde_json::from_str::<serde_json::Value>(&item.content).is_ok_and(
                            |answer| answer["itemId"].is_string() && answer["answers"].is_array(),
                        )
                })
                .cloned(),
        );
        self.history.reconcile_questions(&self.answers, questions);
        if !self.history.questions().is_empty() {
            port.questions(self.history.questions()).await?;
            if !self.current(session, ready) {
                return Err(RuntimeFailure::Superseded);
            }
        }
        if next_cursor
            .as_ref()
            .is_some_and(|next| self.cursors.contains(next))
        {
            return Err(RuntimeFailure::HookFailed(
                "History cursor did not advance".into(),
            ));
        }
        self.pages += 1;
        open_items.retain(|open| {
            !session
                .completions
                .lock()
                .contains(&self.thread, &open.turn_id)
        });
        self.has_open_turn |= !open_items.is_empty();
        let mut rows = items;
        for open in &open_items {
            if !rows.iter().any(|row| row.id == open.item.id) {
                rows.push(open.item.clone());
            }
        }
        let rows = prepared(session, &self.thread, rows).await?;
        if !self.current(session, ready) {
            return Err(RuntimeFailure::Superseded);
        }
        self.seen_rows += rows.len();
        session.cache.lock().note_history_page();
        if self.descending {
            if self.startup_limit.is_none() {
                self.bytes += rows
                    .iter()
                    .filter_map(|row| serde_json::to_vec(row).ok())
                    .map(|row| row.len())
                    .sum::<usize>();
            }
            self.rows += session.cache.lock().reconcile_backfill(rows);
        } else {
            self.ascending.extend(rows);
            if next_cursor.is_none() {
                let rows = std::mem::take(&mut self.ascending);
                self.rows += session.cache.lock().reconcile_backfill(rows);
            }
        }
        let restored = (self.rows as u64).max(self.seen_rows as u64);
        if restored > 0 {
            let mut context = session.context.lock();
            context.restored_row_ordinal =
                Some(restored.max(context.restored_row_ordinal.unwrap_or_default()));
        }
        let (retained_rows, retained_bytes) = session.cache.lock().retained();
        log::debug!(
            "[chat_backfill] tab={} page={} retained_rows={retained_rows} retained_bytes={retained_bytes} startup_limit={:?}",
            session.context.lock().tab_id, self.pages, self.startup_limit
        );
        adopt_open_turns(session, &self.thread, &open_items);
        if (self.descending && self.pages == 1) || (!self.descending && next_cursor.is_none()) {
            let items = session.cache.lock().snapshot();
            if let Some(state) = restored_status::history_state(&items, self.has_open_turn) {
                port.restored_state(state);
            }
        }
        port.page_landed(self.pages);
        match next_cursor {
            None => self.done = true,
            Some(next) => {
                self.cursors.insert(next.clone());
                self.cursor = Some(next);
            }
        }
        Ok(())
    }

    /// Lands the newest page before Ready so an open restored turn is adopted for steering.
    pub async fn first<P: HistoryPort>(
        &mut self,
        session: &Session,
        port: &mut P,
    ) -> Result<(), RuntimeFailure> {
        self.page(session, port, false).await?;
        if !self.descending && !self.done && self.startup_limit.is_some() {
            return Err(RuntimeFailure::HookFailed(
                "Rereadable history must honor descending order".into(),
            ));
        }
        while !self.descending && !self.done {
            self.page(session, port, false).await?;
        }
        Ok(())
    }

    /// Lands older pages until startup has enough; refuses to read unless the epoch is Ready.
    pub async fn rest<P: HistoryPort>(
        &mut self,
        session: &Session,
        port: &mut P,
    ) -> Result<(), RuntimeFailure> {
        while !self.done && !self.filled() {
            self.page(session, port, true).await?;
        }
        Ok(())
    }
}

fn adopt_open_turns(session: &Session, thread: &str, open_items: &[OpenItem]) {
    for open in open_items {
        let mut context = session.context.lock();
        if context.active_turn_id.is_none()
            && !session.completions.lock().contains(thread, &open.turn_id)
        {
            context.active_turn_id = Some(open.turn_id.clone());
        }
    }
}

pub(super) struct RpcPort {
    svc: ServiceContext,
    session: Arc<Session>,
    process: Arc<Process>,
    tab: String,
    thread: String,
    /// A person waits for this page, so it does not queue behind chats that open in the background.
    reader: bool,
}

impl RpcPort {
    fn for_reader(
        svc: &ServiceContext,
        session: &Arc<Session>,
        process: &Arc<Process>,
        tab: &str,
        thread: &str,
    ) -> Self {
        Self {
            reader: true,
            ..Self::new(svc, session, process, tab, thread)
        }
    }

    pub fn new(
        svc: &ServiceContext,
        session: &Arc<Session>,
        process: &Arc<Process>,
        tab: &str,
        thread: &str,
    ) -> Self {
        Self {
            svc: svc.clone(),
            session: session.clone(),
            process: process.clone(),
            tab: tab.into(),
            thread: thread.into(),
            reader: false,
        }
    }
}

impl HistoryPort for RpcPort {
    async fn read(&mut self, cursor: Option<String>) -> Result<RuntimeResult, RuntimeFailure> {
        let _permit = match self.reader {
            true => None,
            false => Some(
                HISTORY_READS
                    .acquire()
                    .await
                    .map_err(|_| RuntimeFailure::Superseded)?,
            ),
        };
        let provider = self.session.provider.clone();
        super::run(
            &self.svc,
            &provider,
            &self.session,
            &self.process,
            RuntimeOperation::ReadHistory {
                thread_id: self.thread.clone(),
                cursor,
                order: Some(HistoryOrder::Desc),
            },
        )
        .await
    }
    async fn questions(
        &mut self,
        questions: Vec<RuntimeHistoryQuestion>,
    ) -> Result<(), RuntimeFailure> {
        let owner = self.svc.clone();
        let target = self.tab.clone();
        let thread = self.thread.clone();
        let questions = tokio::task::spawn_blocking(move || {
            owner
                .pending_delivery_payloads
                .user_sends
                .persist_runtime_history_questions(&target, &thread, questions)
        })
        .await
        .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?
        .map_err(RuntimeFailure::HookFailed)?;
        super::super::question_delivery::publish(&self.svc, &self.tab, &self.session, questions)
            .map_err(RuntimeFailure::HookFailed)
    }
    fn page_landed(&mut self, ordinal: u32) {
        crate::startup::boot_timing::mark(&self.tab, None, format!("history_page_{ordinal}"));
        super::publish(&self.svc, &self.tab, &self.session);
    }
    fn restored_state(&mut self, state: RuntimeTurnState) {
        let context = self.session.context.lock().clone();
        if context.thread_id.as_deref() != Some(self.thread.as_str()) {
            return;
        }
        let clear_candidate = {
            let mut mux = self.svc.mux.write();
            let Some(tab) = mux.get_tab_mut(&self.tab).filter(|tab| {
                tab.agent_session_id.as_deref() == Some(self.thread.as_str())
                    && tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
                    && tab.agent_state.is_none()
            }) else {
                return;
            };
            log::debug!(
                "[restore-status] tab={} thread={} history={state:?}",
                self.tab,
                self.thread
            );
            tab.agent_state = Some(crate::agent::state_verdict::live_state_for_runtime(
                &state, None, None,
            ));
            matches!(state, RuntimeTurnState::Idle)
                && tab
                    .turn_resume
                    .as_ref()
                    .is_none_or(|mark| mark.settled.is_some())
        };
        if clear_candidate {
            clear_restored_turn_start_if_idle(
                &self.session,
                &self.thread,
                &context.binding_nonce,
                context.epoch,
            );
        }
    }
}

/// Clears only an unchanged restored turn-start timestamp when no live turn or
/// submitted turn request is in flight. Uses the session lock order
/// `context -> turn_requests -> state` with no guards held across `.await`.
fn clear_restored_turn_start_if_idle(
    session: &Session,
    thread: &str,
    binding_nonce: &str,
    epoch: u64,
) -> bool {
    let ctx = session.context.lock();
    if ctx.thread_id.as_deref() != Some(thread)
        || ctx.binding_nonce != binding_nonce
        || ctx.epoch != epoch
        || ctx.active_turn_id.is_some()
        || !ctx.active_turns.is_empty()
        || ctx.pending_request.is_some()
    {
        return false;
    }
    let requests = session.turn_requests.lock();
    if !requests.is_empty() {
        return false;
    }
    let mut state = session.state.lock();
    state.clear_unchanged_restored_turn_start()
}

pub(super) struct Reopen {
    pub started: Instant,
    pub spawned_ms: Option<u128>,
    pub initialized_ms: u128,
    pub resumed_ms: u128,
    pub first_page_ms: u128,
    pub ready_ms: u128,
}

/// Records the replay outcome once for its generation; a newer generation owns the state.
pub(super) fn finish(
    port: &RpcPort,
    replay: &Replay,
    mut outcome: Result<(), RuntimeFailure>,
    reopen: &Reopen,
) {
    if let Err(reason) = &outcome {
        if replay.leaves_older() && !matches!(reason, RuntimeFailure::Superseded) {
            log::warn!(
                "[agent-runtime] tab={} history page {} is left to a reader: {reason}",
                port.tab,
                replay.pages + 1
            );
            outcome = Ok(());
        }
    }
    let landed = match &outcome {
        Ok(()) => HistoryBackfill::Complete,
        Err(_) => HistoryBackfill::Failed,
    };
    let mut checkpoint = port.session.history_retry.lock();
    if !port
        .session
        .cache
        .lock()
        .finish_backfill(replay.generation, landed)
    {
        return;
    }
    let tab = port.tab.as_str();
    *checkpoint = outcome
        .as_ref()
        .err()
        .filter(|reason| !matches!(reason, RuntimeFailure::Superseded))
        .map(|reason| FailedReplay {
            replay: replay.clone(),
            error: format!("History page {}: {reason}", replay.pages + 1),
        });
    drop(checkpoint);
    let older = &port.session.older_history;
    if outcome.is_ok() && replay.leaves_older() {
        older.keep(&port.session, replay);
    } else {
        older.clear();
    }
    match outcome {
        Ok(()) => {
            super::super::transcript::schedule_fallback_mirror(&port.session);
            crate::startup::boot_timing::mark(
                tab,
                None,
                if replay.done {
                    "history_complete"
                } else {
                    "history_startup_complete"
                },
            );
            log::debug!(
                "[agent-runtime] tab={tab} reopen spawn={} init={}ms resume={}ms first_page={}ms ready={}ms history={}ms pages={} rows={}",
                reopen
                    .spawned_ms
                    .map_or_else(|| "reused".to_string(), |ms| format!("{ms}ms")),
                reopen.initialized_ms,
                reopen.resumed_ms,
                reopen.first_page_ms,
                reopen.ready_ms,
                reopen.started.elapsed().as_millis(),
                replay.pages,
                replay.rows,
            );
        }
        Err(RuntimeFailure::Superseded) => {
            log::debug!("[agent-runtime] tab={tab} history backfill superseded");
        }
        Err(reason) => {
            log::warn!("[agent-runtime] tab={tab} history backfill failed: {reason}");
        }
    }
    super::publish(&port.svc, tab, &port.session);
}

pub(super) fn continue_in_background(mut port: RpcPort, mut replay: Replay, reopen: Reopen) {
    crate::async_runtime::spawn(async move {
        let session = port.session.clone();
        let outcome = replay.rest(&session, &mut port).await;
        finish(&port, &replay, outcome, &reopen);
    });
}

#[cfg(test)]
#[path = "backfill/tests.rs"]
mod tests;

pub(crate) struct FailedReplay {
    replay: Replay,
    pub error: String,
}

pub(crate) fn retry(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
) -> Result<bool, RuntimeFailure> {
    let checkpoint = session.history_retry.lock().take();
    let Some(checkpoint) = checkpoint else {
        return Ok(false);
    };
    let process = session.process.lock().clone();
    let Some(process) = process else {
        *session.history_retry.lock() = Some(checkpoint);
        return Err(RuntimeFailure::Superseded);
    };
    let replay = checkpoint.resume(session)?;
    let thread = replay.thread.clone();
    let port = RpcPort::new(svc, session, &process, tab, &thread);
    let reopen = Reopen {
        started: Instant::now(),
        spawned_ms: None,
        initialized_ms: 0,
        resumed_ms: 0,
        first_page_ms: 0,
        ready_ms: 0,
    };
    super::publish(svc, tab, session);
    continue_in_background(port, replay, reopen);
    Ok(true)
}

impl FailedReplay {
    fn resume(self, session: &Session) -> Result<Replay, RuntimeFailure> {
        if !self.replay.current(session, true)
            || !session.cache.lock().resume_backfill(self.replay.generation)
        {
            return Err(RuntimeFailure::Superseded);
        }
        Ok(self.replay)
    }
}

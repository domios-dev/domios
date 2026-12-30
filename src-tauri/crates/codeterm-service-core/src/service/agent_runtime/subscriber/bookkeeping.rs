use super::super::engine::{self, Session};
use super::super::events::{self, RuntimeEvent};
use super::super::model::RuntimeFailure;
use super::super::process::Process;
use crate::service::tab_chat::runtime_stored::bootstrap_origin;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use codeterm_types::agent::chat_types::ChatMsg;
use std::hash::{Hash, Hasher};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;

const MAX_RECOVERIES_PER_TURN: u32 = 8;
const MAX_RECOVERY_PAGES: usize = 12;
const RECOVERY_DEADLINE: Duration = Duration::from_secs(20);

static WARNING_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn warning_id(epoch: u64) -> String {
    let seq = WARNING_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("runtime-warning-{epoch}-{seq}")
}

#[derive(Debug)]
pub enum Step {
    Continue,
    Break,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    Lag,
    Hook,
    Publish,
    Limit,
}

/// Rows the chat may be missing in this epoch, and how often the turn may still look for them.
#[derive(Debug, Default)]
pub struct Gap {
    floor: Option<i64>,
    attempts: u32,
    noticed: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Recovery {
    None,
    Read { floor: i64 },
    Suspended,
}

impl Gap {
    /// `newest` is the last row held before the failure; an older open gap keeps its own floor.
    pub fn observe(&mut self, failed: bool, turn_ended: bool, newest: i64) -> Recovery {
        if turn_ended {
            self.attempts = 0;
        }
        if failed {
            self.floor = Some(self.floor.map_or(newest, |floor| floor.min(newest)));
        } else if !turn_ended {
            return Recovery::None;
        }
        let Some(floor) = self.floor else {
            return Recovery::None;
        };
        if self.attempts >= MAX_RECOVERIES_PER_TURN {
            return Recovery::Suspended;
        }
        self.attempts += 1;
        Recovery::Read { floor }
    }

    fn restored(&mut self) {
        self.floor = None;
    }

    fn first_notice(&mut self) -> bool {
        !std::mem::replace(&mut self.noticed, true)
    }

    #[cfg(test)]
    pub fn is_open(&self) -> bool {
        self.floor.is_some()
    }

    #[cfg(test)]
    pub fn noticed(&self) -> bool {
        self.noticed
    }
}

/// Restores rows a failure kept from the chat. It never decides whether the runtime lives.
pub async fn settle(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    epoch: u64,
    failed: Option<Reason>,
    turn_ended: bool,
    newest: i64,
) {
    let recovery = session
        .bookkeeping
        .lock()
        .observe(failed.is_some(), turn_ended, newest);
    let context = session.context.lock().clone();
    let outcome = match recovery {
        Recovery::None => return,
        Recovery::Suspended => Err(RuntimeFailure::HookFailed(
            "Recovery attempts exhausted for this turn".into(),
        )),
        Recovery::Read { floor } => {
            let mut trace =
                super::super::model::responsiveness::span(&context, "resync_begin", "resync_end");
            let result = reread(svc, session, process, floor).await;
            if let Some(trace) = &mut trace {
                trace.finish(result.is_ok());
            }
            result
        }
    };
    if session.context.lock().epoch != epoch || engine::validate_binding(svc, session).is_err() {
        return;
    }
    match outcome {
        Ok(()) => {
            log::debug!(
                "[agent-runtime] tab={} epoch={epoch} cause={failed:?} missed rows restored",
                context.tab_id
            );
            session.bookkeeping.lock().restored();
        }
        Err(reason) => {
            log::warn!(
                "[agent-runtime] tab={} epoch={epoch} cause={failed:?} rows may be missing: {reason}",
                context.tab_id
            );
            if session.bookkeeping.lock().first_notice() {
                emit_notice(svc, session, epoch);
            }
        }
    }
}

fn emit_notice(svc: &ServiceContext, session: &Session, epoch: u64) {
    let message = "Some messages may be missing here. The agent is still running.";
    show(svc, session, epoch, warning_id(epoch), message.into());
}

/// Says something in the chat once: the same message in the same scope keeps its one row.
pub fn tell(svc: &ServiceContext, session: &Session, scope: &str, message: &str) {
    let mut hasher = std::hash::DefaultHasher::new();
    message.hash(&mut hasher);
    let id = format!("runtime-warning-{scope}-{:016x}", hasher.finish());
    if session.cache.lock().rows().any(|row| row.id == id) {
        return;
    }
    let epoch = session.context.lock().epoch;
    show(svc, session, epoch, id, message.into());
}

/// Says something about the running turn, once for that turn.
pub fn tell_in_turn(svc: &ServiceContext, session: &Session, message: &str) {
    let scope = {
        let context = session.context.lock();
        let turn = context.active_turn_id.as_deref().unwrap_or("idle");
        format!("{}-{turn}", context.epoch)
    };
    tell(svc, session, &scope, message);
}

fn show(svc: &ServiceContext, session: &Session, epoch: u64, id: String, message: String) {
    let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let mut row = ChatMsg::default();
    row.id = id.clone();
    row.kind = "system".into();
    row.content = message.clone();
    row.system_subtype = Some("runtime_warning".into());
    row.timestamp = chrono::DateTime::from_timestamp_millis(at as i64).map(|t| t.to_rfc3339());
    events::fold(
        &mut session.maps.lock(),
        epoch,
        &RuntimeEvent::Warning { id, message },
    );
    let (row, cursor) = {
        let mut cache = session.cache.lock();
        let row = cache.reconcile_live(row, at);
        let cursor = cache.items_cursor_for(&row);
        (row, cursor)
    };
    let context = session.context.lock().clone();
    crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
        svc.ui.as_ref(),
        &context.tab_id,
        &[row],
        Some(&cursor),
        context.thread_id.as_deref(),
        Some(&context.binding_nonce),
    );
}

fn reads_history(session: &Session) -> bool {
    session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .and_then(|capability| capability.request_methods.get("readHistory").cloned())
        .is_some_and(|methods| !methods.is_empty())
}

/// Reads newest first and stops at the first row the chat already held at `floor`.
pub(super) async fn reread(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    floor: i64,
) -> Result<(), RuntimeFailure> {
    let context = session.context.lock().clone();
    let Some(thread_id) = context.thread_id.clone() else {
        return Ok(());
    };
    if !reads_history(session) {
        return Err(RuntimeFailure::Refused(
            "Provider history cannot be read again".into(),
        ));
    }
    let mut missed = Vec::new();
    let outcome = collect(
        svc,
        session,
        process,
        &context,
        &thread_id,
        floor,
        &mut missed,
    )
    .await;
    if matches!(outcome, Err(RuntimeFailure::Superseded)) {
        return outcome;
    }
    land(svc, session, &context, &thread_id, floor, missed).await?;
    outcome
}

async fn collect(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    thread_id: &str,
    floor: i64,
    missed: &mut Vec<ChatMsg>,
) -> Result<(), RuntimeFailure> {
    let deadline = tokio::time::Instant::now() + RECOVERY_DEADLINE;
    let mut cursor = None;
    let mut seen = std::collections::HashSet::new();
    let mut reached = false;
    for _ in 0..MAX_RECOVERY_PAGES {
        let mut trace = super::super::model::responsiveness::span(
            context,
            "resync_page_begin",
            "resync_page_end",
        );
        let page = tokio::time::timeout_at(
            deadline,
            engine::run(
                svc,
                &session.provider,
                session,
                process,
                RuntimeOperation::ReadHistory {
                    thread_id: thread_id.to_string(),
                    cursor,
                    order: Some(HistoryOrder::Desc),
                },
            ),
        )
        .await
        .unwrap_or(Err(RuntimeFailure::Deadline));
        if let Some(trace) = &mut trace {
            trace.finish(page.is_ok());
        }
        drop(trace);
        let RuntimeResult::HistoryPage {
            thread_id: read_thread,
            items,
            next_cursor,
            open_items,
            order,
            ..
        } = page?
        else {
            return Err(RuntimeFailure::HookFailed(
                "History result is invalid".into(),
            ));
        };
        // A foreign page is dropped whole, so two conversations never mix.
        if read_thread != thread_id || !current(session, context) {
            return Err(RuntimeFailure::Superseded);
        }
        if order != Some(HistoryOrder::Desc) {
            return Err(RuntimeFailure::HookFailed(
                "Missed rows need history newest first".into(),
            ));
        }
        let mut page = items;
        for open in open_items {
            adopt_open_turn(session, thread_id, &open.turn_id);
            if !page.iter().any(|row| row.id == open.item.id) {
                page.push(open.item);
            }
        }
        for row in &mut page {
            super::turn_lifecycle::reconcile_finished_item(session, thread_id, row);
        }
        page.append(missed);
        *missed = page;
        let tool_open = {
            let cache = session.cache.lock();
            reached |= cache.reaches(missed, floor);
            cache.misses_running_tool(missed, floor)
        };
        let Some(next) = next_cursor.filter(|_| !reached || tool_open) else {
            return Ok(());
        };
        if !seen.insert(next.clone()) {
            return Err(RuntimeFailure::HookFailed(
                "History cursor did not advance".into(),
            ));
        }
        cursor = Some(next);
    }
    if reached {
        Ok(())
    } else {
        Err(RuntimeFailure::HookFailed(
            "Missed rows span more history than one recovery reads".into(),
        ))
    }
}

fn current(session: &Session, context: &RuntimeContext) -> bool {
    let current = session.context.lock();
    current.epoch == context.epoch && current.thread_id == context.thread_id
}

fn adopt_open_turn(session: &Session, thread_id: &str, turn_id: &str) {
    let mut context = session.context.lock();
    if context.active_turn_id.is_none() && !session.completions.lock().contains(thread_id, turn_id)
    {
        context.active_turn_id = Some(turn_id.to_string());
    }
}

async fn land(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    thread_id: &str,
    floor: i64,
    mut missed: Vec<ChatMsg>,
) -> Result<(), RuntimeFailure> {
    if missed.is_empty() {
        return Ok(());
    }
    let owner = context.clone();
    let provider = session.provider.clone();
    let missed = tokio::task::spawn_blocking(move || {
        bootstrap_origin::hydrate(&owner, &provider, &mut missed);
        missed
    })
    .await
    .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))?;
    if !current(session, context) {
        return Err(RuntimeFailure::Superseded);
    }
    // Only its own evidence may prove a send, so an unproven one keeps its single bubble.
    let unproven_send = !session.context.lock().claimed_sends.is_empty();
    let at = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let (shown, cursor) = {
        let mut cache = session.cache.lock();
        let shown = cache.land_missed(missed, floor, unproven_send, at);
        let cursor = shown
            .iter()
            .map(|entry| entry.row.seq)
            .max()
            .map(|seq| cache.items_cursor_for_seq(seq));
        (shown, cursor)
    };
    {
        let mut maps = session.maps.lock();
        for landed in shown.iter().filter(|shown| shown.landed) {
            events::reconcile_history(&mut maps, context.epoch, thread_id, landed.row.clone());
        }
    }
    if !shown.is_empty() && svc.require_public_transcript_tab(&context.tab_id).is_ok() {
        let rows: Vec<_> = shown.into_iter().map(|shown| shown.row).collect();
        crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
            svc.ui.as_ref(),
            &context.tab_id,
            &rows,
            cursor.as_deref(),
            Some(thread_id),
            Some(&context.binding_nonce),
        );
    }
    Ok(())
}

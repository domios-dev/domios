use super::{is_current, prepared, HistoryPort, Replay, RpcPort, Session};
use crate::service::{
    agent_runtime::{
        engine::recovery::called_off,
        model::{seq_to_offset, HistoryBackfill, RuntimeFailure},
    },
    tab_chat::fork_history::sanitize_row_fork_cursor,
    ServiceContext,
};
use codeterm_plugin::agent_runtime::{HistoryOrder, RuntimeResult};
use codeterm_types::agent::chat_types::ChatMsg;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::Arc};

/// Anchor for item offsets; re-exported for tests and transport callers.
#[cfg(test)]
pub(in crate::service::agent_runtime) use crate::service::agent_runtime::model::LOADED_ROWS_START;
/// The most pages a fork or revert reads to find its message.
const FIND_PAGES: usize = 64;

#[derive(Clone)]
struct Place {
    epoch: u64,
    generation: u64,
    thread: String,
    /// Order number of the first row in memory; older ones are numbered down from it.
    first_seq: i64,
    /// Monotonic item offset of `first_seq` (`seq_to_offset(first_seq)`).
    first_offset: u64,
    /// The agent's cursor for each page, by the offset where that page ends.
    cursors: HashMap<u64, String>,
}

pub(in crate::service::agent_runtime) struct OlderPage {
    pub messages: Vec<ChatMsg>,
    /// Offset of the first row; zero when nothing older exists.
    pub start: u64,
}

/// Where a chat only its agent can read back goes on above the rows in memory. Pages pass
/// through to their reader; only their cursors stay here.
#[derive(Default)]
pub(in crate::service::agent_runtime) struct OlderHistory(Mutex<Option<Place>>);

impl OlderHistory {
    pub(super) fn keep(&self, session: &Session, replay: &Replay) {
        let mut place = self.0.lock();
        let first_seq = session.cache.lock().rows().next().map(|row| row.seq);
        *place = first_seq
            .zip(replay.cursor.clone())
            .map(|(first_seq, cursor)| {
                let first_offset = seq_to_offset(first_seq);
                Place {
                    epoch: replay.epoch,
                    generation: replay.generation,
                    thread: replay.thread.clone(),
                    first_seq,
                    first_offset,
                    cursors: HashMap::from([(first_offset, cursor)]),
                }
            });
    }

    pub(in crate::service::agent_runtime) fn clear(&self) {
        *self.0.lock() = None;
    }

    fn place(&self, session: &Session) -> Option<Place> {
        let place = self.0.lock();
        place
            .as_ref()
            .filter(|place| session.cache.lock().backfill_current(place.generation))
            .cloned()
    }

    /// Whether the agent holds rows above the ones in memory.
    pub(in crate::service::agent_runtime) fn available(&self, session: &Session) -> bool {
        self.place(session).is_some()
    }

    /// Item offset where the agent's older history begins; `None` when unavailable.
    pub(in crate::service::agent_runtime) fn first_offset(&self, session: &Session) -> Option<u64> {
        self.place(session).map(|place| place.first_offset)
    }

    /// Reads the one page ending at `before`. An offset from before a restart names no page any
    /// more, so it is refused: rows from another place must not pass for older ones.
    pub(super) async fn read<P: HistoryPort>(
        &self,
        session: &Session,
        port: &mut P,
        before: u64,
    ) -> Result<OlderPage, RuntimeFailure> {
        let place = self.place(session).ok_or(RuntimeFailure::Superseded)?;
        let current = || is_current(session, place.epoch, place.generation, &place.thread, true);
        let cursor = place
            .cursors
            .get(&before)
            .filter(|_| current())
            .ok_or(RuntimeFailure::Superseded)?;
        let RuntimeResult::HistoryPage {
            thread_id,
            items,
            next_cursor,
            order: Some(HistoryOrder::Desc),
            ..
        } = port.read(Some(cursor.clone())).await?
        else {
            return Err(RuntimeFailure::HookFailed(
                "History result is invalid".into(),
            ));
        };
        if next_cursor.as_ref() == Some(cursor) {
            return Err(RuntimeFailure::HookFailed(
                "History cursor did not advance".into(),
            ));
        }
        if thread_id != place.thread || !current() {
            return Err(RuntimeFailure::Superseded);
        }
        let mut messages = prepared(session, &place.thread, items).await?;
        {
            let cache = session.cache.lock();
            messages.retain(|row| cache.get(&row.id).is_none());
        }
        let from = before.saturating_sub(messages.len().max(1) as u64);
        let first_seq = place.first_seq + from as i64 - place.first_offset as i64;
        for (seq, row) in (first_seq..).zip(&mut messages) {
            row.seq = seq;
            row.runtime_source_item_id = None;
            sanitize_row_fork_cursor(row);
        }
        let start = if next_cursor.is_some() { from } else { 0 };
        if let Some(next) = next_cursor {
            if let Some(place) = self
                .0
                .lock()
                .as_mut()
                .filter(|kept| kept.generation == place.generation)
            {
                place.cursors.insert(start, next);
            }
        }
        Ok(OlderPage {
            messages: messages.into_iter().map(ChatMsg::with_segments).collect(),
            start,
        })
    }

    /// Makes `page` the newest rows in memory, after the agent took back every later one.
    pub(in crate::service::agent_runtime) fn become_newest(
        &self,
        session: &Session,
        page: OlderPage,
    ) {
        let mut place = self.0.lock();
        let mut cache = session.cache.lock();
        cache.reset();
        let generation = cache.begin_cached_backfill();
        cache.reconcile_backfill(page.messages);
        cache.finish_backfill(generation, HistoryBackfill::Complete);
        let first_seq = cache.rows().next().map_or(0, |row| row.seq);
        let first_offset = seq_to_offset(first_seq);
        *place = place.take().and_then(|mut place| {
            let cursor = place.cursors.remove(&page.start)?;
            Some(Place {
                generation,
                first_seq,
                first_offset,
                cursors: HashMap::from([(first_offset, cursor)]),
                ..place
            })
        });
    }
}

/// Reads the page ending at `before` from the agent.
pub(in crate::service::agent_runtime) async fn load(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    before: u64,
) -> Result<OlderPage, RuntimeFailure> {
    let process = session.process.lock().clone();
    let thread = session.context.lock().thread_id.clone();
    let (Some(process), Some(thread)) = (process, thread) else {
        return Err(RuntimeFailure::Superseded);
    };
    let mut port = RpcPort::for_reader(svc, session, &process, tab, &thread);
    session.older_history.read(session, &mut port, before).await
}

/// The newest page above the rows in memory that `wanted` accepts. Pages it refuses are dropped.
/// Stop ends the search, and so does its bound; the error says so in plain words.
pub(in crate::service::agent_runtime) async fn find(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    wanted: impl Fn(&[ChatMsg]) -> bool,
) -> Result<Option<OlderPage>, String> {
    let mut stop = session.recovery.observe();
    let search = async {
        let Some(mut before) = session.older_history.first_offset(session) else {
            return Ok(None);
        };
        for _ in 0..FIND_PAGES {
            if before == 0 || !session.older_history.available(session) {
                return Ok(None);
            }
            let page = load(svc, tab, session, before)
                .await
                .map_err(|error| format!("Older messages could not be loaded: {error}"))?;
            if wanted(&page.messages) {
                return Ok(Some(page));
            }
            before = page.start;
        }
        if before == 0 {
            return Ok(None);
        }
        Err("This message is too far back in the chat. Choose a later one".to_string())
    };
    tokio::select! {
        biased;
        _ = called_off(&mut stop, false) => Err("Stopped".into()),
        found = search => found,
    }
}

use super::super::super::model::ItemCache;
use super::{HistoryPort, Replay, RpcPort, Session};
use crate::service::{agent_runtime::model::RuntimeFailure, ServiceContext};
use parking_lot::Mutex;
use std::sync::Arc;

/// Item offset of the oldest row in memory when the startup replay stops short of the first
/// message. Older rows count down from it, so a new row never moves an offset.
pub(in crate::service::agent_runtime) const STARTUP_ROWS_START: u64 = 1 << 40;

struct Place {
    replay: Replay,
    /// The oldest row in memory when `offset` was counted.
    front: String,
    offset: u64,
}

impl Place {
    /// Rows join only above the oldest one, so its position tells how many did.
    fn settle(&mut self, cache: &ItemCache) {
        let Some(first) = cache.rows().next().filter(|row| row.id != self.front) else {
            return;
        };
        self.offset = cache
            .rows()
            .position(|row| row.id == self.front)
            .map_or(STARTUP_ROWS_START, |joined| {
                self.offset.saturating_sub(joined as u64)
            });
        self.front = first.id.clone();
    }
}

/// Where the startup replay stopped in a chat only its agent can read back, and what a reader
/// scrolling up has loaded since. A new replay or another thread makes it stale.
#[derive(Default)]
pub(in crate::service::agent_runtime) struct OlderHistory {
    reading: tokio::sync::Mutex<()>,
    place: Mutex<Option<Place>>,
}

impl OlderHistory {
    pub(super) fn keep(&self, session: &Session, replay: &Replay) {
        let mut place = self.place.lock();
        let front = session.cache.lock().rows().next().map(|row| row.id.clone());
        *place = front.map(|front| Place {
            replay: Replay {
                on_demand: true,
                ..replay.clone()
            },
            front,
            offset: STARTUP_ROWS_START,
        });
    }

    pub(in crate::service::agent_runtime) fn clear(&self) {
        *self.place.lock() = None;
    }

    /// Reads the settled place and the rows it counts from under one lock, so they always agree.
    fn settled<T>(
        &self,
        session: &Session,
        read: impl FnOnce(&Place, &ItemCache) -> Option<T>,
    ) -> Option<T> {
        let mut place = self.place.lock();
        let cache = session.cache.lock();
        let place = place
            .as_mut()
            .filter(|place| cache.backfill_current(place.replay.generation))?;
        place.settle(&cache);
        read(place, &cache)
    }

    /// Offset of the oldest row in memory, and whether the agent still holds older ones.
    pub(in crate::service::agent_runtime) fn front(
        &self,
        session: &Session,
    ) -> Option<(u64, bool)> {
        self.settled(session, |place, _| Some((place.offset, !place.replay.done)))
    }

    pub(in crate::service::agent_runtime) fn offset_of(
        &self,
        session: &Session,
        id: &str,
    ) -> Option<u64> {
        self.settled(session, |place, cache| {
            let position = cache.rows().position(|row| row.id == id)?;
            Some(place.offset + position as u64)
        })
    }

    /// Reads pages until a row above `before` is in memory. Each page is read with a copy of the
    /// replay, so a failed read leaves the place where it was.
    pub(super) async fn read<P: HistoryPort>(
        &self,
        session: &Session,
        port: &mut P,
        before: u64,
    ) -> Result<(), RuntimeFailure> {
        let _reading = self.reading.lock().await;
        while self
            .front(session)
            .is_some_and(|(front, more)| more && front >= before)
        {
            let replay = self.place.lock().as_ref().map(|place| place.replay.clone());
            let Some(mut replay) = replay else {
                break;
            };
            replay.page(session, port, true).await?;
            let mut place = self.place.lock();
            if let Some(place) = place
                .as_mut()
                .filter(|place| place.replay.generation == replay.generation)
            {
                place.replay = replay;
            }
        }
        Ok(())
    }
}

/// Makes the rows above `before` readable from memory; rows already there need no agent.
pub(in crate::service::agent_runtime) async fn load(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    before: u64,
) -> Result<(), RuntimeFailure> {
    if session
        .older_history
        .front(session)
        .is_none_or(|(front, more)| !more || front < before)
    {
        return Ok(());
    }
    let process = session.process.lock().clone();
    let thread = session.context.lock().thread_id.clone();
    let (Some(process), Some(thread)) = (process, thread) else {
        return Err(RuntimeFailure::Superseded);
    };
    let mut port = RpcPort::new(svc, session, &process, tab, &thread);
    session.older_history.read(session, &mut port, before).await
}

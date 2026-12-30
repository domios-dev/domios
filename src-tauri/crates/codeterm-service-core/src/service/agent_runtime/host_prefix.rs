use super::{engine::Session, transcript};
use crate::service::tab_chat::{host_page_edge::ToolResults, runtime_stored::frozen};
use crate::{agent::provider::AgentProvider, service::ServiceContext};
use codeterm_types::{
    agent::chat_types::ChatMsg,
    host_transcript::{HostTranscriptOlder, HostTranscriptPage},
};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
};

const FLOOR: i64 = -(1_i64 << 40);
const MAX_ROWS: usize = 8192;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_LOCATORS: usize = 32768;

pub(super) struct Prefix {
    epoch: String,
    launch_epoch: u64,
    nonce: String,
    account: String,
    thread: Option<String>,
    provider: Arc<dyn AgentProvider>,
    source: Option<frozen::Source>,
    tab: crate::multiplexer::types::Tab,
    settled_at: u64,
    read: Mutex<()>,
    state: Mutex<State>,
}

#[derive(Clone, Copy)]
struct Location {
    start: u64,
    end: u64,
    seq: i64,
}

#[derive(Default)]
struct State {
    locations: HashMap<String, Location>,
    rows: HashMap<String, (ChatMsg, usize)>,
    recent: VecDeque<String>,
    bytes: usize,
    first_window: Option<(u64, u64)>,
    removed: HashSet<String>,
    results: ToolResults,
}

pub(super) fn current(session: &Session) -> Option<Arc<Prefix>> {
    let context = session.context.lock().clone();
    let account = session.account_id();
    let epoch = session.cache.lock().counting_epoch().to_owned();
    session
        .host_publisher
        .lock()
        .prefix
        .as_ref()
        .filter(|prefix| {
            prefix.epoch == epoch
                && prefix.launch_epoch == context.epoch
                && prefix.nonce == context.binding_nonce
                && prefix.account == account
                && prefix
                    .thread
                    .as_ref()
                    .is_none_or(|thread| context.thread_id.as_ref() == Some(thread))
        })
        .cloned()
}

/// Runs on the launch's blocking worker before its new process can emit rows.
pub(super) fn prepare(svc: &ServiceContext, session: &Arc<Session>) -> Result<bool, String> {
    let Some(provider) = session.adapter.lock().clone().filter(|adapter| {
        adapter
            .agent_runtime()
            .is_some_and(|capability| capability.stored_history)
    }) else {
        return Ok(false);
    };
    let context = session.context.lock().clone();
    let account = session.account_id();
    let tab = svc
        .mux
        .read()
        .get_tab(&context.tab_id)
        .cloned()
        .ok_or("Transcript tab has closed")?;
    if tab.agent_type.as_deref() != Some(session.provider.as_str())
        || tab.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
        || crate::service::provider_accounts::selected_account(&tab) != account
    {
        return Err("Transcript source binding changed before prefix seeding".into());
    }
    if current(session).is_some() {
        return Ok(true);
    }
    session.cache.lock().reset();
    transcript::start_epoch_log(session);
    let epoch = session.cache.lock().counting_epoch().to_owned();
    let opened = context
        .thread_id
        .as_deref()
        .map(|thread| {
            frozen::open(
                svc,
                &context.tab_id,
                provider.as_ref(),
                &context.cwd,
                thread,
            )
        })
        .transpose()?
        .flatten();
    let (source, initial) = match opened {
        Some((source, page)) => (Some(source), Some(page)),
        None => (None, None),
    };
    let prefix = Arc::new(Prefix {
        epoch,
        launch_epoch: context.epoch,
        nonce: context.binding_nonce.clone(),
        account: account.clone(),
        thread: context.thread_id.clone(),
        provider,
        source,
        tab,
        settled_at: chrono::Utc::now().timestamp_millis().max(0) as u64,
        read: Mutex::new(()),
        state: Mutex::new(State::default()),
    });
    if let Some(page) = initial {
        let rows = prefix.ingest(svc, session, page)?;
        session.cache.lock().seed_prefix(rows)?;
    }
    let current_context = session.context.lock().clone();
    if current_context.binding_nonce != context.binding_nonce
        || current_context.thread_id != context.thread_id
        || session.account_id() != account
    {
        return Err("Transcript binding changed during prefix seeding".into());
    }
    session.cache.lock().bound_rereadable();
    session.host_publisher.lock().prefix = Some(prefix);
    Ok(true)
}

impl Prefix {
    pub(super) fn owns(&self, id: &str) -> bool {
        self.state.lock().locations.contains_key(id)
    }

    pub(super) fn has_rows(&self) -> bool {
        self.source
            .as_ref()
            .is_some_and(|source| source.end > source.start)
    }

    pub(super) fn has_older(&self) -> bool {
        self.source.as_ref().is_some_and(|source| {
            self.state
                .lock()
                .first_window
                .is_some_and(|(start, _)| start > source.start)
        })
    }

    fn ingest(
        &self,
        svc: &ServiceContext,
        session: &Arc<Session>,
        page: frozen::Page,
    ) -> Result<Vec<ChatMsg>, String> {
        let boundary = self
            .source
            .as_ref()
            .ok_or("Provider prefix has no file cut")?
            .end;
        if boundary > (-FLOOR) as u64
            || page.end > boundary
            || page.rows.len() as u64 > page.end.saturating_sub(page.start)
        {
            return Err("Provider prefix exceeds its canonical sequence range".into());
        }
        let rows = crate::service::tab_chat::session_segments::current_visit_prefix(
            svc, &self.tab, page.rows, page.start,
        )?;
        let mut rows: Vec<_> = rows
            .into_iter()
            .enumerate()
            .map(|(index, mut row)| {
                row.seq = page.start as i64 - boundary as i64 + index as i64;
                transcript::settle_restored_row(row, self.settled_at).0
            })
            .collect();
        let mut state = self.state.lock();
        if state.locations.len().saturating_add(
            rows.iter()
                .filter(|row| !state.locations.contains_key(&row.id))
                .count(),
        ) > MAX_LOCATORS
        {
            return Err("Provider prefix page locator budget is exhausted".into());
        }
        for row in &mut rows {
            if let Some((known, _)) = state.rows.get(&row.id) {
                *row = known.clone();
            }
        }
        let removals = state.results.reconcile(&mut rows);
        state.results.retain(&rows, 1024, 4 * 1024 * 1024)?;
        state.removed.extend(removals.iter().cloned());
        rows.retain(|row| !state.removed.contains(&row.id));
        state.first_window.get_or_insert((page.start, page.end));
        for row in &rows {
            let bytes = row_size(row)?;
            if bytes > MAX_BYTES {
                return Err("Provider prefix row exceeds its memory budget".into());
            }
            state.locations.entry(row.id.clone()).or_insert(Location {
                start: page.start,
                end: page.end,
                seq: row.seq,
            });
            if let Some((_, prior)) = state.rows.insert(row.id.clone(), (row.clone(), bytes)) {
                state.bytes = state.bytes.saturating_sub(prior);
            }
            state.bytes += bytes;
            state.recent.retain(|id| id != &row.id);
            state.recent.push_back(row.id.clone());
        }
        while state.rows.len() > MAX_ROWS || state.bytes > MAX_BYTES {
            let Some(id) = state.recent.pop_front() else {
                break;
            };
            if let Some((_, bytes)) = state.rows.remove(&id) {
                state.bytes = state.bytes.saturating_sub(bytes);
            }
        }
        drop(state);
        if session.cache.lock().counting_epoch() != self.epoch {
            return Err("Provider prefix epoch changed during its page read".into());
        }
        if !removals.is_empty() {
            session
                .cache
                .lock()
                .publish_prefix_changes(&rows, &removals)?;
            super::host_transcript::publish_retained(session);
        }
        Ok(rows)
    }

    pub(super) fn before(
        &self,
        svc: &ServiceContext,
        session: &Arc<Session>,
        id: Option<&str>,
    ) -> Result<HostTranscriptPage, String> {
        let _read = self.read.lock();
        super::engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
        let source = self
            .source
            .as_ref()
            .ok_or("Provider prefix has no older rows")?;
        let location = {
            let state = self.state.lock();
            if id.is_some_and(|id| state.removed.contains(id)) {
                return Err("Provider prefix target was removed".into());
            }
            id.and_then(|id| state.locations.get(id).copied())
        };
        let window = match location {
            Some(location) => source.range(self.provider.as_ref(), location.start, location.end)?,
            None if id.is_none() => {
                let (start, end) = self
                    .state
                    .lock()
                    .first_window
                    .ok_or("Provider prefix has no seeded page")?;
                source.range(self.provider.as_ref(), start, end)?
            }
            None => {
                return Err("Provider prefix target is outside its retained locator budget".into())
            }
        };
        let mut start = window.start;
        let mut rows = self.ingest(svc, session, window)?;
        if let Some(location) = location {
            rows.retain(|row| row.seq < location.seq);
        }
        if rows.is_empty() && start > source.start {
            let page = source.before(self.provider.as_ref(), start)?;
            start = page.start;
            rows = self.ingest(svc, session, page)?;
        }
        super::engine::validate_binding(svc, session).map_err(|error| error.to_string())?;
        let cache = session.cache.lock();
        if cache.counting_epoch() != self.epoch {
            return Err("Provider prefix epoch changed".into());
        }
        if id.is_some_and(|id| cache.prefix_target_removed(id)) {
            return Err("Provider prefix target was withdrawn".into());
        }
        let rows = cache.canonical_prefix_page(rows)?;
        if rows.is_empty() && start > source.start {
            return Err("Provider prefix page has no canonical progress".into());
        }
        let desired = rows.len().saturating_sub(200);
        let first =
            crate::service::tab_chat::host_page_edge::turn_start(&rows, desired).unwrap_or(desired);
        let rows = rows.into_iter().skip(first).collect::<Vec<_>>();
        Ok(HostTranscriptPage {
            epoch: self.epoch.clone(),
            revision: cache.revision(),
            start: rows
                .first()
                .map_or(0, |row| super::model::seq_to_offset(row.seq)),
            end: rows.last().map_or(0, |row| {
                super::model::seq_to_offset(row.seq.saturating_add(1))
            }),
            older: if start == source.start && first == 0 {
                HostTranscriptOlder::Complete
            } else {
                HostTranscriptOlder::Available
            },
            rows,
        })
    }
}

fn row_size(row: &ChatMsg) -> Result<usize, String> {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len());
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    serde_json::to_writer(&mut count, row).map_err(|error| error.to_string())?;
    Ok(count.0)
}

#[cfg(test)]
mod tests;

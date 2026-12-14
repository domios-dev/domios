//! A tab's chat, one page at a time: from memory, and above it from the agent or this host's log.

use super::super::{
    engine::{
        self,
        backfill::older::{self, LOADED_ROWS_START},
        Session,
    },
    model::{HistoryBackfill, RuntimeFailure},
    transcript,
};
use crate::agent::chat_types::ChatMsg;
use crate::service::{
    tab_chat::{chatbackend_history::retained::LoadedRows, runtime_stored::bootstrap_origin},
    ServiceContext,
};
use std::sync::Arc;

const PAGE_ROWS: usize = 200;

pub struct TranscriptPage {
    pub messages: Vec<ChatMsg>,
    /// Offset of the first row; zero when nothing older exists.
    pub start: u64,
    pub end: u64,
    /// The page ends at the oldest row still kept, which is not the first of the chat.
    pub older_lost: bool,
    pub thread_id: Option<String>,
    pub binding_nonce: Option<String>,
}

enum Rows {
    Live(Arc<Session>),
    Kept(Vec<ChatMsg>),
}

struct Attached {
    rows: Rows,
    thread_id: Option<String>,
    binding_nonce: Option<String>,
}

impl Attached {
    fn read<T>(&self, read: impl FnOnce(&mut dyn Iterator<Item = &ChatMsg>, usize) -> T) -> T {
        match &self.rows {
            Rows::Live(session) => {
                let cache = session.cache.lock();
                let mut rows = cache.rows();
                let total = rows.len();
                read(&mut rows, total)
            }
            Rows::Kept(rows) => read(&mut rows.iter(), rows.len()),
        }
    }

    fn page(self, messages: Vec<ChatMsg>, start: u64, end: u64) -> TranscriptPage {
        TranscriptPage {
            messages,
            start,
            end,
            older_lost: false,
            thread_id: self.thread_id,
            binding_nonce: self.binding_nonce,
        }
    }
}

/// The page of a tab's chat ending at item offset `before`, or its newest one. Only the rows of
/// the page are copied.
pub fn transcript_page(
    svc: &ServiceContext,
    tab: &str,
    before: Option<u64>,
) -> Result<TranscriptPage, String> {
    let attached = attach(svc, tab)?;
    let agent = match &attached.rows {
        Rows::Live(session) if session.older_history.available(session) => Some(session.clone()),
        _ => None,
    };
    // Rows are numbered from zero, so a higher first number means older ones existed.
    let logged = agent.is_none()
        && attached.read(|rows, _| rows.next().is_some_and(|row| row.seq > 0))
        && host_keeps_log(svc, tab);
    let first = if agent.is_some() || logged {
        LOADED_ROWS_START
    } else {
        0
    };
    if let Some(before) = before.filter(|before| logged && *before <= first) {
        return logged_page(svc, tab, attached, before);
    }
    if let Some((session, before)) = agent.zip(before.filter(|before| *before <= first)) {
        let page = crate::async_runtime::block_on(older::load(svc, tab, &session, before))
            .map_err(|reason| match reason {
                // The agent is there, so the place itself is gone: it was counted before a restart.
                RuntimeFailure::Superseded if session.older_history.available(&session) => {
                    "This chat was reopened. Go to the newest message and scroll up from there"
                        .to_string()
                }
                RuntimeFailure::Superseded => {
                    "Older messages can be loaded once the agent is running again".to_string()
                }
                reason => format!("Older messages could not be loaded: {reason}"),
            })?;
        return Ok(attached.page(page.messages, page.start, before));
    }
    let (messages, start, end, total) = attached.read(|rows, total| {
        let end = before.map_or(total, |before| {
            usize::try_from(before - first).map_or(total, |end| end.min(total))
        });
        let start = end.saturating_sub(PAGE_ROWS);
        let page = rows.skip(start).take(end - start).cloned().collect();
        (page, start, end, total)
    });
    // Such an offset was given out before a restart, and the new replay is still counting its rows.
    let counted_before = before.is_some_and(|before| before > first + total as u64);
    if counted_before
        && matches!(&attached.rows, Rows::Live(session)
            if session.cache.lock().backfill() == HistoryBackfill::Loading)
    {
        return Err("Older messages are still loading".into());
    }
    Ok(attached.page(messages, first + start as u64, first + end as u64))
}

fn host_keeps_log(svc: &ServiceContext, tab: &str) -> bool {
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|tab| tab.agent_type.clone());
    provider
        .and_then(|provider| {
            svc.agent_registry
                .with_provider(&provider, |adapter| adapter.agent_runtime())
                .flatten()
        })
        .is_some_and(|capability| transcript::enabled(&capability))
}

fn logged_page(
    svc: &ServiceContext,
    tab: &str,
    attached: Attached,
    before: u64,
) -> Result<TranscriptPage, String> {
    let target = || {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab)?;
        Some((
            target.agent_type.clone()?,
            target.agent_session_id.clone()?,
            target.session_binding_nonce.clone(),
            target.cwd.clone().unwrap_or_default(),
        ))
    };
    let bound = target().ok_or("Tab has no transcript")?;
    let (provider, thread, nonce, cwd) = &bound;
    if attached.thread_id.as_ref() != Some(thread) || &attached.binding_nonce != nonce {
        return Err("Transcript binding changed during history read".into());
    }
    let loaded = attached.read(|rows, _| LoadedRows::of(rows));
    let skip = usize::try_from(LOADED_ROWS_START - before).unwrap_or(usize::MAX);
    let mut older = transcript::older_thread_rows(provider, thread, &loaded, skip)
        .map_err(|error| format!("Session log unreadable: {error}"))?;
    bootstrap_origin::restore(tab, provider, thread, cwd, &mut older.messages);
    if target().as_ref() != Some(&bound) {
        return Err("Transcript binding changed during history read".into());
    }
    let start = match older.more {
        true => before.saturating_sub(older.messages.len() as u64),
        false => 0,
    };
    Ok(TranscriptPage {
        older_lost: older.lost,
        ..attached.page(older.messages, start, before)
    })
}

/// Reading history never needs a live runtime: when this tab's runtime cannot
/// load, the rows come from what this host kept for the tab's bound session.
fn attach(svc: &ServiceContext, tab: &str) -> Result<Attached, String> {
    match super::loaded_session(svc, tab) {
        Ok(session) => {
            let context = session.context.lock().clone();
            Ok(Attached {
                rows: Rows::Live(session),
                thread_id: context.thread_id,
                binding_nonce: Some(context.binding_nonce),
            })
        }
        Err(error) => kept(svc, tab).ok_or(error),
    }
}

fn kept(svc: &ServiceContext, tab: &str) -> Option<Attached> {
    let (provider, thread, nonce) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab)?;
        (
            target.agent_type.clone()?,
            target
                .agent_session_id
                .clone()
                .filter(|thread| !thread.is_empty())?,
            target.session_binding_nonce.clone(),
        )
    };
    let cached = engine::for_tab(tab).filter(|session| {
        session.provider == provider
            && session.context.lock().thread_id.as_deref() == Some(thread.as_str())
            && session.cache.lock().rows().len() > 0
    });
    let rows = match cached {
        Some(session) => Rows::Live(session),
        None => {
            let capability = svc
                .agent_registry
                .with_provider(&provider, |adapter| adapter.agent_runtime())
                .flatten()?;
            let rows = match transcript::kept_rows(&provider, &thread, &capability) {
                Ok(None) => transcript::fallback_rows(&provider, &thread),
                rows => rows,
            };
            match rows {
                Ok(rows) => Rows::Kept(rows?),
                Err(error) => {
                    log::warn!("[chat-attach] tab={tab} kept transcript unreadable: {error}");
                    return None;
                }
            }
        }
    };
    let current = svc.mux.read().get_tab(tab).is_some_and(|target| {
        target.agent_type.as_deref() == Some(provider.as_str())
            && target.agent_session_id.as_deref() == Some(thread.as_str())
            && target.session_binding_nonce == nonce
    });
    current.then_some(Attached {
        rows,
        thread_id: Some(thread),
        binding_nonce: nonce,
    })
}

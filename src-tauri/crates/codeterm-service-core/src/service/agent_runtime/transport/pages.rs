//! A tab's chat, one page at a time: from memory, and above it from the agent or this host's log.

use super::super::{
    engine::{self, backfill::older, Session},
    model::{
        encode_items_cursor, kept_counting_epoch, offset_to_seq, seq_to_offset, HistoryBackfill,
        RuntimeFailure, RuntimePhase, SOURCE_END,
    },
    transcript,
};
use crate::agent::chat_types::ChatMsg;
use crate::service::{
    tab_chat::{
        chatbackend_history::retained::LoadedRows,
        results::{ChatStartKind, KnownChatWindow},
        runtime_stored::{bootstrap_origin, INITIAL_MIN_ROWS},
        visible_rows::visible_row_count,
    },
    ServiceContext,
};
use codeterm_types::host_transcript::{
    HostTranscriptCut, HostTranscriptOlder, HostTranscriptPage, HostTranscriptPageResult,
    HostTranscriptRead, HostTranscriptSourceUnavailable, HostTranscriptTarget,
    HostTranscriptUnavailable,
};
use std::sync::Arc;

const PAGE_ROWS: usize = 200;
const INITIAL_PAGE_ROWS: usize = 80;

fn resident_history_state(
    session: &Session,
    cache: &super::super::model::ItemCache,
    skipped: usize,
    external: bool,
) -> HostTranscriptOlder {
    if skipped > 0 {
        HostTranscriptOlder::Available
    } else if cache.has_evicted() && transcript::history_lost_at(session, cache) {
        HostTranscriptOlder::Lost
    } else if cache.has_evicted() || external {
        HostTranscriptOlder::Available
    } else {
        HostTranscriptOlder::Complete
    }
}

pub(super) fn host_session(svc: &ServiceContext, tab: &str) -> Result<Arc<Session>, String> {
    svc.require_public_transcript_tab(tab)?;
    let session = engine::for_tab(tab).ok_or("Transcript has no retained runtime owner")?;
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    Ok(session)
}

pub fn host_read(
    svc: &ServiceContext,
    tab: &str,
    known: Option<&HostTranscriptCut>,
) -> Result<HostTranscriptRead, String> {
    host_read_with_pending(svc, tab, known).map(|(read, _)| read)
}

pub fn host_read_with_pending(
    svc: &ServiceContext,
    tab: &str,
    known: Option<&HostTranscriptCut>,
) -> Result<(HostTranscriptRead, bool), String> {
    let session = host_session(svc, tab)?;
    let unloaded = !session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire);
    let failed_history = super::super::host_prefix::history_failure(&session);
    let retry_empty = failed_history.is_some() && session.cache.lock().rows().next().is_none();
    let preparation_error = if unloaded || retry_empty {
        // chat_start runs on a blocking worker, as does engine prefix preparation.
        // Both callers join the same operation without retaining source/state guards.
        super::super::host_prefix::prepare_for_read(svc, &session).err()
    } else {
        None
    }
    .or_else(|| super::super::host_prefix::history_failure(&session));
    if !engine::for_tab(tab).is_some_and(|owner| Arc::ptr_eq(&owner, &session)) {
        return Err("Runtime transcript owner changed during attachment".into());
    }
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    super::super::host_transcript::bind(svc, &session);
    let prefix_older =
        super::super::host_prefix::current(&session).is_some_and(|prefix| prefix.has_older());
    let unprepared = preparation_error.is_some();
    let visit_older = svc.mux.read().get_tab(tab).is_some_and(|tab| {
        !tab.context_epoch_archives.is_empty() || tab.fork_source_session_id.is_some()
    });
    let state = session.state.lock();
    let cache = session.cache.lock();
    let loading = !session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire)
        && matches!(state.phase, RuntimePhase::Loading);
    drop(state);
    if cache.rows().next().is_none() && loading && preparation_error.is_some() {
        return Ok(attachment_page(
            HostTranscriptPage {
                epoch: cache.counting_epoch().into(),
                revision: cache.revision(),
                rows: Vec::new(),
                start: 0,
                end: 0,
                older: HostTranscriptOlder::Complete,
            },
            true,
        ));
    }
    if cache.rows().next().is_none() && !loading {
        if let Some(reason) = preparation_error.as_ref() {
            return Ok((
                HostTranscriptRead::Unavailable {
                    reason: HostTranscriptSourceUnavailable::Unreadable,
                    detail: Some(reason.clone()),
                },
                false,
            ));
        }
    }
    if let Some(changes) = known.and_then(|cut| cache.transcript_changes(&cut.epoch, cut.revision))
    {
        if cache.rows().next().is_some() {
            return Ok((
                HostTranscriptRead::Changes {
                    epoch: cache.counting_epoch().to_owned(),
                    revision: cache.revision(),
                    changes: changes
                        .into_iter()
                        .map(|change| (*change).clone())
                        .collect(),
                },
                false,
            ));
        }
    }
    let skipped = cache.rows().len().saturating_sub(INITIAL_PAGE_ROWS);
    let rows: Vec<_> = cache.rows().skip(skipped).cloned().collect();
    let resident_unprepared = unprepared && !rows.is_empty();
    if rows.is_empty() && visit_older && !unprepared {
        let cut = HostTranscriptCut {
            epoch: cache.counting_epoch().into(),
            revision: cache.revision(),
        };
        drop(cache);
        return match super::visits::host_visit_tail(svc, tab, &cut)? {
            HostTranscriptPageResult::Page { page } => Ok(attachment_page(page, loading)),
            HostTranscriptPageResult::Unavailable { .. } => {
                Err("Archived transcript is unavailable at the current cut".into())
            }
            HostTranscriptPageResult::SourceUnavailable { reason, detail } => {
                Ok((HostTranscriptRead::Unavailable { reason, detail }, false))
            }
        };
    }
    Ok(attachment_page(
        HostTranscriptPage {
            epoch: cache.counting_epoch().into(),
            revision: cache.revision(),
            start: rows.first().map_or(0, |row| seq_to_offset(row.seq)),
            end: rows
                .last()
                .map_or(0, |row| seq_to_offset(row.seq.saturating_add(1))),
            rows,
            older: resident_history_state(
                &session,
                &cache,
                skipped,
                prefix_older || visit_older || resident_unprepared,
            ),
        },
        loading,
    ))
}

fn attachment_page(mut page: HostTranscriptPage, loading: bool) -> (HostTranscriptRead, bool) {
    // Physical windows containing only filtered records can still have real older history.
    let pending = loading && page.rows.is_empty() && page.older == HostTranscriptOlder::Complete;
    if pending {
        page.start = 0;
        page.end = 0;
    }
    (HostTranscriptRead::Page { page }, pending)
}

pub fn host_page_at(
    svc: &ServiceContext,
    tab: &str,
    epoch: &str,
    target: &HostTranscriptTarget,
) -> Result<HostTranscriptPageResult, String> {
    let result = host_page_at_current(svc, tab, epoch, target, false)?;
    if matches!(
        result,
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ) {
        return Ok(crate::service::tab_chat::host_visits::changed_scope(
            epoch,
            super::visits::host_current_cut(svc, tab).as_ref(),
        ));
    }
    Ok(result)
}

fn host_page_at_current(
    svc: &ServiceContext,
    tab: &str,
    epoch: &str,
    target: &HostTranscriptTarget,
    prepared: bool,
) -> Result<HostTranscriptPageResult, String> {
    let unavailable = |reason| Ok(HostTranscriptPageResult::Unavailable { reason });
    let session = host_session(svc, tab)?;
    if session.cache.lock().counting_epoch() != epoch {
        return unavailable(HostTranscriptUnavailable::EpochChanged);
    }
    super::super::host_transcript::bind(svc, &session);
    let prefix = super::super::host_prefix::current(&session);
    let prefix_older = prefix.as_ref().is_some_and(|prefix| prefix.has_older());
    let unprepared = super::super::host_prefix::history_failure(&session).is_some()
        || (prefix.is_none()
            && !session
                .thread_loaded
                .load(std::sync::atomic::Ordering::Acquire)
            && session
                .adapter
                .lock()
                .as_ref()
                .and_then(|provider| provider.agent_runtime())
                .is_some_and(|capability| capability.stored_history));
    let visit_older = svc.mux.read().get_tab(tab).is_some_and(|tab| {
        !tab.context_epoch_archives.is_empty() || tab.fork_source_session_id.is_some()
    });
    let id = match target {
        HostTranscriptTarget::Before { id }
        | HostTranscriptTarget::After { id }
        | HostTranscriptTarget::Around { id } => id,
    };
    {
        let cache = session.cache.lock();
        if cache.counting_epoch() != epoch {
            return unavailable(HostTranscriptUnavailable::EpochChanged);
        }
        let rows: Vec<_> = cache.rows().collect();
        if let Some(anchor) = rows.iter().position(|row| row.id == *id) {
            let (start, end) = match target {
                HostTranscriptTarget::Before { .. } => (anchor.saturating_sub(PAGE_ROWS), anchor),
                HostTranscriptTarget::After { .. } => {
                    (anchor + 1, (anchor + 1 + PAGE_ROWS).min(rows.len()))
                }
                HostTranscriptTarget::Around { .. } => {
                    let start = anchor.saturating_sub(PAGE_ROWS / 2);
                    (start, (start + PAGE_ROWS).min(rows.len()))
                }
            };
            if start < end
                || (!cache.has_evicted() && !prefix_older && !unprepared)
                || !matches!(target, HostTranscriptTarget::Before { .. })
            {
                if start == end && matches!(target, HostTranscriptTarget::Before { .. }) {
                    let cut = HostTranscriptCut {
                        epoch: epoch.into(),
                        revision: cache.revision(),
                    };
                    drop(cache);
                    return super::visits::host_visit_tail(svc, tab, &cut);
                }
                let resident_older = resident_history_state(
                    &session,
                    &cache,
                    start,
                    prefix_older || visit_older || unprepared,
                );
                let page = HostTranscriptPage {
                    epoch: epoch.into(),
                    revision: cache.revision(),
                    rows: rows[start..end].iter().map(|row| (*row).clone()).collect(),
                    start: rows.get(start).map_or(0, |row| seq_to_offset(row.seq)),
                    end: rows
                        .get(end.saturating_sub(1))
                        .map_or(0, |row| seq_to_offset(row.seq.saturating_add(1))),
                    older: resident_older,
                };
                return Ok(HostTranscriptPageResult::Page { page });
            }
        }
    }
    if let Some(prefix) = prefix.as_ref() {
        if matches!(target, HostTranscriptTarget::Before { .. }) {
            if let Ok(mut page) = prefix.before(svc, &session, Some(id)) {
                if page.rows.is_empty() && page.older == HostTranscriptOlder::Complete {
                    return super::visits::host_visit_tail(
                        svc,
                        tab,
                        &HostTranscriptCut {
                            epoch: page.epoch,
                            revision: page.revision,
                        },
                    );
                }
                if page.older == HostTranscriptOlder::Complete && visit_older {
                    page.older = HostTranscriptOlder::Available;
                }
                return Ok(HostTranscriptPageResult::Page { page });
            }
        }
        if prefix.owns(id) {
            return unavailable(HostTranscriptUnavailable::HistoryUnavailable);
        }
    }
    if unprepared && matches!(target, HostTranscriptTarget::Before { .. }) {
        if prepared {
            return Err(super::super::host_prefix::history_failure(&session)
                .unwrap_or_else(|| "Provider prefix is unavailable after preparation".into()));
        }
        super::super::host_prefix::prepare_for_read(svc, &session)?;
        return host_page_at_current(svc, tab, epoch, target, true);
    }
    let visit_cut = HostTranscriptCut {
        epoch: epoch.into(),
        revision: session.cache.lock().revision(),
    };
    match super::visits::host_visit_page(svc, tab, &visit_cut, target)? {
        page @ HostTranscriptPageResult::Page { .. } => return Ok(page),
        result @ HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged,
        } => return Ok(result),
        _ => (),
    }
    for _ in 0..3 {
        match transcript::session_page_at_id(&session, target) {
            Ok(Some((retained, cut))) if cut.epoch == epoch => {
                if retained.messages.is_empty()
                    && matches!(target, HostTranscriptTarget::Before { .. })
                {
                    if let Some(prefix) = super::super::host_prefix::current(&session) {
                        if let Ok(mut page) = prefix.before(svc, &session, None) {
                            if page.rows.is_empty() && page.older == HostTranscriptOlder::Complete {
                                return super::visits::host_visit_tail(svc, tab, &cut);
                            }
                            if page.older == HostTranscriptOlder::Complete && visit_older {
                                page.older = HostTranscriptOlder::Available;
                            }
                            return Ok(HostTranscriptPageResult::Page { page });
                        }
                    }
                    if !retained.lost {
                        return super::visits::host_visit_tail(svc, tab, &cut);
                    }
                }
                let page = HostTranscriptPage {
                    epoch: cut.epoch,
                    revision: cut.revision,
                    start: retained
                        .messages
                        .first()
                        .map_or(0, |row| seq_to_offset(row.seq)),
                    end: retained
                        .messages
                        .last()
                        .map_or(0, |row| seq_to_offset(row.seq.saturating_add(1))),
                    rows: retained.messages,
                    older: if retained.more {
                        HostTranscriptOlder::Available
                    } else if retained.lost {
                        HostTranscriptOlder::Lost
                    } else if visit_older
                        || super::super::host_prefix::current(&session)
                            .is_some_and(|prefix| prefix.has_rows())
                    {
                        HostTranscriptOlder::Available
                    } else {
                        HostTranscriptOlder::Complete
                    },
                };
                return Ok(HostTranscriptPageResult::Page { page });
            }
            Ok(Some(_)) => return unavailable(HostTranscriptUnavailable::EpochChanged),
            Ok(None) => {
                let cut = HostTranscriptCut {
                    epoch: epoch.into(),
                    revision: session.cache.lock().revision(),
                };
                return super::visits::host_visit_page(svc, tab, &cut, target);
            }
            Err(_) => {
                if session.cache.lock().counting_epoch() != epoch {
                    return unavailable(HostTranscriptUnavailable::EpochChanged);
                }
            }
        }
    }
    unavailable(HostTranscriptUnavailable::HistoryUnavailable)
}

mod read_cut;
use read_cut::ReadCut;

pub struct TranscriptPage {
    pub epoch: String,
    pub revision: u64,
    pub messages: Vec<ChatMsg>,
    /// Offset of the first row; zero when nothing older exists.
    pub start: u64,
    pub end: u64,
    /// The page ends at the oldest row still kept, which is not the first of the chat.
    pub older_lost: bool,
    pub cursor: Option<String>,
    pub thread_id: Option<String>,
    pub binding_nonce: Option<String>,
}

pub struct TranscriptStartPage {
    pub kind: ChatStartKind,
    pub file_length: Option<u64>,
    pub page: TranscriptPage,
}

impl TranscriptPage {
    pub fn into_host_page(self) -> HostTranscriptPage {
        HostTranscriptPage {
            epoch: self.epoch,
            revision: self.revision,
            rows: self.messages,
            start: self.start,
            end: self.end,
            older: if self.older_lost {
                HostTranscriptOlder::Lost
            } else if self.start > 0 {
                HostTranscriptOlder::Available
            } else {
                HostTranscriptOlder::Complete
            },
        }
    }
}

pub fn host_transcript_read(
    svc: &ServiceContext,
    tab: &str,
    known: Option<&KnownChatWindow>,
    before: Option<u64>,
) -> Result<HostTranscriptRead, String> {
    if let Some(session) = engine::for_tab(tab) {
        super::super::host_transcript::bind(svc, &session);
    }
    if before.is_none() {
        if let Some(known) = known {
            let attached = attach(svc, tab)?;
            if attached.thread_id.as_deref() == Some(known.source_session_id.as_str())
                && attached.binding_nonce == known.session_binding_nonce
            {
                if let Rows::Live(session) = &attached.rows {
                    let cache = session.cache.lock();
                    let epoch = serde_json::from_str::<serde_json::Value>(&known.cursor)
                        .ok()
                        .and_then(|cursor| {
                            cursor
                                .get("epoch")
                                .and_then(|epoch| epoch.as_str())
                                .map(str::to_owned)
                        });
                    if let Some(changes) = epoch
                        .as_deref()
                        .and_then(|epoch| cache.transcript_changes(epoch, known.file_length))
                    {
                        let epoch = cache.counting_epoch().to_owned();
                        let revision = cache.revision();
                        drop(cache);
                        return Ok(HostTranscriptRead::Changes {
                            epoch,
                            revision,
                            changes: changes
                                .into_iter()
                                .map(|change| (*change).clone())
                                .collect(),
                        });
                    }
                }
            }
        }
    }
    let page = match before {
        Some(before) => transcript_page(svc, tab, Some(before))?,
        None => transcript_start_page(svc, tab, None)?.page,
    };
    Ok(HostTranscriptRead::Page {
        page: page.into_host_page(),
    })
}

enum Rows {
    Live(Arc<Session>),
    Kept(Vec<ChatMsg>, String),
}

struct Attached {
    rows: Rows,
    thread_id: Option<String>,
    binding_nonce: Option<String>,
}

enum PagePlan {
    Ready {
        messages: Vec<ChatMsg>,
        start: u64,
        end: u64,
        older_lost: bool,
        cursor: Option<String>,
    },
    Logged {
        before: u64,
        cursor: Option<String>,
    },
    Older {
        session: Arc<Session>,
        before: u64,
        cursor: Option<String>,
    },
    Err(String),
}

impl Attached {
    fn read_loaded_and_first(&self) -> (LoadedRows, u64) {
        match &self.rows {
            Rows::Live(session) => {
                let cache = session.cache.lock();
                let first = cache.rows().next().map_or(0, |row| seq_to_offset(row.seq));
                (LoadedRows::of(cache.rows()), first)
            }
            Rows::Kept(rows, _) => {
                let first = rows.first().map_or(0, |row| seq_to_offset(row.seq));
                (LoadedRows::of(rows.iter()), first)
            }
        }
    }

    fn page(
        self,
        messages: Vec<ChatMsg>,
        start: u64,
        end: u64,
        cursor: Option<String>,
        older_lost: bool,
        cut: ReadCut,
    ) -> TranscriptPage {
        TranscriptPage {
            epoch: cut.epoch,
            revision: cut.revision,
            messages,
            start,
            end,
            older_lost,
            cursor,
            thread_id: self.thread_id,
            binding_nonce: self.binding_nonce,
        }
    }
}

fn plan_from_rows<'a, I>(
    rows: I,
    counting_epoch: String,
    evicted: bool,
    loading: bool,
    older_anchor: Option<(Arc<Session>, u64)>,
    keeps_log: bool,
    before: Option<u64>,
) -> PagePlan
where
    I: DoubleEndedIterator<Item = &'a ChatMsg> + ExactSizeIterator + Clone,
{
    plan_from_rows_with_limit(
        rows,
        counting_epoch,
        evicted,
        loading,
        older_anchor,
        keeps_log,
        before,
        PAGE_ROWS,
    )
}

#[allow(clippy::too_many_arguments)]
fn plan_from_rows_with_limit<'a, I>(
    rows: I,
    counting_epoch: String,
    evicted: bool,
    loading: bool,
    older_anchor: Option<(Arc<Session>, u64)>,
    keeps_log: bool,
    before: Option<u64>,
    page_rows: usize,
) -> PagePlan
where
    I: DoubleEndedIterator<Item = &'a ChatMsg> + ExactSizeIterator + Clone,
{
    let cursor = Some(encode_items_cursor(&counting_epoch, None));
    let total = rows.len();
    let (Some(first_row), Some(last_row)) = (rows.clone().next(), rows.clone().next_back()) else {
        if before.is_some_and(|before| before != SOURCE_END && before > 0) && loading {
            return PagePlan::Err("Older messages are still loading".into());
        }
        return PagePlan::Ready {
            messages: Vec::new(),
            start: 0,
            end: 0,
            older_lost: false,
            cursor,
        };
    };
    let first_seq = first_row.seq;
    let last_seq = last_row.seq;
    let cache_first = seq_to_offset(first_seq);
    let cache_end = seq_to_offset(last_seq.saturating_add(1));
    let logged = older_anchor.is_none() && first_seq > 0 && keeps_log;
    let has_older = older_anchor.is_some() || logged || evicted;

    if let Some(before) = before.filter(|&before| before != SOURCE_END) {
        if before == 0 {
            return PagePlan::Ready {
                messages: Vec::new(),
                start: 0,
                end: 0,
                older_lost: false,
                cursor,
            };
        }
        // An offset past the cache tail was counted before a restart or reset.
        if before > cache_end {
            return PagePlan::Err(if loading {
                "Older messages are still loading".into()
            } else {
                "This chat was reopened. Go to the newest message and scroll up from there".into()
            });
        }
        if before <= cache_first {
            if logged {
                return PagePlan::Logged { before, cursor };
            }
            if let Some((session, anchor)) = older_anchor {
                if before <= anchor {
                    return PagePlan::Older {
                        session,
                        before,
                        cursor,
                    };
                }
                return PagePlan::Ready {
                    messages: Vec::new(),
                    start: anchor,
                    end: before,
                    older_lost: true,
                    cursor,
                };
            }
            return PagePlan::Ready {
                messages: Vec::new(),
                start: 0,
                end: before,
                older_lost: evicted,
                cursor,
            };
        }
        let Some(before_seq) = offset_to_seq(before) else {
            return PagePlan::Ready {
                messages: Vec::new(),
                start: 0,
                end: before,
                older_lost: evicted,
                cursor,
            };
        };
        let end_idx = rows.clone().take_while(|row| row.seq < before_seq).count();
        let start_idx = end_idx.saturating_sub(page_rows);
        let messages: Vec<ChatMsg> = rows
            .skip(start_idx)
            .take(end_idx - start_idx)
            .cloned()
            .collect();
        let start = match messages.first() {
            Some(_) if start_idx == 0 && !has_older => 0,
            Some(first) => seq_to_offset(first.seq),
            None => 0,
        };
        return PagePlan::Ready {
            messages,
            start,
            end: before,
            older_lost: false,
            cursor,
        };
    }

    let (start_idx, messages) = if page_rows < PAGE_ROWS && total > page_rows {
        let initial_start = total.saturating_sub(page_rows);
        let initial: Vec<ChatMsg> = rows.clone().skip(initial_start).cloned().collect();
        if visible_row_count(&initial) >= INITIAL_MIN_ROWS {
            (initial_start, initial)
        } else {
            let min_start = total.saturating_sub(PAGE_ROWS);
            let expanded: Vec<ChatMsg> = rows.skip(min_start).cloned().collect();
            let mut cursor = initial_start - min_start;
            while cursor > 0 && visible_row_count(&expanded[cursor..]) < INITIAL_MIN_ROWS {
                cursor -= 1;
            }
            (
                min_start + cursor,
                expanded.into_iter().skip(cursor).collect(),
            )
        }
    } else {
        let start_idx = total.saturating_sub(page_rows);
        let messages: Vec<ChatMsg> = rows
            .skip(start_idx)
            .take(total - start_idx)
            .cloned()
            .collect();
        (start_idx, messages)
    };
    let start = match messages.first() {
        Some(_) if start_idx == 0 && !has_older => 0,
        Some(first) => seq_to_offset(first.seq),
        None => 0,
    };
    PagePlan::Ready {
        messages,
        start,
        end: cache_end,
        older_lost: false,
        cursor,
    }
}

fn items_known_unchanged(
    known: &KnownChatWindow,
    thread_id: Option<&str>,
    binding_nonce: Option<&str>,
    counting_epoch: &str,
    cache_end: u64,
    revision: u64,
) -> bool {
    if thread_id != Some(known.source_session_id.as_str())
        || binding_nonce != known.session_binding_nonce.as_deref()
        || known.end_offset != cache_end
        || known.file_length != revision
    {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&known.cursor) else {
        return false;
    };
    parsed.get("kind").and_then(serde_json::Value::as_str) == Some("items")
        && parsed.get("epoch").and_then(serde_json::Value::as_str) == Some(counting_epoch)
}

fn finish_plan(
    svc: &ServiceContext,
    tab: &str,
    attached: Attached,
    plan: PagePlan,
    cut: ReadCut,
) -> Result<TranscriptPage, String> {
    match plan {
        PagePlan::Ready {
            messages,
            start,
            end,
            older_lost,
            cursor,
        } => Ok(attached.page(messages, start, end, cursor, older_lost, cut)),
        PagePlan::Err(error) => Err(error),
        PagePlan::Logged { before, cursor } => logged_page(svc, tab, attached, before, cursor, cut),
        PagePlan::Older {
            session,
            before,
            cursor,
        } => {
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
            let cut = finish_external_cut(svc, tab, &attached, cut, &page.messages)?;
            Ok(attached.page(page.messages, page.start, before, cursor, false, cut))
        }
    }
}

/// Tail-first initial attach page for a runtime chat. Returns `Unchanged` with zero rows when
/// the client already holds the exact live cache epoch, tail offset, and mutation revision.
pub fn transcript_start_page(
    svc: &ServiceContext,
    tab: &str,
    known: Option<&KnownChatWindow>,
) -> Result<TranscriptStartPage, String> {
    let attached = attach(svc, tab)?;
    let older_anchor = match &attached.rows {
        Rows::Live(session) => session
            .older_history
            .first_offset(session)
            .map(|anchor| (session.clone(), anchor)),
        Rows::Kept(_, _) => None,
    };
    let keeps_log = older_anchor.is_none()
        && (matches!(&attached.rows,
        Rows::Live(session) if transcript::has_epoch_log(session))
            || host_keeps_log(svc, tab));
    let (file_length, plan, cut) = match &attached.rows {
        Rows::Live(session) => {
            let cache = session.cache.lock();
            let revision = cache.revision();
            let cache_end = cache
                .rows()
                .next_back()
                .map_or(0, |row| seq_to_offset(row.seq.saturating_add(1)));
            if let Some(known) = known {
                if items_known_unchanged(
                    known,
                    attached.thread_id.as_deref(),
                    attached.binding_nonce.as_deref(),
                    cache.counting_epoch(),
                    cache_end,
                    revision,
                ) {
                    let cursor = Some(encode_items_cursor(cache.counting_epoch(), None));
                    let cut = ReadCut::capture(&cache);
                    drop(cache);
                    return Ok(TranscriptStartPage {
                        kind: ChatStartKind::Unchanged,
                        file_length: Some(revision),
                        page: attached.page(Vec::new(), cache_end, cache_end, cursor, false, cut),
                    });
                }
            }
            let plan = plan_from_rows_with_limit(
                cache.rows(),
                cache.counting_epoch().to_owned(),
                cache.has_evicted(),
                cache.backfill() == HistoryBackfill::Loading,
                older_anchor,
                keeps_log,
                None,
                INITIAL_PAGE_ROWS,
            );
            (Some(revision), plan, ReadCut::capture(&cache))
        }
        Rows::Kept(rows, epoch) => {
            let evicted = rows.first().is_some_and(|row| row.seq > 0);
            let plan = plan_from_rows_with_limit(
                rows.iter(),
                epoch.clone(),
                evicted,
                false,
                older_anchor,
                keeps_log,
                None,
                INITIAL_PAGE_ROWS,
            );
            (None, plan, ReadCut::kept(epoch, rows))
        }
    };
    let page = finish_plan(svc, tab, attached, plan, cut)?;
    Ok(TranscriptStartPage {
        kind: ChatStartKind::Snapshot,
        file_length,
        page,
    })
}

/// The page of a tab's chat ending at item offset `before`, or its newest one. Only the rows of
/// the page are copied.
pub fn transcript_page(
    svc: &ServiceContext,
    tab: &str,
    before: Option<u64>,
) -> Result<TranscriptPage, String> {
    for _ in 0..3 {
        match transcript_page_once(svc, tab, before) {
            Err(error) if error == read_cut::CHANGED => continue,
            result => return result,
        }
    }
    Err("Transcript changed while reading older messages; try loading this page again".into())
}

fn transcript_page_once(
    svc: &ServiceContext,
    tab: &str,
    before: Option<u64>,
) -> Result<TranscriptPage, String> {
    let attached = attach(svc, tab)?;
    let older_anchor = match &attached.rows {
        Rows::Live(session) => session
            .older_history
            .first_offset(session)
            .map(|anchor| (session.clone(), anchor)),
        Rows::Kept(_, _) => None,
    };
    let keeps_log = older_anchor.is_none()
        && (matches!(&attached.rows,
        Rows::Live(session) if transcript::has_epoch_log(session))
            || host_keeps_log(svc, tab));
    let (plan, cut) = match &attached.rows {
        Rows::Live(session) => {
            let cache = session.cache.lock();
            let plan = plan_from_rows(
                cache.rows(),
                cache.counting_epoch().to_owned(),
                cache.has_evicted(),
                cache.backfill() == HistoryBackfill::Loading,
                older_anchor,
                keeps_log,
                before,
            );
            (plan, ReadCut::capture(&cache))
        }
        Rows::Kept(rows, epoch) => {
            let evicted = rows.first().is_some_and(|row| row.seq > 0);
            let plan = plan_from_rows(
                rows.iter(),
                epoch.clone(),
                evicted,
                false,
                older_anchor,
                keeps_log,
                before,
            );
            (plan, ReadCut::kept(epoch, rows))
        }
    };
    finish_plan(svc, tab, attached, plan, cut)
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
    cursor: Option<String>,
    cut: ReadCut,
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
    let (loaded, cache_first) = attached.read_loaded_and_first();
    let skip = usize::try_from(cache_first.saturating_sub(before)).unwrap_or(usize::MAX);
    let older = match &attached.rows {
        Rows::Live(session) => transcript::older_session_rows(session, &loaded, skip),
        Rows::Kept(_, _) => transcript::older_thread_rows(provider, thread, &loaded, skip),
    };
    let mut older = older.map_err(|error| format!("Session log unreadable: {error}"))?;
    bootstrap_origin::restore(tab, provider, thread, cwd, &mut older.messages);
    if target().as_ref() != Some(&bound) {
        return Err("Transcript binding changed during history read".into());
    }
    let start = match older.more {
        true => before.saturating_sub(older.messages.len().max(1) as u64),
        false => 0,
    };
    let cut = finish_external_cut(svc, tab, &attached, cut, &older.messages)?;
    Ok(attached.page(older.messages, start, before, cursor, older.lost, cut))
}

fn finish_external_cut(
    svc: &ServiceContext,
    tab: &str,
    attached: &Attached,
    cut: ReadCut,
    rows: &[ChatMsg],
) -> Result<ReadCut, String> {
    match &attached.rows {
        Rows::Live(session) => {
            if !engine::for_tab(tab).is_some_and(|current| Arc::ptr_eq(&current, session))
                || engine::validate_binding(svc, session).is_err()
            {
                return Err(read_cut::CHANGED.into());
            }
            cut.finish(&session.cache.lock(), rows)
        }
        Rows::Kept(_, epoch) => {
            let current = svc
                .mux
                .read()
                .get_tab(tab)
                .is_some_and(|target| kept_counting_epoch(target) == *epoch);
            if !current
                || engine::for_tab(tab).is_some_and(|session| {
                    session.process.lock().as_ref().is_some_and(|process| {
                        process.ended.borrow().is_none()
                            && process.client.ended().borrow().is_none()
                    })
                })
            {
                return Err(read_cut::CHANGED.into());
            }
            Ok(cut)
        }
    }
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
    let (provider, thread, nonce, epoch) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab)?;
        (
            target.agent_type.clone()?,
            target
                .agent_session_id
                .clone()
                .filter(|thread| !thread.is_empty())?,
            target.session_binding_nonce.clone(),
            kept_counting_epoch(target),
        )
    };
    let cached = engine::for_tab(tab).filter(|session| {
        session.provider == provider
            && session.context.lock().thread_id.as_deref() == Some(thread.as_str())
            && nonce.as_deref() == Some(session.context.lock().binding_nonce.as_str())
            && session.cache.lock().rows().len() > 0
    });
    let rows = match cached {
        Some(session) => Rows::Kept(session.cache.lock().snapshot(), epoch.clone()),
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
                Ok(rows) => Rows::Kept(rows?, epoch.clone()),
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
            && kept_counting_epoch(target) == epoch
    });
    current.then_some(Attached {
        rows,
        thread_id: Some(thread),
        binding_nonce: nonce,
    })
}

#[cfg(test)]
mod tests;

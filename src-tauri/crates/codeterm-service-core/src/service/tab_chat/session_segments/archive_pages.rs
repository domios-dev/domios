use crate::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use crate::multiplexer::types::{ContextEpochArchive, ContextEpochTransport};
use crate::service::ServiceContext;
use std::hash::{DefaultHasher, Hash, Hasher};

use super::super::{chatbackend_history, history_gap, runtime_stored, snapshot_rows};
use super::{
    archived_session_messages, boundary_message, scope_archived, unavailable_archive_message,
};
use chatbackend_history::retained::{self, LoadedRows, RetainedPage};

pub const ARCHIVED_VISIT_CURSOR: &str = "archived_visit";
const RETAINED_END: u64 = (1 << 53) - 1;

fn archive_source(archive: &ContextEpochArchive) -> ChatHistorySource {
    match archive.transport {
        ContextEpochTransport::AgentProvider => ChatHistorySource::ProviderSession,
        ContextEpochTransport::ChatBackend => ChatHistorySource::ChatBackend,
    }
}

fn archive_key(index: usize, archive: &ContextEpochArchive) -> String {
    let mut hash = DefaultHasher::new();
    archive.provider.hash(&mut hash);
    archive.cwd.hash(&mut hash);
    archive.session_id.hash(&mut hash);
    archive
        .visit
        .as_ref()
        .map(|visit| &visit.id)
        .hash(&mut hash);
    format!("{index}:{:016x}", hash.finish())
}

fn resolve_archive<'a>(
    archives: &'a [ContextEpochArchive],
    tab_id: &str,
    source: ChatHistorySource,
    key: &str,
) -> Option<(usize, &'a ContextEpochArchive)> {
    let (index, _) = key.split_once(':')?;
    let index = index.parse().ok()?;
    let archive = archives.get(index)?;
    (readable_archive(archive, tab_id)
        && archive_source(archive) == source
        && archive_key(index, archive) == key)
        .then_some((index, archive))
}

fn readable_archive(archive: &ContextEpochArchive, tab_id: &str) -> bool {
    match &archive.visit {
        Some(visit) => visit.tab_id == tab_id,
        None => !archive.empty,
    }
}

pub fn archived_history_gap(tab_id: &str, archives: &[ContextEpochArchive]) -> Option<ChatMsg> {
    let (index, archive) = archives
        .iter()
        .enumerate()
        .rev()
        .find(|(_, archive)| readable_archive(archive, tab_id))?;
    let mut row = history_gap::marker(archive_source(archive), &archive_key(index, archive), 0);
    if let Some(ChatTimelineMarker::HistoryGap { cursor, .. }) = &mut row.timeline_marker {
        *cursor = Some(ARCHIVED_VISIT_CURSOR.into());
    }
    Some(row)
}

pub fn initial_archived_page(
    svc: &ServiceContext,
    tab_id: &str,
    archives: &[ContextEpochArchive],
) -> Vec<ChatMsg> {
    let Some(gap) = archived_history_gap(tab_id, archives) else {
        return Vec::new();
    };
    let page = {
        let Some(ChatTimelineMarker::HistoryGap {
            source,
            session_id,
            before_offset,
            ..
        }) = gap.timeline_marker.as_ref()
        else {
            return vec![gap];
        };
        archived_history_page(svc, tab_id, *source, session_id, *before_offset)
    };
    page.unwrap_or_else(|_| vec![gap])
}

fn is_cursor_error(error: &str) -> bool {
    matches!(
        error,
        "History cursor exceeds this visit"
            | "No older history before this offset"
            | "Backend log history pages by cursor"
            | "Provider sessions page through chat backfill"
    )
}

pub fn archived_history_page(
    svc: &ServiceContext,
    tab_id: &str,
    source: ChatHistorySource,
    session_key: &str,
    before: u64,
) -> Result<Vec<ChatMsg>, String> {
    let (archives, binding, current_session) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        (
            tab.context_epoch_archives.clone(),
            tab.session_binding_nonce.clone(),
            tab.agent_session_id.clone(),
        )
    };
    let (index, archive) = resolve_archive(&archives, tab_id, source, session_key)
        .ok_or("History archive is not part of this tab")?;
    let legacy_backend = source == ChatHistorySource::ChatBackend && archive.visit.is_none();
    let mut rows = if legacy_backend {
        let mut rows =
            read_legacy_backend_page(svc, archive, session_key, before).or_else(|error| {
                if before == 0 {
                    Ok(unavailable_archive_message(&archive.session_id, &error))
                } else {
                    Err(error)
                }
            })?;
        if before == 0 {
            super::append_cut_off_rows(&mut rows, archive);
        }
        for row in &mut rows {
            scope_archived(row, session_key, &archive.session_id);
        }
        rows
    } else if before == 0 {
        let mut rows = archived_session_messages(svc, archive);
        for row in &mut rows {
            scope_archived(row, session_key, &archive.session_id);
        }
        rows
    } else {
        match history_gap::page_archive_entry(svc, archive, source, session_key, before) {
            Ok(rows) => rows,
            Err(error) if !is_cursor_error(&error) => {
                let mut rows = unavailable_archive_message(&archive.session_id, &error);
                for row in &mut rows {
                    scope_archived(row, session_key, &archive.session_id);
                }
                rows
            }
            Err(error) => return Err(error),
        }
    };
    if before == 0 {
        let next = archives
            .get(index + 1)
            .map(|archive| archive_key(index + 1, archive))
            .or_else(|| current_session.clone())
            .unwrap_or_default();
        rows.push(boundary_message(session_key, &next, archive.boundary));
    }
    if !svc.mux.read().get_tab(tab_id).is_some_and(|tab| {
        tab.session_binding_nonce == binding
            && tab.agent_session_id == current_session
            && tab.context_epoch_archives == archives
    }) {
        return Err("History archive changed while reading".into());
    }
    continue_archive_page(&mut rows, session_key, tab_id, &archives[..index]);
    for (index, row) in rows.iter_mut().enumerate() {
        row.seq = super::sequence(index);
    }
    Ok(rows)
}

fn read_legacy_backend_page(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
    session_key: &str,
    before: u64,
) -> Result<Vec<ChatMsg>, String> {
    let provider = &archive.provider;
    let session = &archive.session_id;
    let end = if before == 0 { None } else { Some(before) };
    let source = ChatHistorySource::ChatBackend;
    let position = end.unwrap_or(RETAINED_END);
    let skip = usize::try_from(RETAINED_END.saturating_sub(position))
        .map_err(|error| error.to_string())?;
    let runtime_paths = [
        chatbackend_history::archive_rotated_path(provider, session),
        chatbackend_history::runtime_path(provider, session),
        chatbackend_history::archive_path(provider, session),
    ];
    let fallback_path = [chatbackend_history::runtime_fallback_path(
        provider, session,
    )];
    let backend_path = [chatbackend_history::session_path(provider, session)];
    for paths in [&runtime_paths[..], &fallback_path[..], &backend_path[..]] {
        let page = retained::page_before(
            paths,
            &LoadedRows::default(),
            skip,
            snapshot_rows::SNAPSHOT_ROW_LIMIT,
            chatbackend_history::PAGE_BYTES,
        )
        .map_err(|error| error.to_string())?;
        if let Some(RetainedPage { messages, more, .. }) = page {
            let next = if more && !messages.is_empty() {
                position.saturating_sub(messages.len() as u64)
            } else {
                0
            };
            return Ok(history_gap::bounded(source, session_key, next, messages));
        }
    }
    let (messages, start, _) =
        runtime_stored::visit_window(svc, provider, &archive.cwd, session, end)?;
    if end.is_some_and(|end| start >= end) {
        return Err("No older history before this offset".into());
    }
    Ok(history_gap::bounded(source, session_key, start, messages))
}

fn continue_archive_page(
    rows: &mut Vec<ChatMsg>,
    session_key: &str,
    tab_id: &str,
    older: &[ContextEpochArchive],
) {
    if let Some(ChatTimelineMarker::HistoryGap {
        session_id, cursor, ..
    }) = rows
        .first_mut()
        .and_then(|row| row.timeline_marker.as_mut())
    {
        *session_id = session_key.into();
        *cursor = Some(ARCHIVED_VISIT_CURSOR.into());
    } else if let Some(gap) = archived_history_gap(tab_id, older) {
        rows.insert(0, gap);
    }
}

#[cfg(test)]
mod tests;

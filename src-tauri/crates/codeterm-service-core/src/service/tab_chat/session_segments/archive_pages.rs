use crate::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use crate::multiplexer::types::{ContextEpochArchive, ContextEpochTransport};
use crate::service::ServiceContext;

use super::super::history_gap;
use super::{archived_session_messages, boundary_message, scope_archived};

pub const ARCHIVED_VISIT_CURSOR: &str = "archived_visit";

fn archive_source(archive: &ContextEpochArchive) -> ChatHistorySource {
    match archive.transport {
        ContextEpochTransport::AgentProvider => ChatHistorySource::ProviderSession,
        ContextEpochTransport::ChatBackend => ChatHistorySource::ChatBackend,
    }
}

fn archive_key(archive: &ContextEpochArchive) -> String {
    match &archive.visit {
        Some(visit) => history_gap::visit_key(&visit.id, &archive.session_id),
        None => archive.session_id.clone(),
    }
}

fn readable_archive(archive: &ContextEpochArchive, tab_id: &str) -> bool {
    match &archive.visit {
        Some(visit) => visit.tab_id == tab_id,
        None => !archive.empty,
    }
}

pub fn archived_history_gap(tab_id: &str, archives: &[ContextEpochArchive]) -> Option<ChatMsg> {
    let archive = archives
        .iter()
        .rev()
        .find(|archive| readable_archive(archive, tab_id))?;
    let mut row = history_gap::marker(archive_source(archive), &archive_key(archive), 0);
    if let Some(ChatTimelineMarker::HistoryGap { cursor, .. }) = &mut row.timeline_marker {
        *cursor = Some(ARCHIVED_VISIT_CURSOR.into());
    }
    Some(row)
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
    let mut matching = archives.iter().enumerate().filter(|(_, archive)| {
        readable_archive(archive, tab_id)
            && archive_source(archive) == source
            && archive_key(archive) == session_key
    });
    let (index, archive) = matching
        .next()
        .ok_or("History archive is not part of this tab")?;
    if matching.next().is_some() {
        return Err("History archive identity is ambiguous".into());
    }
    let mut rows = if before == 0 {
        let mut rows = archived_session_messages(svc, archive);
        for row in &mut rows {
            scope_archived(row, session_key);
        }
        let next = archives
            .get(index + 1)
            .map(archive_key)
            .or_else(|| current_session.clone())
            .unwrap_or_default();
        rows.push(boundary_message(session_key, &next, archive.boundary));
        rows
    } else {
        history_gap::page(svc, tab_id, source, session_key, before)?
    };
    if !svc.mux.read().get_tab(tab_id).is_some_and(|tab| {
        tab.session_binding_nonce == binding
            && tab.agent_session_id == current_session
            && tab.context_epoch_archives == archives
    }) {
        return Err("History archive changed while reading".into());
    }
    continue_archive_page(&mut rows, session_key, tab_id, &archives[..index]);
    Ok(rows)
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

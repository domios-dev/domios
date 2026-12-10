//! Below the host log's first row, a chatBackend that keeps its own append-only
//! log continues older history through `historyPage`, one scroll-driven page at a time.

use crate::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use crate::chatbackend::history_page::HISTORY_PAGE_ROWS;
use crate::service::ServiceContext;

pub(super) fn marker(session_id: &str, cursor: Option<&str>) -> ChatMsg {
    let position = cursor.map_or_else(|| "head".to_owned(), |cursor| format!("cursor:{cursor}"));
    ChatMsg {
        id: format!("history-gap:{session_id}:backend-log:{position}"),
        kind: "system".into(),
        content: "Earlier history is not loaded.".into(),
        system_subtype: Some(super::SUBTYPE.into()),
        timeline_marker: Some(ChatTimelineMarker::HistoryGap {
            source: ChatHistorySource::BackendLog,
            session_id: session_id.into(),
            before_offset: 0,
            cursor: cursor.map(str::to_owned),
        }),
        ..Default::default()
    }
}

/// Leads rows that reached the host log's start with a backend-log gap when the tab's live
/// session pages (`ServiceContext::chatbackend_pages_history`).
pub fn continue_below(pages: bool, session_id: &str, rows: &mut Vec<ChatMsg>) {
    let gapped = rows.first().is_some_and(is_gap);
    if pages && !rows.is_empty() && !gapped {
        rows.insert(0, marker(session_id, None));
    }
}

/// One older page of the tab's live chatBackend session, led by the next gap while older rows remain.
pub fn page(
    svc: &ServiceContext,
    tab_id: &str,
    session_id: &str,
    cursor: Option<&str>,
) -> Result<Vec<ChatMsg>, String> {
    let page = svc.chatbackend_history_page(tab_id, session_id, cursor, HISTORY_PAGE_ROWS)?;
    // Gap rows are host-owned; a plugin cannot steer paging through its own markers.
    let rows = page
        .messages
        .into_iter()
        .filter(|row| !is_gap(row))
        .map(ChatMsg::with_segments);
    Ok(match page.cursor.as_deref() {
        Some(next) => std::iter::once(marker(session_id, Some(next)))
            .chain(rows)
            .collect(),
        None => rows.collect(),
    })
}

fn is_gap(row: &ChatMsg) -> bool {
    matches!(
        row.timeline_marker,
        Some(ChatTimelineMarker::HistoryGap { .. })
    ) || row.system_subtype.as_deref() == Some(super::SUBTYPE)
}

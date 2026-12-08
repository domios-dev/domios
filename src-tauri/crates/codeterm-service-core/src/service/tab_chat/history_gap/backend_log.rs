//! Below the host log's first row, a chatBackend that keeps its own append-only
//! log continues older history through `historyPage`, one scroll-driven page at a time.

use crate::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use crate::chatbackend::history_page::HISTORY_PAGE_ROWS;
use crate::multiplexer::types::TabBacking;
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

/// Leads rows that reached the host log's start with a backend-log gap when the backend pages.
pub fn continue_below(pages: bool, session_id: &str, rows: &mut Vec<ChatMsg>) {
    let gapped = rows.first().is_some_and(|row| {
        matches!(
            row.timeline_marker,
            Some(ChatTimelineMarker::HistoryGap { .. })
        )
    });
    if pages && !rows.is_empty() && !gapped {
        rows.insert(0, marker(session_id, None));
    }
}

/// One older page of the tab's current chatBackend session, led by the next gap while older rows remain.
pub fn page(
    svc: &ServiceContext,
    tab_id: &str,
    session_id: &str,
    cursor: Option<&str>,
) -> Result<Vec<ChatMsg>, String> {
    let plugin_id = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        match &tab.backing {
            TabBacking::ChatBackend {
                plugin_id,
                session_id: current,
            } if current == session_id => plugin_id.clone(),
            _ => return Err("Backend history pages only the tab's current session".into()),
        }
    };
    let page = svc.chatbackend_history_page(&plugin_id, session_id, cursor, HISTORY_PAGE_ROWS)?;
    let rows = page.messages.into_iter().map(ChatMsg::with_segments);
    Ok(match page.cursor.as_deref() {
        Some(next) => std::iter::once(marker(session_id, Some(next)))
            .chain(rows)
            .collect(),
        None => rows.collect(),
    })
}

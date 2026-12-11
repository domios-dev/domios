//! Older-transcript paging for chatBackends that keep their own append-only log
//! (`capabilities.chatBackend.historyPage`); the host pages only on user scroll.

use codeterm_types::agent::chat_types::ChatMsg;

/// Rows the host asks for when the reader reaches the top of the transcript.
pub const HISTORY_PAGE_ROWS: usize = 100;
pub const MAX_HISTORY_PAGE_ROWS: usize = 200;
/// A page never splits one persisted record, so it may exceed its limit by this many rows.
pub const HISTORY_PAGE_RECORD_SLACK: usize = 16;
pub const MAX_HISTORY_CURSOR_BYTES: usize = 4096;

/// Rows strictly older than the request cursor, oldest first; `cursor: None`
/// means the transcript has no older rows.
#[derive(Debug, Clone, Default, serde::Deserialize, serde::Serialize)]
pub struct HistoryPage {
    #[serde(default)]
    pub messages: Vec<ChatMsg>,
    #[serde(default)]
    pub cursor: Option<String>,
}

pub fn clamp_limit(limit: usize) -> usize {
    limit.clamp(1, MAX_HISTORY_PAGE_ROWS)
}

impl HistoryPage {
    /// Refuses a reply larger than the requested page plus one record, or an unusable cursor.
    pub fn bounded(self, limit: usize) -> Result<Self, String> {
        if self.messages.len() > clamp_limit(limit) + HISTORY_PAGE_RECORD_SLACK {
            return Err("historyPage exceeds the requested page size".into());
        }
        if self
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > MAX_HISTORY_CURSOR_BYTES)
        {
            return Err("historyPage returned an invalid cursor".into());
        }
        Ok(self)
    }
}

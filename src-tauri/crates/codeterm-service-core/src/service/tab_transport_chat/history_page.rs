use super::*;
use crate::chatbackend::history_page::HistoryPage;

impl ServiceContext {
    /// One older page from the bound session's own log; requested on scroll, never polled.
    pub fn chatbackend_history_page(
        &self,
        plugin_id: &str,
        session_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<HistoryPage, String> {
        let bound = self.chatbackend_bound_session(plugin_id, session_id)?;
        bound.current()?;
        let page = bound
            .provider
            .history_page(session_id, cursor, limit)
            .map_err(|error| error.to_string())?;
        if cursor.is_some() && page.cursor.as_deref() == cursor {
            return Err("historyPage cursor did not advance".into());
        }
        Ok(page)
    }
}

#[cfg(test)]
mod tests;

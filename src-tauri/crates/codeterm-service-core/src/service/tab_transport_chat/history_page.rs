use super::liveness::BoundSession;
use super::*;
use crate::chatbackend::history_page::HistoryPage;
use crate::multiplexer::types::TabBacking;

const NOT_LIVE: &str = "Backend history pages only a live tab's current, open chatBackend session";

impl ServiceContext {
    /// Plugin and binding nonce of the tab's own chatBackend session while it is awake.
    fn chatbackend_live_tab_session(
        &self,
        tab_id: &str,
        session_id: &str,
    ) -> Result<(String, String), String> {
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        match (&tab.backing, &tab.session_binding_nonce) {
            (
                TabBacking::ChatBackend {
                    plugin_id,
                    session_id: current,
                },
                Some(nonce),
            ) if !tab.frozen && current == session_id => Ok((plugin_id.clone(), nonce.clone())),
            _ => Err(NOT_LIVE.into()),
        }
    }

    /// The healthy binding of this open of the tab's session, when its backend pages history.
    fn chatbackend_history_binding(
        &self,
        tab_id: &str,
        session_id: &str,
    ) -> Result<(String, Arc<BoundSession>), String> {
        let (plugin_id, nonce) = self.chatbackend_live_tab_session(tab_id, session_id)?;
        let bound = self.chatbackend_bound_session(&plugin_id, session_id)?;
        if bound.tab_id != tab_id || bound.binding_nonce != nonce || bound.retiring() {
            return Err(NOT_LIVE.into());
        }
        bound.current()?;
        self.chatbackend_provider(&plugin_id)?;
        if !bound.provider.supports_history_page() {
            return Err("This chatBackend does not page older history".into());
        }
        Ok((nonce, bound))
    }

    /// Whether a host window that reached its first row continues into the backend log.
    pub fn chatbackend_pages_history(&self, tab_id: &str, session_id: &str) -> bool {
        self.chatbackend_history_binding(tab_id, session_id).is_ok()
    }

    /// One older page from the tab's open session; requested on scroll, never polled.
    /// Cursors are valid only for the open that issued them.
    pub fn chatbackend_history_page(
        &self,
        tab_id: &str,
        session_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<HistoryPage, String> {
        let (nonce, bound) = self.chatbackend_history_binding(tab_id, session_id)?;
        let page = bound
            .provider
            .history_page(session_id, cursor, limit)
            .map_err(|error| error.to_string())?;
        let same_open = self
            .chatbackend_live_tab_session(tab_id, session_id)
            .is_ok_and(|(_, current)| current == nonce);
        if !same_open {
            return Err(NOT_LIVE.into());
        }
        if cursor.is_some() && page.cursor.as_deref() == cursor {
            return Err("historyPage cursor did not advance".into());
        }
        Ok(page)
    }
}

#[cfg(test)]
mod tests;

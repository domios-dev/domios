//! Tab titles are unique across every workspace of this daemon, compared trimmed and
//! case-insensitively. A name a tab chose is never taken from it: the requester gets a distinct
//! one. Only an auto-generated placeholder yields, and it is re-rolled to a free pool name.

use std::collections::HashSet;

use super::{names, MultiplexerState};
use crate::multiplexer::types::TitleLevel;

impl MultiplexerState {
    /// The collision keys of every visible tab title except `except`'s.
    pub(super) fn title_keys_except(&self, except: &str) -> HashSet<String> {
        self.tabs
            .iter()
            .filter(|(id, tab)| id.as_str() != except && !tab.is_transcript_router())
            .map(|(_, tab)| names::title_key(&tab.title))
            .collect()
    }

    /// The title `tab_id` receives when it asks for `requested` at `level`.
    pub(super) fn claim_unique_title(
        &mut self,
        tab_id: &str,
        requested: &str,
        level: TitleLevel,
    ) -> String {
        let key = names::title_key(requested);
        if key.is_empty() {
            return requested.to_string();
        }
        let holders: Vec<(String, bool)> = self
            .tabs
            .iter()
            .filter(|(id, tab)| {
                id.as_str() != tab_id
                    && !tab.is_transcript_router()
                    && names::title_key(&tab.title) == key
            })
            .map(|(id, tab)| (id.clone(), tab.title_level == TitleLevel::Default))
            .collect();
        let placeholders_only = level > TitleLevel::Default
            && holders
                .iter()
                .all(|(holder, placeholder)| *placeholder && self.tab_write_lock(holder).is_none());
        if !placeholders_only {
            return names::distinct_title(requested, &self.title_keys_except(tab_id));
        }
        for (holder, _) in holders {
            let mut occupied = self.title_keys_except(&holder);
            occupied.insert(key.clone());
            let title = names::unique_pool_name(&occupied);
            if let Some(tab) = self.tabs.get_mut(&holder) {
                tab.title = title;
            }
        }
        requested.to_string()
    }
}

#[cfg(test)]
mod tests;

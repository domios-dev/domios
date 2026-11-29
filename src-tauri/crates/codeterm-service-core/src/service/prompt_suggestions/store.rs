use parking_lot::Mutex;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredSuggestion {
    pub turn_key: String,
    pub text: String,
}

#[derive(Default)]
struct TabSuggestionEntry {
    generation: u64,
    active: Option<StoredSuggestion>,
}

#[derive(Default)]
pub struct PromptSuggestionStore {
    tabs: Mutex<HashMap<String, TabSuggestionEntry>>,
}

impl PromptSuggestionStore {
    pub fn get(&self, tab_id: &str) -> Option<StoredSuggestion> {
        self.tabs
            .lock()
            .get(tab_id)
            .and_then(|entry| entry.active.clone())
    }

    pub fn begin_generation(&self, tab_id: &str) -> u64 {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        entry.generation
    }

    pub fn is_current(&self, tab_id: &str, generation: u64) -> bool {
        self.tabs
            .lock()
            .get(tab_id)
            .is_some_and(|entry| entry.generation == generation)
    }

    pub fn commit_if_current(
        &self,
        tab_id: &str,
        generation: u64,
        turn_key: String,
        text: String,
    ) -> bool {
        let mut tabs = self.tabs.lock();
        let Some(entry) = tabs.get_mut(tab_id) else {
            return false;
        };
        if entry.generation != generation {
            return false;
        }
        entry.active = Some(StoredSuggestion { turn_key, text });
        true
    }

    pub fn clear(&self, tab_id: &str) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        entry.active.take().is_some()
    }

    pub fn remove(&self, tab_id: &str) -> bool {
        self.tabs
            .lock()
            .remove(tab_id)
            .and_then(|entry| entry.active)
            .is_some()
    }
}

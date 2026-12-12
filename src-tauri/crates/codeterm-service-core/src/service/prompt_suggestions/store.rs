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
    native_turn_armed: bool,
    pending_native_turn: Option<String>,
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

    pub fn tab_ids(&self) -> Vec<String> {
        self.tabs.lock().keys().cloned().collect()
    }

    pub fn begin_generation(&self, tab_id: &str) -> u64 {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        entry.native_turn_armed = false;
        entry.pending_native_turn = None;
        entry.generation
    }

    pub fn arm_native_turn(&self, tab_id: &str) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        let cleared = entry.active.take().is_some();
        entry.pending_native_turn = None;
        entry.native_turn_armed = true;
        cleared
    }

    pub fn begin_native_turn(&self, tab_id: &str, turn_key: String) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        let cleared = entry.active.take().is_some();
        if entry.native_turn_armed {
            entry.native_turn_armed = false;
            entry.pending_native_turn = Some(turn_key);
        } else {
            entry.pending_native_turn = None;
        }
        cleared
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
        entry.native_turn_armed = false;
        entry.pending_native_turn = None;
        entry.active = Some(StoredSuggestion { turn_key, text });
        true
    }

    pub fn commit_native_turn(&self, tab_id: &str, turn_key: &str, text: String) -> bool {
        let mut tabs = self.tabs.lock();
        let Some(entry) = tabs.get_mut(tab_id) else {
            return false;
        };
        if entry.pending_native_turn.as_deref() != Some(turn_key) {
            return false;
        }
        entry.pending_native_turn = None;
        entry.active = Some(StoredSuggestion {
            turn_key: turn_key.to_string(),
            text,
        });
        true
    }

    pub fn clear(&self, tab_id: &str) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        entry.native_turn_armed = false;
        entry.pending_native_turn = None;
        entry.active.take().is_some()
    }

    pub fn clear_if_turn(&self, tab_id: &str, expected_turn_key: &str) -> bool {
        let mut tabs = self.tabs.lock();
        let Some(entry) = tabs.get_mut(tab_id) else {
            return false;
        };
        let active_matches = entry
            .active
            .as_ref()
            .is_some_and(|stored| stored.turn_key == expected_turn_key);
        let pending_matches = entry.pending_native_turn.as_deref() == Some(expected_turn_key);
        if !active_matches && !pending_matches {
            return false;
        }
        entry.generation = entry.generation.saturating_add(1);
        if pending_matches {
            entry.pending_native_turn = None;
        }
        if active_matches {
            entry.active = None;
            return true;
        }
        false
    }

    pub fn clear_all(&self) -> Vec<String> {
        let mut tabs = self.tabs.lock();
        let mut cleared = Vec::new();
        for (tab_id, entry) in tabs.iter_mut() {
            entry.generation = entry.generation.saturating_add(1);
            entry.native_turn_armed = false;
            entry.pending_native_turn = None;
            if entry.active.take().is_some() {
                cleared.push(tab_id.clone());
            }
        }
        cleared
    }

    pub fn remove(&self, tab_id: &str) -> bool {
        self.tabs
            .lock()
            .remove(tab_id)
            .and_then(|entry| entry.active)
            .is_some()
    }
}

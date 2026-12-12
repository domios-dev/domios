use parking_lot::Mutex;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredSuggestion {
    pub turn_key: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeTurnClaim {
    pub binding_nonce: String,
    pub epoch: u64,
    pub turn_id: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
enum NativeTurnState {
    #[default]
    None,
    Armed {
        claim: NativeTurnClaim,
        started: bool,
    },
    Pending {
        binding_nonce: String,
        epoch: u64,
        turn_key: String,
    },
}

#[cfg(debug_assertions)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeSuggestionDiag {
    pub recorded: bool,
    pub effective_request: bool,
    pub direct_local_owner: bool,
    pub global_enabled: bool,
    pub native_enabled: bool,
    pub sdk_option_passed: Option<bool>,
    pub first_turn: Option<bool>,
    pub sdk_outcome: &'static str,
    pub host_outcome: &'static str,
}

#[cfg(debug_assertions)]
impl Default for NativeSuggestionDiag {
    fn default() -> Self {
        Self {
            recorded: false,
            effective_request: false,
            direct_local_owner: false,
            global_enabled: false,
            native_enabled: false,
            sdk_option_passed: None,
            first_turn: None,
            sdk_outcome: "none",
            host_outcome: "none",
        }
    }
}

#[cfg(debug_assertions)]
impl NativeSuggestionDiag {
    pub fn format_header_value(&self) -> String {
        let opt_bool = |v: Option<bool>| match v {
            Some(true) => "1",
            Some(false) => "0",
            None => "none",
        };
        let b = |v: bool| if v { "1" } else { "0" };
        format!(
            "req={};owner={};global={};native={};sdk_opt={};first_turn={};sdk={};host={}",
            b(self.effective_request),
            b(self.direct_local_owner),
            b(self.global_enabled),
            b(self.native_enabled),
            opt_bool(self.sdk_option_passed),
            opt_bool(self.first_turn),
            self.sdk_outcome,
            self.host_outcome,
        )
    }
}

#[derive(Default)]
struct TabSuggestionEntry {
    generation: u64,
    active: Option<StoredSuggestion>,
    native: NativeTurnState,
    #[cfg(debug_assertions)]
    diag: NativeSuggestionDiag,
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
        entry.native = NativeTurnState::None;
        entry.generation
    }

    pub fn arm_native_turn(&self, tab_id: &str, claim: NativeTurnClaim) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        let cleared = entry.active.take().is_some();
        entry.native = NativeTurnState::Armed {
            claim,
            started: false,
        };
        cleared
    }

    pub fn disarm_native_claim(&self, tab_id: &str, expected: &NativeTurnClaim) {
        let mut tabs = self.tabs.lock();
        let Some(entry) = tabs.get_mut(tab_id) else {
            return;
        };
        if matches!(&entry.native, NativeTurnState::Armed { claim, .. } if claim == expected) {
            entry.generation = entry.generation.saturating_add(1);
            entry.native = NativeTurnState::None;
        }
    }

    pub fn observe_native_working(
        &self,
        tab_id: &str,
        binding_nonce: &str,
        epoch: u64,
        turn_id: Option<&str>,
    ) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        let cleared = entry.active.take().is_some();
        match &mut entry.native {
            NativeTurnState::Armed { claim, started } => {
                if claim.binding_nonce != binding_nonce || claim.epoch != epoch {
                    entry.native = NativeTurnState::None;
                } else if let Some(expected_turn) = claim.turn_id.as_deref() {
                    if turn_id == Some(expected_turn) {
                        *started = true;
                    } else {
                        entry.native = NativeTurnState::None;
                    }
                } else if !*started {
                    claim.turn_id = turn_id.map(str::to_owned);
                    *started = true;
                } else {
                    entry.native = NativeTurnState::None;
                }
            }
            NativeTurnState::Pending { .. } | NativeTurnState::None => {
                entry.native = NativeTurnState::None;
            }
        }
        cleared
    }

    pub fn begin_native_turn(
        &self,
        tab_id: &str,
        binding_nonce: &str,
        epoch: u64,
        turn_id: &str,
        turn_key: String,
    ) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        let cleared = entry.active.take().is_some();
        match &entry.native {
            NativeTurnState::Armed { claim, .. } => {
                if claim.binding_nonce != binding_nonce || claim.epoch != epoch {
                    entry.native = NativeTurnState::None;
                } else if claim.turn_id.as_deref().is_none_or(|id| id == turn_id) {
                    entry.native = NativeTurnState::Pending {
                        binding_nonce: binding_nonce.to_string(),
                        epoch,
                        turn_key,
                    };
                }
            }
            NativeTurnState::Pending { .. } | NativeTurnState::None => {
                entry.native = NativeTurnState::None;
            }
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
        entry.native = NativeTurnState::None;
        entry.active = Some(StoredSuggestion { turn_key, text });
        true
    }

    pub fn commit_native_turn(
        &self,
        tab_id: &str,
        binding_nonce: &str,
        epoch: u64,
        turn_key: &str,
        text: String,
    ) -> bool {
        let mut tabs = self.tabs.lock();
        let Some(entry) = tabs.get_mut(tab_id) else {
            return false;
        };
        let matches_pending = matches!(
            &entry.native,
            NativeTurnState::Pending {
                binding_nonce: pending_nonce,
                epoch: pending_epoch,
                turn_key: pending_key,
            } if pending_nonce == binding_nonce
                && *pending_epoch == epoch
                && pending_key == turn_key
        );
        if !matches_pending {
            return false;
        }
        entry.native = NativeTurnState::None;
        entry.active = Some(StoredSuggestion {
            turn_key: turn_key.to_string(),
            text,
        });
        true
    }

    pub fn clear_displayed(&self, tab_id: &str) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        if matches!(entry.native, NativeTurnState::Pending { .. }) {
            entry.native = NativeTurnState::None;
        }
        entry.active.take().is_some()
    }

    pub fn clear(&self, tab_id: &str) -> bool {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        entry.native = NativeTurnState::None;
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
        let pending_matches = matches!(
            &entry.native,
            NativeTurnState::Pending { turn_key, .. } if turn_key == expected_turn_key
        );
        if !active_matches && !pending_matches {
            return false;
        }
        entry.generation = entry.generation.saturating_add(1);
        if pending_matches {
            entry.native = NativeTurnState::None;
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
            entry.native = NativeTurnState::None;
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

    #[cfg(debug_assertions)]
    pub fn record_diag_submit(
        &self,
        tab_id: &str,
        direct_local_owner: bool,
        global_enabled: bool,
        native_enabled: bool,
        effective_request: bool,
    ) {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.diag = NativeSuggestionDiag {
            recorded: true,
            effective_request,
            direct_local_owner,
            global_enabled,
            native_enabled,
            sdk_option_passed: None,
            first_turn: None,
            sdk_outcome: if effective_request { "pending" } else { "none" },
            host_outcome: if effective_request { "pending" } else { "none" },
        };
    }

    #[cfg(debug_assertions)]
    pub fn record_diag_sdk_query(
        &self,
        tab_id: &str,
        option_passed: bool,
        first_turn: bool,
    ) {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.diag.recorded = true;
        entry.diag.sdk_option_passed = Some(option_passed);
        entry.diag.first_turn = Some(first_turn);
    }

    #[cfg(debug_assertions)]
    pub fn record_diag_sdk_outcome(&self, tab_id: &str, outcome: &'static str) {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.diag.recorded = true;
        entry.diag.sdk_outcome = outcome;
    }

    #[cfg(debug_assertions)]
    pub fn record_diag_host_outcome(&self, tab_id: &str, outcome: &'static str) {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.diag.recorded = true;
        entry.diag.host_outcome = outcome;
    }

    #[cfg(debug_assertions)]
    pub fn get_diag(&self, tab_id: &str) -> Option<NativeSuggestionDiag> {
        self.tabs
            .lock()
            .get(tab_id)
            .filter(|entry| entry.diag.recorded)
            .map(|entry| entry.diag.clone())
    }
}

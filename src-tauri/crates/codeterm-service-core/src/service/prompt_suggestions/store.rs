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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SdkQueryDiag {
    pub option_passed: bool,
    pub resumed_history: bool,
    pub query_reused: bool,
    pub reuse_reject: &'static str,
    pub init_ack: &'static str,
    pub query_sends: u16,
}

#[cfg(debug_assertions)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SdkTailDiag {
    pub outcome: &'static str,
    pub mismatch_count: u16,
    pub sdk_stage: &'static str,
    pub pre_result_suggestions: u16,
    pub idle_sys_state: u16,
    pub idle_other: u16,
    pub last_idle_kind: &'static str,
    pub init_ack: &'static str,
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
    pub resumed_history: Option<bool>,
    pub query_reused: Option<bool>,
    pub reuse_reject: &'static str,
    pub init_ack: &'static str,
    pub query_sends: u16,
    pub mismatch_count: u16,
    pub pre_result_suggestions: u16,
    pub idle_sys_state: u16,
    pub idle_other: u16,
    pub last_idle_kind: &'static str,
    pub sdk_stage: &'static str,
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
            resumed_history: None,
            query_reused: None,
            reuse_reject: "none",
            init_ack: "none",
            query_sends: 0,
            mismatch_count: 0,
            pre_result_suggestions: 0,
            idle_sys_state: 0,
            idle_other: 0,
            last_idle_kind: "none",
            sdk_stage: "none",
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
            "req={};owner={};global={};native={};sdk_opt={};resumed={};reused={};reuse_reject={};init_ack={};q_sends={};mismatch={};pre_sugg={};idle_state={};idle_other={};idle_kind={};sdk_stage={};sdk={};host={}",
            b(self.effective_request),
            b(self.direct_local_owner),
            b(self.global_enabled),
            b(self.native_enabled),
            opt_bool(self.sdk_option_passed),
            opt_bool(self.resumed_history),
            opt_bool(self.query_reused),
            self.reuse_reject,
            self.init_ack,
            self.query_sends,
            self.mismatch_count,
            self.pre_result_suggestions,
            self.idle_sys_state,
            self.idle_other,
            self.last_idle_kind,
            self.sdk_stage,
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
    #[cfg(debug_assertions)]
    diag_claim: Option<NativeTurnClaim>,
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
        #[cfg(debug_assertions)]
        {
            entry.diag_claim = Some(claim.clone());
        }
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
            #[cfg(debug_assertions)]
            if entry.diag_claim.as_ref() == Some(expected) && entry.diag.host_outcome == "pending" {
                entry.diag.host_outcome = "submission_ended";
                entry.diag.sdk_outcome = "no_terminal";
            }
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
        #[cfg(debug_assertions)]
        {
            if entry
                .diag_claim
                .as_ref()
                .is_some_and(|claim| claim.binding_nonce == binding_nonce && claim.epoch == epoch)
            {
                entry.diag.host_outcome = "delivered";
            }
        }
        true
    }

    pub fn settle_native_turn(
        &self,
        tab_id: &str,
        claim: &NativeTurnClaim,
        turn_key: &str,
        #[cfg(debug_assertions)] update: SdkTailDiag,
    ) {
        let mut tabs = self.tabs.lock();
        let Some(entry) = tabs.get_mut(tab_id) else {
            return;
        };
        let matches_turn = match &entry.native {
            NativeTurnState::Pending {
                binding_nonce,
                epoch,
                turn_key: pending_key,
                ..
            } => {
                *binding_nonce == claim.binding_nonce
                    && *epoch == claim.epoch
                    && pending_key == turn_key
            }
            NativeTurnState::Armed { claim: armed, .. } => armed == claim,
            NativeTurnState::None => false,
        };
        if matches_turn {
            entry.native = NativeTurnState::None;
        }
        #[cfg(debug_assertions)]
        if entry.diag_claim.as_ref() == Some(claim)
            && matches!(entry.diag.sdk_outcome, "pending" | "none" | "no_terminal")
        {
            if matches!(entry.diag.host_outcome, "pending" | "submission_ended") {
                entry.diag.host_outcome = if update.outcome == "received" {
                    "rejected_delivery"
                } else {
                    update.outcome
                };
            }
            Self::update_sdk_tail_diag(&mut entry.diag, update);
        }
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
        entry.diag_claim = None;
        entry.diag = NativeSuggestionDiag {
            recorded: true,
            effective_request,
            direct_local_owner,
            global_enabled,
            native_enabled,
            sdk_option_passed: None,
            resumed_history: None,
            query_reused: None,
            reuse_reject: "none",
            init_ack: "none",
            query_sends: 0,
            mismatch_count: 0,
            pre_result_suggestions: 0,
            idle_sys_state: 0,
            idle_other: 0,
            last_idle_kind: "none",
            sdk_stage: "none",
            sdk_outcome: if effective_request { "pending" } else { "none" },
            host_outcome: if effective_request { "pending" } else { "none" },
        };
    }

    #[cfg(debug_assertions)]
    pub fn record_diag_sdk_query(&self, tab_id: &str, update: SdkQueryDiag) {
        let mut tabs = self.tabs.lock();
        let entry = tabs.entry(tab_id.to_string()).or_default();
        entry.diag.recorded = true;
        entry.diag.sdk_option_passed = Some(update.option_passed);
        entry.diag.resumed_history = Some(update.resumed_history);
        entry.diag.query_reused = Some(update.query_reused);
        entry.diag.reuse_reject = update.reuse_reject;
        entry.diag.init_ack = update.init_ack;
        entry.diag.query_sends = update.query_sends;
    }

    #[cfg(debug_assertions)]
    fn update_sdk_tail_diag(diag: &mut NativeSuggestionDiag, update: SdkTailDiag) {
        diag.recorded = true;
        diag.sdk_outcome = update.outcome;
        diag.mismatch_count = update.mismatch_count;
        diag.sdk_stage = update.sdk_stage;
        diag.pre_result_suggestions = update.pre_result_suggestions;
        diag.idle_sys_state = update.idle_sys_state;
        diag.idle_other = update.idle_other;
        diag.last_idle_kind = update.last_idle_kind;
        if update.init_ack != "none" {
            diag.init_ack = update.init_ack;
        }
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

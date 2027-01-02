use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Weak};

mod dismissal;
mod durable_restore;
pub(crate) use durable_restore::{status_from_durable_receipt, status_from_source_claim};
mod live_evidence;
mod provisional_launch;
mod rpc_evidence;
mod service_context;
mod settlement;
mod source_claims;
pub(crate) use source_claims::{
    jsonl_source_row, structured_source_row, valid_source_row, SendRowClaim,
};
pub use source_claims::{MatchedRow, SourceRecord, SourceRowRef};
mod system_send;
pub use system_send::SystemSend;
mod turn_matching;
mod turn_reconciliation;
mod user_handoff;
use live_evidence::{ConsumedTurnWatermark, LiveEvidenceProgress};
pub(crate) use live_evidence::{LiveProvenance, TurnPosition};
use turn_matching::matching_turn_send_ids;
pub(crate) use turn_matching::{
    contains_written_payload, normalize_turn_evidence_with, normalize_written_payload,
    written_payload_match_end,
};

use super::pending_delivery_payloads::user_sends::{
    PreparedUserBody, UserReservation, UserSendAuthority, UserSendRecord, MAX_PREPARED_BYTES,
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

const MAX_RESULTS: usize = 256;
const MAX_IN_FLIGHT: usize = 32;

/// Marks a written prompt the agent refused while busy; it stays unconfirmed and is never resent.
pub(crate) const RPC_REFUSED_WHILE_BUSY: &str = "agent_refused_while_busy";

/// Marks a message the agent took into a turn that ended before it showed it had read it.
pub(crate) const RPC_KEPT_BY_AGENT: &str = "agent_kept_unread";

/// Marks such a message once the agent worked on or ended without proof either way; the rest says which.
pub(crate) const RPC_MAY_HAVE_READ: &str = "agent_may_have_read";
pub(crate) const RPC_PROCESS_ENDED: &str = "The agent stopped before it showed it had read this";

/// Pending reason of a message written into a running turn: the row the host drew for it is no proof.
pub(crate) const RPC_AWAITS_READ: &str = "awaiting_agent_read";
/// Pending reason of a message accepted into a running turn's queue while awaiting read evidence.
pub(crate) const RPC_QUEUED_IN_TURN: &str = "queued_in_turn";
/// Pending reason of a proven-unread waiting message re-queued to run right after Stop.
pub(crate) const RPC_SENDING_AFTER_STOP: &str = "sending_after_stop";

/// Fails a send the agent gave back with proof that the model never read it.
pub(crate) const RPC_WITHDRAWN_UNREAD: &str = "withdrawn_unread";

/// Marks an unconfirmed send whose turn ended without the agent's answer, followed by the reason.
pub(crate) const RPC_TURN_UNANSWERED: &str = "agent_turn_unanswered";
const REJECTED_BEFORE_WRITE: &str = "runtime_rejected_before_write";

/// Later transport classification keeps the reason; only exact evidence clears it.
fn rpc_refusal_note(error: Option<String>) -> Option<String> {
    error.filter(|error| {
        [
            RPC_REFUSED_WHILE_BUSY,
            RPC_KEPT_BY_AGENT,
            RPC_MAY_HAVE_READ,
            RPC_TURN_UNANSWERED,
        ]
        .iter()
        .any(|marker| error.starts_with(marker))
    })
}

pub use codeterm_types::agent::delivery::{ChatSendState, ChatSendStatus};

/// Capability-based append-window boundary captured at send start.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EvidenceWindow {
    /// Append-only transcript file: the window is bytes at/after this offset.
    Jsonl { transcript_offset: u64 },
    /// Structured store (`uses_structured_chat` capability): the window is
    /// rows after this opaque provider cursor. `None` = the store was empty at
    /// send start, so every row is post-send.
    Structured { cursor: Option<String> },
}

/// Authoritative transcript identity captured at send start. Evidence for the
/// send may only come from THIS session, inside its append window — never from
/// another/latest session and never from pre-send history.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendEvidenceAnchor {
    pub provider_id: String,
    pub cwd: String,
    pub session_id: String,
    pub window: EvidenceWindow,
    pub turn_normalization: crate::agent::provider::TurnEvidenceNormalization,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SendLiveBinding {
    pub(crate) session_id: Option<String>,
    pub(crate) binding_nonce: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DeferredFirstTurnEvidence {
    pub(crate) provider_id: String,
    pub(crate) cwd: String,
    pub(crate) binding_nonce: String,
}

pub(crate) struct DeferredFirstTurnCandidate {
    pub(crate) send_id: String,
    pub(crate) payload: String,
    pub(crate) turn_normalization: crate::agent::provider::TurnEvidenceNormalization,
    pub(crate) evidence: DeferredFirstTurnEvidence,
}

pub(crate) struct EvidenceCandidate {
    pub(crate) send_id: String,
    pub(crate) payload: String,
    pub(crate) anchor: SendEvidenceAnchor,
}

struct ChatSendLedgerState {
    written_deadlines: HashMap<String, settlement::EvidenceDeadline>,
    ledger_id: String,
    next_sequence: u64,
    by_id: HashMap<String, ChatSendStatus>,
    /// Normalized payload per send, retained only for exact turn-evidence
    /// correlation — never serialized back to the UI.
    payload_by_id: HashMap<String, String>,
    turn_normalization_by_id: HashMap<String, crate::agent::provider::TurnEvidenceNormalization>,
    /// Opaque client correlation token per send — echoed verbatim onto every
    /// emitted status, never read by evidence/confirm/retry logic.
    token_by_id: HashMap<String, String>,
    neighbor_message_by_send: HashMap<String, String>,
    /// Provider and session each stored user send was addressed to; outlives its settlement.
    recipient_by_id: HashMap<String, (String, Option<String>)>,
    anchor_by_id: HashMap<String, SendEvidenceAnchor>,
    rpc_by_id: HashMap<String, SendLiveBinding>,
    live_binding_by_id: HashMap<String, SendLiveBinding>,
    latest_by_tab: HashMap<String, String>,
    latest_failure_by_tab: HashMap<String, String>,
    order: VecDeque<String>,
    owned: HashMap<String, (UserSendAuthority, bool)>,
    terminal_failures: HashSet<String>,
    consumed_merged_turns: HashMap<String, usize>,
    consumed_merged_turn_order: VecDeque<String>,
    held_before_readiness_by_id: HashMap<String, UserSendAuthority>,
    absence_witness_by_id: HashMap<String, Arc<str>>,
    sessionless_first_turn_by_id: HashSet<String>,
    deferred_first_turn_by_id: HashMap<String, DeferredFirstTurnEvidence>,
    claimed_first_turn_by_tab: HashMap<String, (String, String)>,
    live_evidence_progress_by_tab: HashMap<String, LiveEvidenceProgress>,
    consumed_turn_by_tab: HashMap<String, ConsumedTurnWatermark>,
    /// Sends whose target process (runtime launch or PTY) ended in this run, so that process can
    /// no longer act on an `Unknown` send; the record stays `Unknown` (never deleted or retryable).
    process_ended_by_id: HashSet<String>,
}

impl ChatSendLedgerState {
    fn addressed_elsewhere(&self, send_id: &str, provider_id: &str, session_id: &str) -> bool {
        // The binding the bytes were written under outranks the address given at admission.
        let written_to = self
            .rpc_by_id
            .get(send_id)
            .or_else(|| self.live_binding_by_id.get(send_id))
            .and_then(|binding| binding.session_id.as_deref());
        if let Some(written_to) = written_to {
            return written_to != session_id;
        }
        self.recipient_by_id
            .get(send_id)
            .is_some_and(|(provider, session)| {
                provider != provider_id || session.as_deref().is_some_and(|id| id != session_id)
            })
            || self.anchor_by_id.get(send_id).is_some_and(|anchor| {
                anchor.provider_id != provider_id || anchor.session_id != session_id
            })
    }

    fn address(&mut self, send_id: &str, authority: &UserSendAuthority) {
        self.recipient_by_id.insert(
            send_id.to_string(),
            (
                authority.provider_id.clone(),
                authority.observed_session_id.clone(),
            ),
        );
    }
}

impl Default for ChatSendLedgerState {
    fn default() -> Self {
        Self {
            written_deadlines: HashMap::new(),
            ledger_id: uuid::Uuid::new_v4().to_string(),
            next_sequence: 1,
            by_id: HashMap::new(),
            payload_by_id: HashMap::new(),
            turn_normalization_by_id: HashMap::new(),
            token_by_id: HashMap::new(),
            neighbor_message_by_send: HashMap::new(),
            recipient_by_id: HashMap::new(),
            anchor_by_id: HashMap::new(),
            rpc_by_id: HashMap::new(),
            live_binding_by_id: HashMap::new(),
            latest_by_tab: HashMap::new(),
            latest_failure_by_tab: HashMap::new(),
            order: VecDeque::new(),
            owned: HashMap::new(),
            terminal_failures: HashSet::new(),
            consumed_merged_turns: HashMap::new(),
            consumed_merged_turn_order: VecDeque::new(),
            held_before_readiness_by_id: HashMap::new(),
            absence_witness_by_id: HashMap::new(),
            sessionless_first_turn_by_id: HashSet::new(),
            deferred_first_turn_by_id: HashMap::new(),
            claimed_first_turn_by_tab: HashMap::new(),
            live_evidence_progress_by_tab: HashMap::new(),
            consumed_turn_by_tab: HashMap::new(),
            process_ended_by_id: HashSet::new(),
        }
    }
}

#[derive(Default)]
pub struct ChatSendLedger {
    state: Arc<Mutex<ChatSendLedgerState>>,
    owner: Mutex<Option<Weak<super::ServiceContext>>>,
    admission_restores: Mutex<HashMap<String, Arc<Mutex<bool>>>>,
    submit_claims:
        Mutex<HashMap<String, crate::service::pty_io::submit_transaction::SubmitCycleClaim>>,
}

impl ChatSendLedger {
    fn live_submit_claim_ids(&self) -> HashSet<String> {
        self.submit_claims
            .lock()
            .iter()
            .filter(|(_, claim)| !claim.provider_exited())
            .map(|(send_id, _)| send_id.clone())
            .collect()
    }

    /// An `Unknown` send blocks only while the process it was written to still lives in this run
    /// and may still act on it (active RPC/PTY binding, active owned handoff, or submit recovery).
    fn unknown_may_still_act(
        state: &ChatSendLedgerState,
        send_id: &str,
        live_submit_claims: &HashSet<String>,
    ) -> bool {
        if state.process_ended_by_id.contains(send_id) {
            return false;
        }
        state.rpc_by_id.contains_key(send_id)
            || state.live_binding_by_id.contains_key(send_id)
            || state.owned.get(send_id).is_some_and(|(_, active)| *active)
            || live_submit_claims.contains(send_id)
    }

    pub(crate) fn has_unsettled_update_input(&self, tab_id: &str) -> bool {
        let live_submit_claims = self.live_submit_claim_ids();
        let state = self.state.lock();
        state.by_id.values().any(|send| {
            send.tab_id == tab_id
                && match send.state {
                    ChatSendState::Pending
                        if send.system_send.is_some()
                            && matches!(
                                send.pending_reason.as_deref(),
                                Some("stopped_by_person" | "stopped_by_agent")
                            ) =>
                    {
                        false
                    }
                    ChatSendState::Pending | ChatSendState::Written => true,
                    ChatSendState::Unknown => {
                        Self::unknown_may_still_act(&state, &send.send_id, &live_submit_claims)
                    }
                    ChatSendState::Sent | ChatSendState::Failed => false,
                }
        })
    }

    pub(crate) fn restore_before_user_admission(
        &self,
        tab_id: &str,
        restore: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let initialized = self
            .admission_restores
            .lock()
            .entry(tab_id.to_string())
            .or_default()
            .clone();
        let mut restored = initialized.lock();
        if !*restored {
            restore()?;
            *restored = true;
        }
        Ok(())
    }

    // Global admissions fence pruned rows too; unrelated input may conservatively refuse rollback.
    pub(crate) fn input_revision_for_tab(&self, tab_id: &str) -> (String, u64, u64) {
        let state = self.state.lock();
        (
            state.ledger_id.clone(),
            state.next_sequence,
            state
                .by_id
                .values()
                .filter(|status| status.tab_id == tab_id)
                .map(|status| status.sequence)
                .max()
                .unwrap_or_default(),
        )
    }

    pub fn has_records_for_tab(&self, tab_id: &str) -> bool {
        self.state
            .lock()
            .by_id
            .values()
            .any(|status| status.tab_id == tab_id)
    }

    /// Failed sends are proven unwritten, and a send addressed to another conversation never
    /// reached this one. Every other send, a send of unknown address included, may have.
    pub(crate) fn may_have_written_to_conversation(
        &self,
        tab_id: &str,
        provider_id: &str,
        session_id: &str,
    ) -> bool {
        let state = self.state.lock();
        state.by_id.values().any(|status| {
            status.tab_id == tab_id
                && status.state != ChatSendState::Failed
                && !state.addressed_elsewhere(&status.send_id, provider_id, session_id)
        })
    }

    pub fn status(&self, send_id: &str) -> Option<ChatSendStatus> {
        let state = self.state.lock();
        state
            .by_id
            .get(send_id)
            .cloned()
            .map(|status| Self::with_retention_window(&state, status))
    }

    pub(crate) fn track_retired_agent_delivery(
        &self,
        tab_id: &str,
        send_id: &str,
        sequence: u64,
        payload: &str,
        anchor: SendEvidenceAnchor,
    ) {
        let mut state = self.state.lock();
        let status = ChatSendStatus {
            send_id: send_id.to_string(),
            tab_id: tab_id.to_string(),
            state: ChatSendState::Unknown,
            error: Some("submit_unconfirmed: delivery was claimed before restart".into()),
            ledger_id: state.ledger_id.clone(),
            sequence,
            retained_from: sequence,
            correlation_id: None,
            matched_row: None,
            pending_reason: None,
            system_send: None,
        };
        let payload = normalize_written_payload(payload);
        let position = state.order.iter().position(|id| {
            state
                .by_id
                .get(id)
                .is_some_and(|previous| previous.sequence > sequence)
        });
        if let Some(position) = position {
            state.order.insert(position, send_id.to_string());
        } else {
            state.order.push_back(send_id.to_string());
        }
        state.payload_by_id.insert(send_id.to_string(), payload);
        state
            .turn_normalization_by_id
            .insert(send_id.to_string(), anchor.turn_normalization);
        state.anchor_by_id.insert(send_id.to_string(), anchor);
        state.by_id.insert(send_id.to_string(), status);
        state.next_sequence = state.next_sequence.max(sequence.saturating_add(1));
        let latest_sequence = state
            .latest_by_tab
            .get(tab_id)
            .and_then(|id| state.by_id.get(id))
            .map_or(0, |latest| latest.sequence);
        if sequence >= latest_sequence {
            state
                .latest_by_tab
                .insert(tab_id.to_string(), send_id.to_string());
        }
    }

    pub(crate) fn reserve_identity(&self) -> (String, u64) {
        let mut state = self.state.lock();
        let sequence = state.next_sequence;
        state.next_sequence += 1;
        (uuid::Uuid::new_v4().to_string(), sequence)
    }

    fn wake_owner(&self, tab_id: &str) {
        let owner = self.owner.lock().as_ref().and_then(Weak::upgrade);
        if let Some(owner) = owner {
            owner.wake_user_owner(tab_id, super::parked_user_delivery::UserWake::Housekeeping);
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn try_start(
        &self,
        tab_id: &str,
        text: &str,
        anchor: Option<SendEvidenceAnchor>,
    ) -> Result<ChatSendStatus, String> {
        let live_binding = anchor.as_ref().map(|anchor| SendLiveBinding {
            session_id: Some(anchor.session_id.clone()),
            binding_nonce: None,
        });
        self.try_start_scoped(tab_id, text, anchor, live_binding)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn try_start_scoped(
        &self,
        tab_id: &str,
        text: &str,
        anchor: Option<SendEvidenceAnchor>,
        live_binding: Option<SendLiveBinding>,
    ) -> Result<ChatSendStatus, String> {
        let turn_normalization = anchor
            .as_ref()
            .map_or_else(Default::default, |anchor| anchor.turn_normalization);
        self.try_start_scoped_with_normalization(
            tab_id,
            text,
            anchor,
            live_binding,
            turn_normalization,
        )
    }

    pub(crate) fn try_start_scoped_with_normalization(
        &self,
        tab_id: &str,
        turn_evidence_text: &str,
        anchor: Option<SendEvidenceAnchor>,
        live_binding: Option<SendLiveBinding>,
        turn_normalization: crate::agent::provider::TurnEvidenceNormalization,
    ) -> Result<ChatSendStatus, String> {
        self.try_start_scoped_identity(
            tab_id,
            turn_evidence_text,
            anchor,
            live_binding,
            turn_normalization,
            None,
        )
    }

    pub(crate) fn start_runtime_claim(
        &self,
        tab_id: &str,
        text: &str,
        send_id: &str,
    ) -> Result<ChatSendStatus, String> {
        uuid::Uuid::parse_str(send_id).map_err(|_| "Runtime claim ID invalid")?;
        self.forget_failed_claim(tab_id, send_id);
        self.try_start_scoped_identity(tab_id, text, None, None, Default::default(), Some(send_id))
    }

    /// Failed means nothing was written, so a released launch brief keeps its one send ID.
    fn forget_failed_claim(&self, tab_id: &str, send_id: &str) {
        let mut state = self.state.lock();
        if state
            .by_id
            .get(send_id)
            .is_some_and(|status| status.tab_id == tab_id && status.state == ChatSendState::Failed)
        {
            state.by_id.remove(send_id);
            state.order.retain(|id| id != send_id);
            state.terminal_failures.remove(send_id);
            state.process_ended_by_id.remove(send_id);
            state.payload_by_id.remove(send_id);
            if state.latest_by_tab.get(tab_id).map(String::as_str) == Some(send_id) {
                state.latest_by_tab.remove(tab_id);
            }
            if state.latest_failure_by_tab.get(tab_id).map(String::as_str) == Some(send_id) {
                state.latest_failure_by_tab.remove(tab_id);
            }
        }
    }

    fn try_start_scoped_identity(
        &self,
        tab_id: &str,
        turn_evidence_text: &str,
        anchor: Option<SendEvidenceAnchor>,
        live_binding: Option<SendLiveBinding>,
        turn_normalization: crate::agent::provider::TurnEvidenceNormalization,
        send_id: Option<&str>,
    ) -> Result<ChatSendStatus, String> {
        let normalized_payload = normalize_written_payload(turn_evidence_text);
        let mut state = self.state.lock();
        if send_id.is_some_and(|id| state.by_id.contains_key(id)) {
            return Err("Runtime claim already admitted; replay refused".into());
        }
        let in_flight = state
            .by_id
            .values()
            .filter(|status| {
                status.state == ChatSendState::Pending && !state.owned.contains_key(&status.send_id)
            })
            .count();
        if in_flight >= MAX_IN_FLIGHT {
            return Err(format!(
                "chat send backpressure: {MAX_IN_FLIGHT} sends are still pending"
            ));
        }
        let sequence = state.next_sequence;
        state.next_sequence += 1;
        let status = ChatSendStatus {
            send_id: send_id
                .map(str::to_string)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            tab_id: tab_id.to_string(),
            state: ChatSendState::Pending,
            error: None,
            ledger_id: state.ledger_id.clone(),
            sequence,
            retained_from: sequence,
            correlation_id: None,
            matched_row: None,
            pending_reason: None,
            system_send: None,
        };
        state
            .latest_by_tab
            .insert(tab_id.to_string(), status.send_id.clone());
        state.order.push_back(status.send_id.clone());
        state.process_ended_by_id.remove(&status.send_id);
        state.by_id.insert(status.send_id.clone(), status.clone());
        state
            .payload_by_id
            .insert(status.send_id.clone(), normalized_payload);
        state
            .turn_normalization_by_id
            .insert(status.send_id.clone(), turn_normalization);
        if let Some(anchor) = anchor {
            state.anchor_by_id.insert(status.send_id.clone(), anchor);
        }
        if let Some(binding) = live_binding {
            state
                .live_binding_by_id
                .insert(status.send_id.clone(), binding);
        }
        crate::flow_trace::record(
            &status.send_id,
            "send.started",
            tab_id,
            "",
            "accepted",
            None,
        );
        Self::prune_terminal(&mut state);
        Ok(Self::with_retention_window(&state, status))
    }

    /// Attach the send envelope's opaque client correlation token to an existing
    /// send. Echoed verbatim onto every subsequent emitted status as
    /// `correlationId`; passthrough metadata only — never read by evidence,
    /// confirm, retry, or the write-once path. Returns the re-stamped status.
    pub(crate) fn attach_client_token(
        &self,
        send_id: &str,
        token: String,
    ) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        if !state.by_id.contains_key(send_id) {
            return None;
        }
        state.token_by_id.insert(send_id.to_string(), token);
        let status = state.by_id.get(send_id).cloned()?;
        Some(Self::with_retention_window(&state, status))
    }

    pub(crate) fn finish(
        &self,
        send_id: &str,
        result: Result<(), String>,
    ) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        let user_owned = state.owned.contains_key(send_id);
        let terminal_failure = state.terminal_failures.contains(send_id);
        let rpc_accepted = state.rpc_by_id.contains_key(send_id)
            && state
                .by_id
                .get(send_id)
                .is_some_and(|status| status.state == ChatSendState::Written)
            && result.is_ok();
        let result = if user_owned { Ok(()) } else { result };
        let failed_tab = {
            let status = state.by_id.get_mut(send_id)?;
            // Exact turn evidence already proved delivery — a late transport
            // classification must never downgrade it back to a false failure.
            match result {
                _ if status.state == ChatSendState::Sent => {
                    status.pending_reason = None;
                    None
                }
                _ if terminal_failure => None,
                _ if rpc_accepted => None,
                _ if user_owned
                    && matches!(
                        status.state,
                        ChatSendState::Written | ChatSendState::Unknown
                    ) =>
                {
                    status.state = ChatSendState::Unknown;
                    status.error = rpc_refusal_note(status.error.take());
                    status.pending_reason = None;
                    None
                }
                _ if user_owned && status.pending_reason.is_some() => {
                    status.state = ChatSendState::Pending;
                    status.error = None;
                    None
                }
                _ if user_owned => {
                    status.state = ChatSendState::Pending;
                    status.error = None;
                    None
                }
                Ok(()) => {
                    status.pending_reason = None;
                    status.state = ChatSendState::Unknown;
                    status.error = rpc_refusal_note(status.error.take());
                    None
                }
                Err(error) if error.starts_with("submit_unconfirmed:") => {
                    status.pending_reason = None;
                    status.state = ChatSendState::Unknown;
                    status.error = rpc_refusal_note(status.error.take());
                    None
                }
                Err(_)
                    if matches!(
                        status.state,
                        ChatSendState::Written | ChatSendState::Unknown
                    ) =>
                {
                    status.pending_reason = None;
                    status.state = ChatSendState::Unknown;
                    status.error = rpc_refusal_note(status.error.take());
                    None
                }
                Err(error) => {
                    status.pending_reason = None;
                    status.state = ChatSendState::Failed;
                    status.error = Some(error);
                    Some(status.tab_id.clone())
                }
            }
        };
        if let Some(tab_id) = failed_tab {
            state
                .latest_failure_by_tab
                .insert(tab_id, send_id.to_string());
        }
        if state.by_id.get(send_id)?.state != ChatSendState::Written {
            state.written_deadlines.remove(send_id);
        }
        let status = state.by_id.get(send_id).cloned()?;
        Some(Self::with_retention_window(&state, status))
    }

    pub(crate) fn expire_owned_before_write(
        &self,
        send_id: &str,
        reason: &str,
    ) -> Option<ChatSendStatus> {
        let status = {
            let mut state = self.state.lock();
            if state.owned.get(send_id).is_none_or(|(_, active)| *active) {
                return None;
            }
            let tab_id = {
                let status = state.by_id.get_mut(send_id)?;
                if status.state != ChatSendState::Pending {
                    return None;
                }
                status.state = ChatSendState::Failed;
                status.error = Some(reason.to_string());
                status.pending_reason = None;
                status.tab_id.clone()
            };
            state.owned.remove(send_id);
            state.held_before_readiness_by_id.remove(send_id);
            state.terminal_failures.insert(send_id.to_string());
            state
                .latest_failure_by_tab
                .insert(tab_id, send_id.to_string());
            let status = state.by_id.get(send_id).cloned()?;
            Self::with_retention_window(&state, status)
        };
        // Drop any pre-claimed submit reservation outside the submit_claims lock.
        drop(self.take_user_submit_claim(send_id));
        Some(status)
    }

    pub(crate) fn set_user_pending_reason(
        &self,
        send_id: &str,
        reason: Option<&str>,
    ) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        let status = state.by_id.get_mut(send_id)?;
        if matches!(
            status.state,
            ChatSendState::Written
                | ChatSendState::Unknown
                | ChatSendState::Sent
                | ChatSendState::Failed
        ) {
            return None;
        }
        let reason = reason.map(str::to_string);
        if status.pending_reason == reason {
            return None;
        }
        status.pending_reason = reason;
        let status = status.clone();
        Some(Self::with_retention_window(&state, status))
    }

    fn mark_sent(state: &mut ChatSendLedgerState, send_id: &str) -> Option<ChatSendStatus> {
        if state.terminal_failures.contains(send_id) {
            return None;
        }
        {
            let status = state.by_id.get_mut(send_id)?;
            if status.state == ChatSendState::Sent {
                return None;
            }
            status.state = ChatSendState::Sent;
            status.error = None;
            status.pending_reason = None;
        }
        state
            .latest_failure_by_tab
            .retain(|_, failed| failed != send_id);
        state.written_deadlines.remove(send_id);
        state.sessionless_first_turn_by_id.remove(send_id);
        state.deferred_first_turn_by_id.remove(send_id);
        state.process_ended_by_id.remove(send_id);
        state.owned.remove(send_id);
        let status = state.by_id.get(send_id).cloned();
        if let Some(status) = status.as_ref() {
            crate::flow_trace::record(
                send_id,
                "send.delivered",
                &status.tab_id,
                "",
                "exact_turn",
                None,
            );
            crate::flow_trace::record(
                send_id,
                "transcript.append",
                &status.tab_id,
                "",
                "own_user_turn",
                None,
            );
        }
        status
    }

    /// Confirm one send by id after exact append-window evidence was found in
    /// its own recorded session transcript. No-op if already sent.
    #[cfg(test)]
    pub(crate) fn confirm_send(&self, send_id: &str) -> Option<ChatSendStatus> {
        self.confirm_send_with_row(send_id, None)
    }

    pub(crate) fn confirm_send_with_row(
        &self,
        send_id: &str,
        source_row: Option<&SourceRowRef>,
    ) -> Option<ChatSendStatus> {
        let owned = {
            let state = self.state.lock();
            state
                .owned
                .get(send_id)
                .cloned()
                .map(|value| (value, state.live_binding_by_id.get(send_id).cloned()))
        };
        if let Some(((authority, active), binding)) = owned {
            let owner = self.owner.lock().as_ref().and_then(Weak::upgrade)?;
            let (session, nonce) = binding
                .and_then(|binding| Some((binding.session_id?, binding.binding_nonce?)))
                .or_else(|| {
                    owner.mux.read().get_tab(&authority.tab_id).and_then(|tab| {
                        Some((
                            tab.agent_session_id.clone()?,
                            tab.reported_session_binding_nonce.clone()?,
                        ))
                    })
                })?;
            if !active || !owner.user_authority_is_current_session(&authority, &session, &nonce) {
                return None;
            }
        }
        let mut state = self.state.lock();
        if state.terminal_failures.contains(send_id)
            || state
                .by_id
                .get(send_id)
                .is_none_or(|status| status.state == ChatSendState::Sent)
            || source_row
                .is_some_and(|row| !Self::claim_rows_locked(&mut state, &[send_id.to_owned()], row))
        {
            return None;
        }
        let status = Self::mark_sent(&mut state, send_id)?;
        let status = Self::with_retention_window(&state, status);
        drop(state);
        self.persist_source_claims(std::slice::from_ref(&status));
        self.wake_owner(&status.tab_id);
        Some(status)
    }

    /// Unconfirmed sends (oldest first) that carry an evidence anchor and a
    /// non-empty normalized payload — the only sends a transcript scan may touch.
    pub(crate) fn evidence_candidates(&self, tab_id: &str) -> Vec<EvidenceCandidate> {
        let state = self.state.lock();
        state
            .order
            .iter()
            .filter_map(|send_id| {
                let status = state.by_id.get(send_id)?;
                if status.tab_id != tab_id
                    || status.state == ChatSendState::Sent
                    || state.terminal_failures.contains(send_id)
                    || state.owned.get(send_id).is_some_and(|(_, active)| !active)
                {
                    return None;
                }
                if state.owned.contains_key(send_id)
                    && !matches!(
                        status.state,
                        ChatSendState::Written | ChatSendState::Unknown
                    )
                {
                    return None;
                }
                let payload = state.payload_by_id.get(send_id).cloned()?;
                if payload.is_empty() {
                    return None;
                }
                let anchor = state.anchor_by_id.get(send_id)?.clone();
                Some(EvidenceCandidate {
                    send_id: send_id.clone(),
                    payload,
                    anchor,
                })
            })
            .collect()
    }

    pub(crate) fn deferred_first_turn_candidates(
        &self,
        tab_id: &str,
    ) -> Vec<DeferredFirstTurnCandidate> {
        let state = self.state.lock();
        state
            .order
            .iter()
            .filter_map(|send_id| {
                let status = state.by_id.get(send_id)?;
                if status.tab_id != tab_id
                    || !matches!(
                        status.state,
                        ChatSendState::Written | ChatSendState::Unknown
                    )
                    || state.terminal_failures.contains(send_id)
                    || state.owned.get(send_id).is_some_and(|(_, active)| !active)
                {
                    return None;
                }
                let payload = state.payload_by_id.get(send_id)?.clone();
                if payload.is_empty() {
                    return None;
                }
                Some(DeferredFirstTurnCandidate {
                    send_id: send_id.clone(),
                    payload,
                    turn_normalization: state
                        .turn_normalization_by_id
                        .get(send_id)
                        .copied()
                        .unwrap_or_default(),
                    evidence: state.deferred_first_turn_by_id.get(send_id)?.clone(),
                })
            })
            .collect()
    }

    pub(crate) fn confirm_deferred_first_turn(
        &self,
        candidate: &DeferredFirstTurnCandidate,
        session_id: &str,
    ) -> Option<ChatSendStatus> {
        let mut state = self.state.lock();
        let status = state.by_id.get(&candidate.send_id)?;
        if !matches!(
            status.state,
            ChatSendState::Written | ChatSendState::Unknown
        ) || state.terminal_failures.contains(&candidate.send_id)
            || state.deferred_first_turn_by_id.get(&candidate.send_id) != Some(&candidate.evidence)
        {
            return None;
        }
        let tab_id = status.tab_id.clone();
        let claim = (
            session_id.to_string(),
            candidate.evidence.binding_nonce.clone(),
        );
        if state.claimed_first_turn_by_tab.get(&tab_id) == Some(&claim) {
            return None;
        }
        state
            .claimed_first_turn_by_tab
            .insert(tab_id.clone(), claim);
        let same_launch = state
            .deferred_first_turn_by_id
            .iter()
            .filter(|(send_id, evidence)| {
                *evidence == &candidate.evidence
                    && state
                        .by_id
                        .get(*send_id)
                        .is_some_and(|status| status.tab_id == tab_id)
            })
            .map(|(send_id, _)| send_id.clone())
            .collect::<Vec<_>>();
        for send_id in same_launch {
            state.deferred_first_turn_by_id.remove(&send_id);
        }
        let status = Self::mark_sent(&mut state, &candidate.send_id)?;
        let status = Self::with_retention_window(&state, status);
        drop(state);
        self.persist_source_claims(std::slice::from_ref(&status));
        self.wake_owner(&tab_id);
        Some(status)
    }

    /// Anchors of sends already confirmed for this tab+session+payload — each
    /// one already consumed a matching transcript turn inside its own window.
    pub(crate) fn claimed_turn_anchors(
        &self,
        tab_id: &str,
        session_id: &str,
        payload: &str,
        source_row: Option<&SourceRowRef>,
    ) -> Vec<SendEvidenceAnchor> {
        let state = self.state.lock();
        state
            .by_id
            .values()
            .filter(|status| status.tab_id == tab_id && status.state == ChatSendState::Sent)
            .filter(|status| {
                state.payload_by_id.get(&status.send_id).map(String::as_str) == Some(payload)
            })
            .filter(|status| match (status.matched_row.as_ref(), source_row) {
                (Some(claimed), Some(current))
                    if claimed.source.source_session_id == current.source_session_id =>
                {
                    match (&claimed.source.record, &current.record) {
                        (
                            SourceRecord::Jsonl {
                                incarnation: prior, ..
                            },
                            SourceRecord::Jsonl {
                                incarnation: current,
                                ..
                            },
                        ) if !prior.is_empty() && !current.is_empty() => prior == current,
                        _ => true,
                    }
                }
                _ => true,
            })
            .filter_map(|status| state.anchor_by_id.get(&status.send_id))
            .filter(|anchor| anchor.session_id == session_id)
            .cloned()
            .collect()
    }

    pub(crate) fn retention_window(&self) -> (String, u64) {
        let state = self.state.lock();
        let retained_from = state
            .order
            .front()
            .and_then(|send_id| state.by_id.get(send_id))
            .map_or(state.next_sequence, |retained| retained.sequence);
        (state.ledger_id.clone(), retained_from)
    }

    pub(crate) fn reconcile(&self, tab_id: &str) -> Vec<ChatSendStatus> {
        let state = self.state.lock();
        let retained = state
            .order
            .iter()
            .filter_map(|send_id| state.by_id.get(send_id))
            .filter(|status| {
                status.tab_id == tab_id
                    && (state.latest_by_tab.get(tab_id) == Some(&status.send_id)
                        || status.state == ChatSendState::Sent
                        || matches!(
                            status.state,
                            ChatSendState::Pending
                                | ChatSendState::Written
                                | ChatSendState::Unknown
                                | ChatSendState::Failed
                        ))
            })
            .cloned()
            .map(|status| Self::with_retention_window(&state, status))
            .collect::<Vec<_>>();
        if !retained.is_empty() {
            return retained;
        }
        state
            .latest_by_tab
            .get(tab_id)
            .and_then(|send_id| state.by_id.get(send_id))
            .cloned()
            .map(|status| Self::with_retention_window(&state, status))
            .into_iter()
            .collect()
    }

    fn prune_terminal(state: &mut ChatSendLedgerState) {
        while state.order.len() > MAX_RESULTS {
            let Some(position) = state.order.iter().position(|send_id| {
                state
                    .by_id
                    .get(send_id)
                    .is_some_and(|status| status.state != ChatSendState::Pending)
                    && !state.owned.contains_key(send_id)
            }) else {
                break;
            };
            let expired = state
                .order
                .remove(position)
                .expect("the selected terminal result exists");
            state.written_deadlines.remove(&expired);
            state.by_id.remove(&expired);
            state.payload_by_id.remove(&expired);
            state.turn_normalization_by_id.remove(&expired);
            state.token_by_id.remove(&expired);
            state.neighbor_message_by_send.remove(&expired);
            state.recipient_by_id.remove(&expired);
            state.anchor_by_id.remove(&expired);
            state.rpc_by_id.remove(&expired);
            state.live_binding_by_id.remove(&expired);
            state.absence_witness_by_id.remove(&expired);
            state.sessionless_first_turn_by_id.remove(&expired);
            state.deferred_first_turn_by_id.remove(&expired);
            state.terminal_failures.remove(&expired);
            state.process_ended_by_id.remove(&expired);
            state.held_before_readiness_by_id.remove(&expired);
            state.latest_by_tab.retain(|_, send_id| send_id != &expired);
            state
                .latest_failure_by_tab
                .retain(|_, send_id| send_id != &expired);
        }
    }

    fn with_retention_window(
        state: &ChatSendLedgerState,
        mut status: ChatSendStatus,
    ) -> ChatSendStatus {
        status.retained_from = state
            .order
            .front()
            .and_then(|send_id| state.by_id.get(send_id))
            .map_or(state.next_sequence, |retained| retained.sequence);
        // Verbatim passthrough: every emitted status carries the send's client
        // token (if any). Never read by evidence/confirm — echo only.
        status.correlation_id = state.token_by_id.get(&status.send_id).cloned();
        status
    }
}

pub(crate) fn run_chat_send(
    ledger: &ChatSendLedger,
    pending: ChatSendStatus,
    text: &str,
    submit: impl FnOnce(&str) -> Result<(), crate::service::delivery_error::DeliveryError>,
) -> ChatSendStatus {
    let result = submit(text).map_err(|error| error.ledger_message());
    crate::flow_trace::record(
        &pending.send_id,
        "send.transport",
        &pending.tab_id,
        "",
        if result.is_ok() {
            "accepted"
        } else {
            "uncertain_or_refused"
        },
        None,
    );
    ledger
        .finish(&pending.send_id, result)
        .expect("a started Chat send remains in the bounded ledger until completion")
}

pub(crate) use source_claims::delivered_turn_confirmations;

mod recipient;
#[cfg(test)]
mod tests;
pub use recipient::ExpectedChatRecipient;

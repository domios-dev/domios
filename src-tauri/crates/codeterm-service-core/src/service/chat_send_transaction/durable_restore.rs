use super::*;
use crate::service::messenger::InputProvenance;
use crate::service::pending_delivery_payloads::user_sends::{
    continuity::{ReceiptState, UserSendReceipt},
    UserSendState,
};

impl ChatSendLedger {
    pub(crate) fn neighbor_message_for_send(&self, send_id: &str) -> Option<String> {
        self.state
            .lock()
            .neighbor_message_by_send
            .get(send_id)
            .cloned()
    }

    pub(crate) fn reserved_user_status(&self, reservation: &UserReservation) -> ChatSendStatus {
        let state = self.state.lock();
        ChatSendStatus {
            send_id: reservation.send_id.clone(),
            tab_id: reservation.authority.tab_id.clone(),
            state: ChatSendState::Pending,
            error: None,
            ledger_id: state.ledger_id.clone(),
            sequence: reservation.ledger_sequence,
            retained_from: reservation.ledger_sequence,
            correlation_id: reservation.client_token.clone(),
            matched_row: None,
            pending_reason: None,
            system_send: None,
        }
    }

    pub(crate) fn admit_user(&self, record: &UserSendRecord) -> ChatSendStatus {
        let mut state = self.state.lock();
        if let Some(status) = state
            .by_id
            .get(&record.send_id)
            .filter(|status| matches!(status.state, ChatSendState::Failed | ChatSendState::Sent))
        {
            return Self::with_retention_window(&state, status.clone());
        }
        Self::admit_user_locked(&mut state, record)
    }

    fn admit_user_locked(
        state: &mut ChatSendLedgerState,
        record: &UserSendRecord,
    ) -> ChatSendStatus {
        state.next_sequence = state
            .next_sequence
            .max(record.ledger_sequence.saturating_add(1));
        if !state.by_id.contains_key(&record.send_id) {
            crate::flow_trace::record(
                &record.send_id,
                "send.started",
                &record.authority.tab_id,
                &record.authority.provider_id,
                "accepted",
                None,
            );
        }
        let status = ChatSendStatus {
            send_id: record.send_id.clone(),
            tab_id: record.authority.tab_id.clone(),
            state: ChatSendState::Pending,
            error: None,
            ledger_id: state.ledger_id.clone(),
            sequence: record.ledger_sequence,
            retained_from: record.ledger_sequence,
            correlation_id: record.client_token.clone(),
            matched_row: None,
            pending_reason: None,
            system_send: None,
        };
        state
            .owned
            .insert(record.send_id.clone(), (record.authority.clone(), false));
        state.address(&record.send_id, &record.authority);
        if record.held_before_readiness {
            state
                .held_before_readiness_by_id
                .insert(record.send_id.clone(), record.authority.clone());
        } else {
            state.held_before_readiness_by_id.remove(&record.send_id);
        }
        let latest_sequence = state
            .latest_by_tab
            .get(&status.tab_id)
            .and_then(|id| state.by_id.get(id))
            .map_or(0, |latest| latest.sequence);
        if status.sequence >= latest_sequence {
            state
                .latest_by_tab
                .insert(status.tab_id.clone(), status.send_id.clone());
        }
        if !state.by_id.contains_key(&status.send_id) {
            let position = state.order.iter().position(|id| {
                state
                    .by_id
                    .get(id)
                    .is_some_and(|prior| prior.sequence > status.sequence)
            });
            if let Some(position) = position {
                state.order.insert(position, status.send_id.clone());
            } else {
                state.order.push_back(status.send_id.clone());
            }
        }
        state.anchor_by_id.remove(&status.send_id);
        state.live_binding_by_id.remove(&status.send_id);
        state.absence_witness_by_id.remove(&status.send_id);
        state.sessionless_first_turn_by_id.remove(&status.send_id);
        state.deferred_first_turn_by_id.remove(&status.send_id);
        state.terminal_failures.remove(&status.send_id);
        state.process_ended_by_id.remove(&status.send_id);
        state.payload_by_id.remove(&status.send_id);
        state.by_id.insert(status.send_id.clone(), status.clone());
        if let Some(message) = record
            .client_token
            .as_deref()
            .filter(|_| record.input_provenance == InputProvenance::Neighbor)
            .and_then(neighbor_message_id)
        {
            state
                .neighbor_message_by_send
                .insert(record.send_id.clone(), message.to_owned());
        }
        if let Some(token) = &record.client_token {
            state
                .token_by_id
                .insert(status.send_id.clone(), token.clone());
        }
        Self::prune_terminal(state);
        Self::with_retention_window(state, status)
    }

    pub(crate) fn restore_user_record(&self, record: &UserSendRecord) {
        let mut state = self.state.lock();
        if state.by_id.contains_key(&record.send_id) {
            return;
        }
        Self::admit_user_locked(&mut state, record);
        if record.state != UserSendState::Queued {
            state.owned.remove(&record.send_id);
            state.held_before_readiness_by_id.remove(&record.send_id);
            if let Some(status) = state.by_id.get_mut(&record.send_id) {
                status.state = ChatSendState::Unknown;
            }
        } else if let Some(status) = state.by_id.get_mut(&record.send_id) {
            if record.held_after_stop {
                status.pending_reason = Some(record.stop_reason().into());
            } else if record.requeued_after_stop {
                status.pending_reason = Some(super::RPC_SENDING_AFTER_STOP.into());
            }
        }
    }

    pub(crate) fn restore_user_receipt(&self, receipt: &UserSendReceipt) {
        let mut state = self.state.lock();
        let receipt_reason = restored_reason(
            receipt.reason.as_deref(),
            state.rpc_by_id.contains_key(&receipt.send_id),
        );
        if let Some(current) = state.by_id.get(&receipt.send_id) {
            if receipt.state == ReceiptState::Delivered {
                Self::mark_sent(&mut state, &receipt.send_id);
                return;
            }
            // A receipt written before the ledger moved on must not bring "not read yet" back.
            let outdated = receipt_reason
                .as_ref()
                .is_some_and(|reason| reason.starts_with(super::RPC_KEPT_BY_AGENT))
                && current
                    .error
                    .as_ref()
                    .is_some_and(|error| error.starts_with(super::RPC_MAY_HAVE_READ));
            if let Some(reason) = receipt_reason
                .clone()
                .filter(|_| current.state == ChatSendState::Unknown && !outdated)
            {
                let failed = receipt.state == ReceiptState::Failed;
                if let Some(status) = state.by_id.get_mut(&receipt.send_id) {
                    status.error = Some(reason);
                    if failed {
                        status.state = ChatSendState::Failed;
                    }
                }
                if failed {
                    state.terminal_failures.insert(receipt.send_id.clone());
                    state
                        .latest_failure_by_tab
                        .insert(receipt.tab_id.clone(), receipt.send_id.clone());
                }
                return;
            }
            let active = state
                .owned
                .get(&receipt.send_id)
                .is_some_and(|(_, active)| *active);
            if matches!(
                current.state,
                ChatSendState::Written | ChatSendState::Pending
            ) && receipt.state == ReceiptState::Uncertain
                && !state.rpc_by_id.contains_key(&receipt.send_id)
            {
                if let Some(status) = state.by_id.get_mut(&receipt.send_id) {
                    status.state = ChatSendState::Unknown;
                    status.error = receipt_reason;
                    status.pending_reason = None;
                }
                state.written_deadlines.remove(&receipt.send_id);
                state.owned.remove(&receipt.send_id);
                state.held_before_readiness_by_id.remove(&receipt.send_id);
            } else if receipt_ends_held_status(&current.state, active, receipt.state) {
                let Some(status) = state.by_id.get_mut(&receipt.send_id) else {
                    return;
                };
                status.state = ChatSendState::Failed;
                status.error = Some(receipt_failure_reason(receipt.state).into());
                status.pending_reason = None;
                state.owned.remove(&receipt.send_id);
                state.held_before_readiness_by_id.remove(&receipt.send_id);
                state.terminal_failures.insert(receipt.send_id.clone());
                state
                    .latest_failure_by_tab
                    .insert(receipt.tab_id.clone(), receipt.send_id.clone());
            }
            return;
        }
        let (send_state, error) = match receipt.state {
            ReceiptState::Failed
            | ReceiptState::Degraded
            | ReceiptState::Cancelled
            | ReceiptState::Withdrawn => (
                ChatSendState::Failed,
                Some(
                    receipt
                        .reason
                        .clone()
                        .unwrap_or_else(|| receipt_failure_reason(receipt.state).into()),
                ),
            ),
            ReceiptState::Uncertain => (ChatSendState::Unknown, receipt_reason),
            ReceiptState::Delivered => (ChatSendState::Sent, None),
        };
        let status = ChatSendStatus {
            send_id: receipt.send_id.clone(),
            tab_id: receipt.tab_id.clone(),
            state: send_state.clone(),
            error,
            ledger_id: state.ledger_id.clone(),
            sequence: receipt.ledger_sequence,
            retained_from: receipt.ledger_sequence,
            correlation_id: receipt.client_token.clone(),
            matched_row: None,
            pending_reason: None,
            system_send: None,
        };
        state.next_sequence = state
            .next_sequence
            .max(receipt.ledger_sequence.saturating_add(1));
        let position = state.order.iter().position(|id| {
            state
                .by_id
                .get(id)
                .is_some_and(|prior| prior.sequence > receipt.ledger_sequence)
        });
        if let Some(position) = position {
            state.order.insert(position, receipt.send_id.clone());
        } else {
            state.order.push_back(receipt.send_id.clone());
        }
        if let Some(token) = &receipt.client_token {
            state
                .token_by_id
                .insert(receipt.send_id.clone(), token.clone());
        }
        if send_state == ChatSendState::Failed {
            state.terminal_failures.insert(receipt.send_id.clone());
            state
                .latest_failure_by_tab
                .insert(receipt.tab_id.clone(), receipt.send_id.clone());
        }
        if let Some(provider) = &receipt.provider_id {
            state.recipient_by_id.insert(
                receipt.send_id.clone(),
                (provider.clone(), receipt.session_id.clone()),
            );
        }
        state.by_id.insert(receipt.send_id.clone(), status);
        Self::prune_terminal(&mut state);
    }
}

/// Projects a per-tab durable receipt that was evicted from the global in-memory ledger.
pub(crate) fn status_from_durable_receipt(
    receipt: &UserSendReceipt,
    matched_row: Option<MatchedRow>,
    ledger_id: &str,
    retained_from: u64,
) -> ChatSendStatus {
    let (state, error) = if matched_row.is_some() || receipt.state == ReceiptState::Delivered {
        (ChatSendState::Sent, None)
    } else {
        match receipt.state {
            ReceiptState::Failed
            | ReceiptState::Degraded
            | ReceiptState::Cancelled
            | ReceiptState::Withdrawn => (
                ChatSendState::Failed,
                Some(
                    receipt
                        .reason
                        .clone()
                        .unwrap_or_else(|| receipt_failure_reason(receipt.state).into()),
                ),
            ),
            ReceiptState::Uncertain => (
                ChatSendState::Unknown,
                restored_reason(receipt.reason.as_deref(), false),
            ),
            ReceiptState::Delivered => (ChatSendState::Sent, None),
        }
    };
    ChatSendStatus {
        send_id: receipt.send_id.clone(),
        tab_id: receipt.tab_id.clone(),
        state,
        error,
        ledger_id: ledger_id.to_owned(),
        sequence: receipt.ledger_sequence,
        retained_from,
        correlation_id: receipt.client_token.clone(),
        matched_row,
        pending_reason: None,
        system_send: None,
    }
}

pub(crate) fn status_from_source_claim(
    claim: &SendRowClaim,
    ledger_id: &str,
    retained_from: u64,
) -> ChatSendStatus {
    ChatSendStatus {
        send_id: claim.send_id.clone(),
        tab_id: claim.tab_id.clone(),
        state: ChatSendState::Sent,
        error: None,
        ledger_id: ledger_id.to_owned(),
        sequence: claim.ledger_sequence,
        retained_from,
        correlation_id: claim.client_token.clone(),
        matched_row: Some(claim.matched_row.clone()),
        pending_reason: None,
        system_send: None,
    }
}

/// Without this launch's own handoff the agent process that held the message is gone.
fn restored_reason(reason: Option<&str>, handed_off_here: bool) -> Option<String> {
    let reason = reason?;
    Some(
        if !handed_off_here && reason.starts_with(super::RPC_KEPT_BY_AGENT) {
            format!("{}: {}", super::RPC_MAY_HAVE_READ, super::RPC_PROCESS_ENDED)
        } else {
            reason.to_owned()
        },
    )
}

fn neighbor_message_id(token: &str) -> Option<&str> {
    let id = token
        .strip_prefix("runtime-envelope:neighbor:")?
        .rsplit('_')
        .next()?;
    codeterm_neighbors::wire::hex_id(id, 32).then_some(id)
}

fn receipt_failure_reason(receipt: ReceiptState) -> &'static str {
    match receipt {
        ReceiptState::Degraded => "launch_degraded_before_write",
        ReceiptState::Cancelled => "user_cancelled_queued_send",
        ReceiptState::Withdrawn => super::RPC_WITHDRAWN_UNREAD,
        _ => "launch_ended_before_write",
    }
}

fn receipt_ends_held_status(current: &ChatSendState, active: bool, receipt: ReceiptState) -> bool {
    *current == ChatSendState::Pending
        && !active
        && matches!(
            receipt,
            ReceiptState::Failed
                | ReceiptState::Degraded
                | ReceiptState::Cancelled
                | ReceiptState::Withdrawn
        )
}

#[cfg(test)]
mod tests;

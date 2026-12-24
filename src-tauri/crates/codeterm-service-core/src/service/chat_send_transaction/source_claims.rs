use super::*;

pub use codeterm_types::agent::delivery::{MatchedRow, SourceRecord, SourceRowRef};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SendRowClaim {
    pub(crate) send_id: String,
    pub(crate) tab_id: String,
    pub(crate) client_token: Option<String>,
    pub(crate) ledger_sequence: u64,
    pub(crate) matched_row: MatchedRow,
}

impl SendRowClaim {
    pub(crate) fn from_status(status: &ChatSendStatus) -> Option<Self> {
        Some(Self {
            send_id: status.send_id.clone(),
            tab_id: status.tab_id.clone(),
            client_token: status.correlation_id.clone(),
            ledger_sequence: status.sequence,
            matched_row: status.matched_row.clone()?,
        })
    }
}

pub(crate) fn jsonl_source_row(
    session: &str,
    file_id: &crate::service::tab_chat::registry::DurableFileId,
    position: TurnPosition,
) -> Option<SourceRowRef> {
    if file_id.is_empty() {
        return None;
    }
    Some(SourceRowRef {
        source_session_id: session.into(),
        record: SourceRecord::Jsonl {
            incarnation: file_id.as_str().into(),
            record_start: position.record_start?,
            record_row: position.record_row,
        },
    })
}

pub(crate) fn structured_source_row(session: &str, id: &str) -> Option<SourceRowRef> {
    (!id.is_empty()).then(|| SourceRowRef {
        source_session_id: session.into(),
        record: SourceRecord::Structured {
            thread_id: session.into(),
            item_id: id.into(),
        },
    })
}

pub(crate) fn valid_source_row(source: &SourceRowRef) -> bool {
    !source.source_session_id.is_empty()
        && match &source.record {
            SourceRecord::Jsonl { incarnation, .. } => !incarnation.is_empty(),
            SourceRecord::Structured { thread_id, item_id } => {
                thread_id == &source.source_session_id && !item_id.is_empty()
            }
        }
}

impl ChatSendLedger {
    pub(crate) fn latest_jsonl_input_revision(
        &self,
        tab: &str,
        nonce: &str,
        send_id: &str,
        source: &SourceRowRef,
    ) -> Option<(String, u64, u64)> {
        if !valid_source_row(source) || !matches!(&source.record, SourceRecord::Jsonl { .. }) {
            return None;
        }
        let state = self.state.lock();
        let status = state.by_id.get(state.latest_by_tab.get(tab)?)?;
        let binding = state.live_binding_by_id.get(&status.send_id)?;
        if status.send_id != send_id
            || status.state != ChatSendState::Sent
            || binding.session_id.as_deref() != Some(source.source_session_id.as_str())
            || binding.binding_nonce.as_deref() != Some(nonce)
            || status.matched_row.as_ref()?.source != *source
        {
            return None;
        }
        Some((
            state.ledger_id.clone(),
            state.next_sequence,
            status.sequence,
        ))
    }

    pub(super) fn claim_rows_locked(
        state: &mut ChatSendLedgerState,
        sends: &[String],
        source: &SourceRowRef,
    ) -> bool {
        if !valid_source_row(source) || sends.is_empty() || sends.len() > u32::MAX as usize {
            return false;
        }
        if state.by_id.values().any(|status| {
            status
                .matched_row
                .as_ref()
                .is_some_and(|row| row.source == *source)
        }) {
            return false;
        }
        let mut unique = HashSet::new();
        if sends.iter().any(|id| {
            !unique.insert(id)
                || state
                    .by_id
                    .get(id)
                    .is_none_or(|status| status.matched_row.is_some())
                || state
                    .live_binding_by_id
                    .get(id)
                    .and_then(|binding| binding.session_id.as_deref())
                    .is_some_and(|session| session != source.source_session_id)
                || state
                    .anchor_by_id
                    .get(id)
                    .is_some_and(|anchor| anchor.session_id != source.source_session_id)
        }) {
            return false;
        }
        for (index, id) in sends.iter().enumerate() {
            if let Some(status) = state.by_id.get_mut(id) {
                status.matched_row = Some(MatchedRow {
                    source: source.clone(),
                    ordinal: index as u32 + 1,
                });
            }
        }
        true
    }

    pub(crate) fn source_row_claimed(&self, source: &SourceRowRef) -> bool {
        self.state.lock().by_id.values().any(|status| {
            status
                .matched_row
                .as_ref()
                .is_some_and(|row| row.source == *source)
        })
    }

    pub(super) fn persist_source_claims(&self, statuses: &[ChatSendStatus]) {
        let claims: Vec<_> = statuses
            .iter()
            .filter_map(SendRowClaim::from_status)
            .collect();
        let Some(tab) = claims.first().map(|claim| claim.tab_id.clone()) else {
            return;
        };
        let owner = self.owner.lock().as_ref().and_then(Weak::upgrade);
        if let Some(owner) = owner {
            if let Err(error) = owner
                .pending_delivery_payloads
                .user_sends
                .record_source_claims(&tab, &claims)
            {
                log::warn!("[chat-send] source claim persistence tab={tab} failed: {error}");
            }
        }
    }

    pub(crate) fn restore_source_claim(&self, claim: &SendRowClaim) {
        if !valid_source_row(&claim.matched_row.source) || claim.matched_row.ordinal == 0 {
            return;
        }
        {
            let state = self.state.lock();
            if state.by_id.get(&claim.send_id).is_some_and(|status| {
                status.tab_id != claim.tab_id
                    || status.correlation_id != claim.client_token
                    || status
                        .matched_row
                        .as_ref()
                        .is_some_and(|row| row != &claim.matched_row)
            }) {
                return;
            }
            if state
                .live_binding_by_id
                .get(&claim.send_id)
                .and_then(|binding| binding.session_id.as_deref())
                .is_some_and(|session| session != claim.matched_row.source.source_session_id)
                || state
                    .anchor_by_id
                    .get(&claim.send_id)
                    .is_some_and(|anchor| {
                        anchor.session_id != claim.matched_row.source.source_session_id
                    })
            {
                return;
            }
        }
        let receipt = super::super::pending_delivery_payloads::user_sends::continuity::UserSendReceipt {
            send_id: claim.send_id.clone(), tab_id: claim.tab_id.clone(),
            client_token: claim.client_token.clone(), ledger_sequence: claim.ledger_sequence,
            state: super::super::pending_delivery_payloads::user_sends::continuity::ReceiptState::Delivered,
            reason: None,
            queue_edit: None,
            provider_id: None,
            session_id: None,
        };
        self.restore_user_receipt(&receipt);
        let mut state = self.state.lock();
        if state.by_id.values().any(|status| {
            status.send_id != claim.send_id
                && status.matched_row.as_ref() == Some(&claim.matched_row)
        }) {
            return;
        }
        if state
            .by_id
            .get(&claim.send_id)
            .is_some_and(|status| status.state != ChatSendState::Sent)
        {
            Self::mark_sent(&mut state, &claim.send_id);
        }
        if let Some(status) = state.by_id.get_mut(&claim.send_id) {
            if status.tab_id == claim.tab_id && status.correlation_id == claim.client_token {
                status.matched_row = Some(claim.matched_row.clone());
            }
        }
    }

    pub(crate) fn restore_delivered_without_row(&self, claim: &SendRowClaim) {
        {
            let mut state = self.state.lock();
            if let Some(status) = state.by_id.get(&claim.send_id) {
                if status.tab_id != claim.tab_id || status.correlation_id != claim.client_token {
                    return;
                }
                if status.state != ChatSendState::Sent {
                    Self::mark_sent(&mut state, &claim.send_id);
                }
                return;
            }
        }
        let receipt = super::super::pending_delivery_payloads::user_sends::continuity::UserSendReceipt {
            send_id: claim.send_id.clone(),
            tab_id: claim.tab_id.clone(),
            client_token: claim.client_token.clone(),
            ledger_sequence: claim.ledger_sequence,
            state: super::super::pending_delivery_payloads::user_sends::continuity::ReceiptState::Delivered,
            reason: None,
            queue_edit: None,
            provider_id: None,
            session_id: None,
        };
        self.restore_user_receipt(&receipt);
    }

    pub(crate) fn payload_for_send(
        &self,
        send_id: &str,
    ) -> Option<(String, crate::agent::provider::TurnEvidenceNormalization)> {
        let state = self.state.lock();
        let payload = state.payload_by_id.get(send_id)?.clone();
        let normalization = state
            .turn_normalization_by_id
            .get(send_id)
            .copied()
            .unwrap_or_default();
        Some((payload, normalization))
    }

    pub(crate) fn has_matched_row(&self, send_id: &str) -> bool {
        self.state
            .lock()
            .by_id
            .get(send_id)
            .is_some_and(|status| status.matched_row.is_some())
    }
}

pub(crate) fn delivered_turn_confirmations(
    ledger: &ChatSendLedger,
    tab_id: &str,
    source_session_id: &str,
    source_binding_nonce: Option<&str>,
    messages: &[crate::agent::chat_types::ChatMsg],
    provenance: Option<&LiveProvenance>,
) -> Vec<ChatSendStatus> {
    if provenance.is_some_and(|provenance| {
        provenance
            .range
            .incarnation
            .as_ref()
            .is_none_or(|incarnation| {
                incarnation.boot_id.as_str().is_empty() || incarnation.durable_id.is_empty()
            })
    }) {
        return Vec::new();
    }
    if let Some(provenance) = provenance {
        ledger.advance_live_evidence(tab_id, source_session_id, source_binding_nonce, provenance);
    }
    let mut confirmed = Vec::new();
    for (index, msg) in messages.iter().enumerate() {
        if msg.kind != "user" {
            continue;
        }
        let positioned = provenance.and_then(|provenance| {
            provenance.positions.get(index).copied().map(|position| {
                ledger.confirm_owned_live_turns(
                    tab_id,
                    source_session_id,
                    source_binding_nonce,
                    msg,
                    position,
                    provenance,
                )
            })
        });
        let source_row = if let Some(provenance) = provenance {
            provenance.positions.get(index).and_then(|position| {
                let incarnation = provenance.range.incarnation.as_ref()?;
                crate::service::chat_send_transaction::jsonl_source_row(
                    source_session_id,
                    &incarnation.durable_id,
                    *position,
                )
            })
        } else {
            crate::service::chat_send_transaction::structured_source_row(source_session_id, &msg.id)
        };
        let statuses = positioned
            .filter(|statuses| !statuses.is_empty())
            .unwrap_or_else(|| {
                ledger.confirm_user_turn_with_row(
                    tab_id,
                    source_session_id,
                    source_binding_nonce,
                    &msg.content,
                    source_row.as_ref(),
                )
            });
        for status in statuses {
            log::info!(
                "[chat-send] send_id={} tab={} session={} confirmed by exact turn evidence",
                status.send_id,
                status.tab_id,
                source_session_id
            );
            confirmed.push(status);
        }
    }
    confirmed
}

#[cfg(test)]
mod tests;

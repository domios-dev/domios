use super::*;
use crate::service::chat_send_transaction::{ChatSendState, ChatSendStatus, MatchedRow};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DurableTokenOutcome {
    Delivered,
    Waiting,
    NotKnown,
}

#[derive(Serialize)]
pub struct UserAdmissionEvidence {
    #[serde(rename = "correlationId")]
    client_token: String,
    evidence: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<DurableTokenOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    matched_row: Option<MatchedRow>,
}

fn admission_evidence(present: bool, history_complete: bool, owner_failed: bool) -> &'static str {
    if present {
        "present"
    } else if history_complete && !owner_failed {
        "absent"
    } else {
        "unknown"
    }
}

impl UserSendStore {
    pub fn non_durable_admission_evidence(
        tokens: &[String],
        ledger_tokens: &[String],
    ) -> Result<Vec<UserAdmissionEvidence>, String> {
        if tokens.len() > 64 || tokens.iter().any(|token| token.len() > 4096) {
            return Err("admission evidence query exceeds metadata bound".into());
        }
        Ok(tokens
            .iter()
            .map(|token| UserAdmissionEvidence {
                client_token: token.clone(),
                evidence: if ledger_tokens.contains(token) {
                    "present"
                } else {
                    "not_applicable"
                },
                outcome: None,
                matched_row: None,
            })
            .collect())
    }

    pub fn admission_evidence(
        &self,
        tab_id: &str,
        tokens: &[String],
        ledger_tokens: &[String],
    ) -> Result<Vec<UserAdmissionEvidence>, String> {
        self.admission_evidence_inner(tab_id, tokens, ledger_tokens, &[])
    }

    pub fn admission_evidence_with_statuses(
        &self,
        tab_id: &str,
        tokens: &[String],
        ledger_statuses: &[ChatSendStatus],
    ) -> Result<Vec<UserAdmissionEvidence>, String> {
        let ledger_tokens = ledger_statuses
            .iter()
            .filter_map(|status| status.correlation_id.clone())
            .collect::<Vec<_>>();
        self.admission_evidence_inner(tab_id, tokens, &ledger_tokens, ledger_statuses)
    }

    fn admission_evidence_inner(
        &self,
        tab_id: &str,
        tokens: &[String],
        ledger_tokens: &[String],
        ledger_statuses: &[ChatSendStatus],
    ) -> Result<Vec<UserAdmissionEvidence>, String> {
        if tokens.len() > 64 || tokens.iter().any(|token| token.len() > 4096) {
            return Err("admission evidence query exceeds metadata bound".into());
        }
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let index = &self.load(&tab, &mut data)?.index;
        let admissions = tab.admissions.lock();
        // An evicted receipt cannot prove absence of an earlier admission.
        let history_complete = index.next_sequence <= continuity::MAX_RECEIPTS as u64 + 1;
        let owner_failed = tab.failed.load(Ordering::Acquire);
        let is_dismissed_send_id =
            |send_id: &str| index.dismissals.iter().any(|item| item.send_id == send_id);
        Ok(tokens
            .iter()
            .map(|token| {
                let token_entry = admissions.tokens.existing(token);
                let in_flight = token_entry.as_ref().is_some_and(|entry| entry.is_pending());
                let present = ledger_tokens.iter().any(|item| item == token)
                    || token_entry.is_some()
                    || index
                        .records
                        .iter()
                        .any(|record| record.client_token.as_ref() == Some(token))
                    || index
                        .receipts
                        .iter()
                        .any(|receipt| receipt.client_token.as_ref() == Some(token))
                    || index
                        .source_claims
                        .iter()
                        .any(|claim| claim.client_token.as_ref() == Some(token));
                let dismissed = index
                    .dismissals
                    .iter()
                    .any(|item| item.send.correlation_id == *token);
                let (outcome, matched_row) = if dismissed {
                    (
                        (!owner_failed).then_some(DurableTokenOutcome::NotKnown),
                        None,
                    )
                } else if let Some(claim) = index.source_claims.iter().rev().find(|claim| {
                    claim.client_token.as_deref() == Some(token.as_str())
                        && !is_dismissed_send_id(&claim.send_id)
                }) {
                    (
                        Some(DurableTokenOutcome::Delivered),
                        Some(claim.matched_row.clone()),
                    )
                } else if let Some(receipt) = index.receipts.iter().rev().find(|receipt| {
                    receipt.client_token.as_deref() == Some(token.as_str())
                        && receipt.state == continuity::ReceiptState::Delivered
                        && !is_dismissed_send_id(&receipt.send_id)
                }) {
                    let matched_row = index
                        .source_claims
                        .iter()
                        .rev()
                        .find(|claim| claim.send_id == receipt.send_id)
                        .map(|claim| claim.matched_row.clone());
                    (Some(DurableTokenOutcome::Delivered), matched_row)
                } else if let Some(status) = ledger_statuses.iter().rev().find(|status| {
                    status.correlation_id.as_deref() == Some(token.as_str())
                        && status.state == ChatSendState::Sent
                        && !is_dismissed_send_id(&status.send_id)
                }) {
                    (
                        Some(DurableTokenOutcome::Delivered),
                        status.matched_row.clone(),
                    )
                } else if in_flight
                    || index.records.iter().any(|record| {
                        record.client_token.as_deref() == Some(token.as_str())
                            && (record.state == UserSendState::Queued
                                || (record.state == UserSendState::Claimed
                                    && record.owner_epoch == self.epoch))
                            && !is_dismissed_send_id(&record.send_id)
                    })
                    || ledger_statuses.iter().any(|status| {
                        status.correlation_id.as_deref() == Some(token.as_str())
                            && matches!(status.state, ChatSendState::Pending | ChatSendState::Written)
                            && !is_dismissed_send_id(&status.send_id)
                    })
                {
                    (Some(DurableTokenOutcome::Waiting), None)
                } else {
                    (
                        (!owner_failed).then_some(DurableTokenOutcome::NotKnown),
                        None,
                    )
                };
                UserAdmissionEvidence {
                    client_token: token.clone(),
                    evidence: admission_evidence(present, history_complete, owner_failed),
                    outcome,
                    matched_row,
                }
            })
            .collect())
    }
}

#[cfg(test)]
mod tests;

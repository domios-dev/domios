use super::*;
use crate::service::chat_send_transaction::SendRowClaim;

pub(super) fn validate_claims(claims: &[SendRowClaim], tab: &str) -> Result<(), String> {
    let mut sends = HashSet::new();
    let mut rows = HashSet::new();
    if claims.len() > continuity::MAX_RECEIPTS
        || claims.iter().any(|claim| {
            claim.tab_id != tab
                || uuid::Uuid::parse_str(&claim.send_id).is_err()
                || !crate::service::chat_send_transaction::valid_source_row(
                    &claim.matched_row.source,
                )
                || claim.matched_row.ordinal == 0
                || !sends.insert(&claim.send_id)
                || !rows.insert(&claim.matched_row)
        })
    {
        return Err("user source row claims are invalid".into());
    }
    Ok(())
}

impl UserSendStore {
    pub(crate) fn source_claims(&self, tab_id: &str) -> Result<Vec<SendRowClaim>, String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        Ok(self.load(&tab, &mut data)?.index.source_claims.clone())
    }

    pub(crate) fn record_source_claims(
        &self,
        tab_id: &str,
        claims: &[SendRowClaim],
    ) -> Result<(), String> {
        if claims.is_empty() {
            return Ok(());
        }
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        let mut next = loaded.index.clone();
        for claim in claims {
            if next.source_claims.iter().any(|prior| {
                prior.send_id != claim.send_id && prior.matched_row == claim.matched_row
            }) {
                return Err("user source row ordinal already claimed".into());
            }
            if let Some(prior) = next
                .source_claims
                .iter()
                .find(|prior| prior.send_id == claim.send_id)
            {
                if prior != claim {
                    return Err("user source row claim changed".into());
                }
            } else {
                next.source_claims.push(claim.clone());
            }
        }
        if next.source_claims == loaded.index.source_claims {
            return Ok(());
        }
        if next.source_claims.len() > continuity::MAX_RECEIPTS {
            next.source_claims
                .drain(..next.source_claims.len() - continuity::MAX_RECEIPTS);
        }
        validate_claims(&next.source_claims, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        Ok(())
    }

    pub(crate) fn upgrade_jsonl_claim_incarnations(
        &self,
        tab_id: &str,
        upgraded: &[SendRowClaim],
    ) -> Result<(), String> {
        if upgraded.is_empty() {
            return Ok(());
        }
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        let mut next = loaded.index.clone();
        for claim in upgraded {
            let Some(prior) = next
                .source_claims
                .iter()
                .find(|prior| prior.send_id == claim.send_id)
            else {
                return Err("user source row claim not found for upgrade".into());
            };
            let same_physical_jsonl = prior.tab_id == claim.tab_id
                && prior.client_token == claim.client_token
                && prior.ledger_sequence == claim.ledger_sequence
                && prior.matched_row.ordinal == claim.matched_row.ordinal
                && prior.matched_row.source.source_session_id
                    == claim.matched_row.source.source_session_id
                && matches!(
                    (
                        &prior.matched_row.source.record,
                        &claim.matched_row.source.record,
                    ),
                    (
                        crate::service::chat_send_transaction::SourceRecord::Jsonl {
                            record_start: prior_start,
                            record_row: prior_row,
                            ..
                        },
                        crate::service::chat_send_transaction::SourceRecord::Jsonl {
                            incarnation: next_incarnation,
                            record_start: next_start,
                            record_row: next_row,
                        },
                    ) if prior_start == next_start
                        && prior_row == next_row
                        && !next_incarnation.is_empty()
                );
            if !same_physical_jsonl {
                return Err("user source row claim upgrade target mismatch".into());
            }
            if next.source_claims.iter().any(|other| {
                other.send_id != claim.send_id && other.matched_row == claim.matched_row
            }) {
                return Err("user source row ordinal already claimed".into());
            }
            if let Some(slot) = next
                .source_claims
                .iter_mut()
                .find(|existing| existing.send_id == claim.send_id)
            {
                *slot = claim.clone();
            }
        }
        if next.source_claims == loaded.index.source_claims {
            return Ok(());
        }
        validate_claims(&next.source_claims, tab_id)?;
        self.persist(&tab, &next)?;
        loaded.index = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests;

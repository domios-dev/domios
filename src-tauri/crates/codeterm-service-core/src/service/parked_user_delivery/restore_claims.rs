use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::agent::chat_types::ChatMsg;
use crate::agent::provider::TurnEvidenceNormalization;
use crate::multiplexer::types::{ContextEpochTransport, Tab};
use crate::service::chat_send_transaction::{
    matching_turn_send_ids, normalize_written_payload, valid_source_row, MatchedRow, SendRowClaim,
    SourceRecord, SourceRowRef,
};
use crate::service::pending_delivery_payloads::user_sends::continuity::UserSendReceipt;
use crate::service::pending_delivery_payloads::user_sends::{UserSendRecord, UserSendStore};
use crate::service::tab_chat::{
    self,
    registry::{self, DurableFileId},
    RowOrigin,
};

struct ResolvedSessionTarget {
    provider_id: String,
    path: PathBuf,
    durable_id: DurableFileId,
}

type PhysicalRowKey = (String, u64, u32);

fn tab_owned_session_target(
    tab: &Tab,
    tab_id: &str,
    source_session_id: &str,
    expected_provider: Option<&str>,
) -> Option<(String, String)> {
    let mut candidates = Vec::new();
    if tab.agent_session_id.as_deref() == Some(source_session_id) {
        if let (Some(provider), Some(cwd)) = (tab.agent_type.as_ref(), tab.cwd.as_ref()) {
            candidates.push((provider.clone(), cwd.clone()));
        }
    }
    if let Some(exit) = tab
        .exited_chat_recipient()
        .or_else(|| tab.resuming_exited_chat_recipient())
    {
        if exit.session_id == source_session_id {
            if let Some(cwd) = tab.cwd.as_ref() {
                candidates.push((exit.provider_id.clone(), cwd.clone()));
            }
        }
    }
    for archive in &tab.context_epoch_archives {
        if archive.transport == ContextEpochTransport::AgentProvider
            && archive.session_id == source_session_id
            && archive
                .visit
                .as_ref()
                .is_none_or(|visit| visit.tab_id.is_empty() || visit.tab_id == tab_id)
        {
            candidates.push((archive.provider.clone(), archive.cwd.clone()));
        }
    }
    if let Some(expected_provider) = expected_provider {
        candidates
            .into_iter()
            .find(|(provider, _)| provider == expected_provider)
    } else {
        candidates.into_iter().next()
    }
}

fn resolve_target<'a>(
    svc: &crate::service::ServiceContext,
    tab_snapshot: Option<&Tab>,
    tab_id: &str,
    cache: &'a mut HashMap<(String, Option<String>), Option<ResolvedSessionTarget>>,
    source_session_id: &str,
    expected_provider: Option<&str>,
) -> Option<&'a ResolvedSessionTarget> {
    let key = (
        source_session_id.to_owned(),
        expected_provider.map(str::to_owned),
    );
    cache
        .entry(key)
        .or_insert_with(|| {
            let tab = tab_snapshot?;
            let (provider_id, cwd) =
                tab_owned_session_target(tab, tab_id, source_session_id, expected_provider)?;
            let path = svc
                .agent_registry
                .with_provider(&provider_id, |provider| {
                    provider.session_file_path_checked(&cwd, source_session_id)
                })
                .transpose()
                .ok()
                .flatten()
                .flatten()?;
            let durable_id = registry::durable_file_identity(&path).ok()?;
            Some(ResolvedSessionTarget {
                provider_id,
                path,
                durable_id,
            })
        })
        .as_ref()
}

fn read_exact_user_rows(
    svc: &crate::service::ServiceContext,
    provider_id: &str,
    path: &Path,
    record_start: u64,
    record_row: u32,
) -> Option<(Vec<ChatMsg>, TurnEvidenceNormalization)> {
    if !tab_chat::resume::boundary(path, record_start).ok()? {
        return None;
    }
    let chunk = codeterm_plugin::jsonl_window::read_records_from(path, record_start, 1).ok()?;
    if chunk.new_offset <= record_start {
        return None;
    }
    let budget = (chunk.bytes.len() as u64).max(1);
    let (delta, normalization) = svc.agent_registry.with_provider(provider_id, |provider| {
        let delta = provider
            .parse_session_delta_bounded(path, record_start, budget)
            .unwrap_or_else(|| provider.parse_session_delta(path, record_start));
        (delta, provider.turn_evidence_normalization())
    })?;
    let mut matching_rich = delta
        .messages
        .iter()
        .filter(|rich| rich.record_start == Some(record_start) && rich.record_row == record_row);
    let rich = matching_rich.next()?;
    if matching_rich.next().is_some() {
        return None;
    }
    let user_rows: Vec<ChatMsg> =
        tab_chat::rich_to_chat_msgs_at(rich, RowOrigin::at(record_start, 0))
            .into_iter()
            .filter(|message| message.kind == "user")
            .collect();
    if user_rows.is_empty() {
        return None;
    }
    Some((user_rows, normalization))
}

fn send_payload_for_reproof(
    svc: &crate::service::ServiceContext,
    store: &UserSendStore,
    records_by_id: &HashMap<&str, &UserSendRecord>,
    send_id: &str,
    default_normalization: TurnEvidenceNormalization,
) -> Option<(String, TurnEvidenceNormalization)> {
    if let Some((payload, normalization)) = svc.chat_send_ledger.payload_for_send(send_id) {
        if !payload.is_empty() {
            return Some((payload, normalization));
        }
    }
    let record = records_by_id.get(send_id)?;
    let prepared = store.prepared(record).ok()?;
    let normalized = normalize_written_payload(&prepared);
    if normalized.is_empty() {
        return None;
    }
    Some((normalized, default_normalization))
}

fn reprove_physical_row_group(
    svc: &crate::service::ServiceContext,
    store: &UserSendStore,
    records_by_id: &HashMap<&str, &UserSendRecord>,
    target: &ResolvedSessionTarget,
    record_start: u64,
    record_row: u32,
    group: &[SendRowClaim],
) -> bool {
    let mut expected_old_incarnation: Option<&str> = None;
    for (index, claim) in group.iter().enumerate() {
        if claim.matched_row.ordinal != index as u32 + 1 {
            return false;
        }
        let SourceRecord::Jsonl { incarnation, .. } = &claim.matched_row.source.record else {
            return false;
        };
        if !registry::is_sha256_hex(incarnation) {
            return false;
        }
        if let Some(previous) = expected_old_incarnation {
            if previous != incarnation {
                return false;
            }
        } else {
            expected_old_incarnation = Some(incarnation);
        }
    }
    let Some((user_rows, default_normalization)) = read_exact_user_rows(
        svc,
        &target.provider_id,
        &target.path,
        record_start,
        record_row,
    ) else {
        return false;
    };
    let Ok(durable_after) = registry::durable_file_identity(&target.path) else {
        return false;
    };
    if durable_after != target.durable_id {
        return false;
    }

    let mut candidates = Vec::with_capacity(group.len());
    let mut missing_payload = false;
    for claim in group {
        if let Some((payload, normalization)) = send_payload_for_reproof(
            svc,
            store,
            records_by_id,
            &claim.send_id,
            default_normalization,
        ) {
            candidates.push((claim.send_id.clone(), payload, normalization));
        } else {
            missing_payload = true;
            break;
        }
    }
    if !missing_payload {
        let expected_ids: Vec<&str> = group.iter().map(|claim| claim.send_id.as_str()).collect();
        return user_rows.iter().any(|row| {
            let matched = matching_turn_send_ids(&row.content, &candidates);
            matched.len() == expected_ids.len()
                && matched
                    .iter()
                    .map(String::as_str)
                    .eq(expected_ids.iter().copied())
        });
    }
    if group.len() == 1 {
        let claim = &group[0];
        return user_rows.iter().any(|row| row.id == claim.send_id);
    }
    false
}

impl super::super::ServiceContext {
    pub(super) fn restore_source_claims(
        &self,
        tab_id: &str,
        receipts: &[UserSendReceipt],
        records: &[UserSendRecord],
        claims: Vec<SendRowClaim>,
    ) -> Result<(), String> {
        if claims.is_empty() {
            return Ok(());
        }
        let store = &self.pending_delivery_payloads.user_sends;
        let receipts_by_id: HashMap<&str, &UserSendReceipt> = receipts
            .iter()
            .map(|receipt| (receipt.send_id.as_str(), receipt))
            .collect();
        let records_by_id: HashMap<&str, &UserSendRecord> = records
            .iter()
            .map(|record| (record.send_id.as_str(), record))
            .collect();
        let tab_snapshot = self.mux.read().get_tab(tab_id).cloned();

        let mut target_cache: HashMap<(String, Option<String>), Option<ResolvedSessionTarget>> =
            HashMap::new();
        let mut claimed_physical_rows: HashSet<PhysicalRowKey> = HashSet::new();
        let mut pending_reproof: BTreeMap<PhysicalRowKey, Vec<SendRowClaim>> = BTreeMap::new();

        for claim in claims {
            if !valid_source_row(&claim.matched_row.source) || claim.matched_row.ordinal == 0 {
                self.chat_send_ledger.restore_delivered_without_row(&claim);
                continue;
            }
            match &claim.matched_row.source.record {
                SourceRecord::Structured { .. } => {
                    self.chat_send_ledger.restore_source_claim(&claim);
                }
                SourceRecord::Jsonl {
                    incarnation,
                    record_start,
                    record_row,
                } => {
                    let receipt = receipts_by_id.get(claim.send_id.as_str()).copied();
                    let session_mismatch = receipt
                        .and_then(|item| item.session_id.as_deref())
                        .is_some_and(|sid| sid != claim.matched_row.source.source_session_id);
                    let row_key = (
                        claim.matched_row.source.source_session_id.clone(),
                        *record_start,
                        *record_row,
                    );
                    let already_durable = !session_mismatch
                        && resolve_target(
                            self,
                            tab_snapshot.as_ref(),
                            tab_id,
                            &mut target_cache,
                            &claim.matched_row.source.source_session_id,
                            receipt.and_then(|item| item.provider_id.as_deref()),
                        )
                        .is_some_and(|target| target.durable_id.as_str() == incarnation);
                    if already_durable {
                        claimed_physical_rows.insert(row_key);
                        self.chat_send_ledger.restore_source_claim(&claim);
                    } else if !self.chat_send_ledger.has_matched_row(&claim.send_id) {
                        pending_reproof.entry(row_key).or_default().push(claim);
                    }
                }
            }
        }

        let mut upgraded_claims = Vec::new();
        for (row_key, mut group) in pending_reproof {
            if claimed_physical_rows.contains(&row_key) {
                for claim in &group {
                    self.chat_send_ledger.restore_delivered_without_row(claim);
                }
                continue;
            }
            group.sort_by(|left, right| {
                left.matched_row
                    .ordinal
                    .cmp(&right.matched_row.ordinal)
                    .then_with(|| left.ledger_sequence.cmp(&right.ledger_sequence))
                    .then_with(|| left.send_id.cmp(&right.send_id))
            });
            let (session_id, record_start, record_row) = &row_key;
            let provider_hints = group
                .iter()
                .filter_map(|claim| {
                    receipts_by_id
                        .get(claim.send_id.as_str())
                        .and_then(|receipt| receipt.provider_id.as_deref())
                })
                .collect::<HashSet<_>>();
            let session_conflict = group.iter().any(|claim| {
                receipts_by_id
                    .get(claim.send_id.as_str())
                    .and_then(|receipt| receipt.session_id.as_deref())
                    .is_some_and(|sid| sid != session_id.as_str())
            });
            let expected_provider = (provider_hints.len() == 1)
                .then(|| provider_hints.iter().next().copied())
                .flatten();
            let target = if session_conflict || provider_hints.len() > 1 {
                None
            } else {
                resolve_target(
                    self,
                    tab_snapshot.as_ref(),
                    tab_id,
                    &mut target_cache,
                    session_id,
                    expected_provider,
                )
            };
            let proven = target.is_some_and(|target| {
                reprove_physical_row_group(
                    self,
                    store,
                    &records_by_id,
                    target,
                    *record_start,
                    *record_row,
                    &group,
                )
            });
            if proven {
                let durable = target
                    .expect("proven requires resolved target")
                    .durable_id
                    .as_str();
                claimed_physical_rows.insert(row_key.clone());
                for claim in group {
                    let upgraded = SendRowClaim {
                        matched_row: MatchedRow {
                            source: SourceRowRef {
                                source_session_id: claim.matched_row.source.source_session_id,
                                record: SourceRecord::Jsonl {
                                    incarnation: durable.to_owned(),
                                    record_start: *record_start,
                                    record_row: *record_row,
                                },
                            },
                            ordinal: claim.matched_row.ordinal,
                        },
                        ..claim
                    };
                    self.chat_send_ledger.restore_source_claim(&upgraded);
                    upgraded_claims.push(upgraded);
                }
            } else {
                for claim in &group {
                    self.chat_send_ledger.restore_delivered_without_row(claim);
                }
            }
        }

        if !upgraded_claims.is_empty() {
            store.upgrade_jsonl_claim_incarnations(tab_id, &upgraded_claims)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;

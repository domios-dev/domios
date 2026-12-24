//! Explicit re-derivation of token usage rows from the transcripts behind every
//! persisted cursor. It runs on the ledger thread, so it never races an ingest.

use std::collections::{HashMap, HashSet};

use super::recorder::response_span_ms;
use super::usage::{UsageIngestor, UsageRecord, UsageSource};

use crate::agent::kpi_ledger::{
    KpiEventInput, KpiEventKind, KpiLedger, RebuiltResponse, UsageCandidate, UsageCursorState,
    UsageRebuildOutcome, REASON_UNATTRIBUTED,
};

fn apply_bound_identity(event: &mut KpiEventInput, identity: &KpiEventInput) {
    event.role = identity.role.clone();
    if event.tab_id.is_empty() {
        event.tab_id = identity.tab_id.clone();
    }
    event.model = identity.model.clone().or(event.model.take());
    event.effort = identity.effort.clone().or(event.effort.take());
    event.workspace_id = identity.workspace_id.clone().or(event.workspace_id.take());
    event.team_id = identity.team_id.clone().or(event.team_id.take());
    event.plan_id = identity.plan_id.clone().or(event.plan_id.take());
    event.work_unit_id = identity.work_unit_id.clone().or(event.work_unit_id.take());
}

/// Charges every transcript response to the identity its recorded row carries and
/// writes it as a fact (or a reject); duration and end stamp come from the transcript.
fn regenerate_facts(
    ledger: &KpiLedger,
    source: &UsageSource,
    provider: &str,
    records: &[UsageRecord],
    seen: &mut HashSet<String>,
    quota: Option<&codeterm_usage::UsageStore>,
    bound: &HashMap<String, KpiEventInput>,
) -> Result<(), String> {
    for record in records {
        let Some(tokens) = record.tokens.filter(|tokens| tokens.total() > 0) else {
            continue;
        };
        seen.insert(record.key.clone());
        let span = response_span_ms(record);
        let recorded = ledger.token_event_by_key(&record.key)?;
        let attributed = recorded.is_some();
        let mut event = recorded.unwrap_or_else(|| KpiEventInput {
            plan_id: None,
            task_id: None,
            tab_id: String::new(),
            role: None,
            provider: provider.to_string(),
            model: None,
            timestamp: record.timestamp,
            kind: KpiEventKind::TokenUsage,
            bytes: 0,
            tokens: None,
            dedup_key: Some(record.key.clone()),
            workspace_id: None,
            tab_kind: None,
            team_id: None,
            effort: None,
            quota_weekly_pct: None,
            work_unit_id: None,
            duration_ms: None,
        });
        event.tokens = Some(tokens);
        event.bytes = tokens.total();
        event.duration_ms = span.map(|(start, end)| end - start);
        let session_id = source.session_id.clone().or_else(|| Some(source.key()));
        if super::background::lacks_reported_role(event.role.as_deref()) {
            if let Some(identity) = bound.get(&source.key()) {
                if !super::background::lacks_reported_role(identity.role.as_deref()) {
                    apply_bound_identity(&mut event, identity);
                }
            }
        }
        let attributed =
            attributed || !super::background::lacks_reported_role(event.role.as_deref());
        let at_ms = super::quota_stamp::fact_time_ms(record.timestamp, span.map(|(_, end)| end));
        super::quota_stamp::stamp_fact(quota, &mut event, at_ms);
        let candidate = UsageCandidate {
            event,
            session_id,
            response_id: Some(record.key.clone()),
            ts_end_ms: span.map(|(_, end)| end),
        };
        if attributed {
            ledger.record_rebuilt_usage_candidate(&candidate)?;
        } else {
            ledger.reject_usage_candidate(&candidate, REASON_UNATTRIBUTED)?;
        }
    }
    Ok(())
}

pub(super) fn rebuild_usage(
    ledger: &KpiLedger,
    ingestor: &mut UsageIngestor,
    providers: Option<&std::sync::Arc<crate::agent::registry::AgentRegistry>>,
    quota: Option<&codeterm_usage::UsageStore>,
) -> Result<UsageRebuildOutcome, String> {
    let mut outcome = UsageRebuildOutcome::default();
    let mut bound = HashMap::new();
    for binding in ledger.usage_bindings(None)? {
        if let Some(identity) = binding.identity {
            // A file source carries no session id of its own, so the source key is the join.
            bound.insert(UsageSource::from_key(&binding.source_key).key(), identity);
        }
    }
    let mut transcript_lines = Vec::new();
    let mut transcript_keys = HashSet::new();
    for (path, cursor) in ledger.normalize_usage_cursors()? {
        let source = UsageSource::from_key(&path);
        if !source.path.is_file() {
            outcome.missing_sources += 1;
            outcome.missing_file_sources += 1;
            continue;
        }
        let (batch, reread) = match providers {
            Some(registry) => {
                let Some(owner) = ledger.usage_provider(&path)? else {
                    outcome.missing_sources += 1;
                    outcome.providerless_sources += 1;
                    continue;
                };
                let Some(provider) = registry.provider_arc(&owner) else {
                    outcome.missing_sources += 1;
                    outcome.unavailable_provider_sources += 1;
                    continue;
                };
                let now = super::attribution::now_epoch_secs();
                UsageIngestor::read_through_with_parser(
                    &source,
                    cursor.offset,
                    &|record| provider.parse_usage_record(record, now),
                    provider
                        .usage_sql_query(source.session_id.is_some())
                        .as_deref(),
                )?
            }
            None => UsageIngestor::read_through(&source, cursor.offset)?,
        };
        let responses: Vec<RebuiltResponse> = batch
            .records
            .iter()
            .filter_map(|record| {
                Some(RebuiltResponse {
                    tokens: record.tokens?,
                    key: record.key.clone(),
                    timestamp: record.timestamp,
                    observed: record.observed.clone(),
                })
            })
            .collect();
        if !responses.is_empty() {
            if let (Some(session_id), Some(owner)) =
                (&source.session_id, ledger.usage_provider(&path)?)
            {
                if !ledger.claim_usage_session_source(
                    &owner,
                    session_id,
                    codeterm_plugin::token_usage::UsageAccounting::Transcript,
                )? {
                    continue;
                }
            }
        }
        transcript_lines.extend(
            responses
                .iter()
                .flat_map(|response| response.observed.iter().copied()),
        );
        transcript_lines.extend(batch.superseded.iter().copied());
        let committed = UsageCursorState {
            offset: cursor.offset,
            ..reread.persisted()
        };
        outcome.absorb(ledger.rebuild_usage_source(
            &path,
            &responses,
            &batch.superseded,
            committed,
        )?);
        regenerate_facts(
            ledger,
            &source,
            &ledger.usage_provider(&path)?.unwrap_or_default(),
            &batch.records,
            &mut transcript_keys,
            quota,
            &bound,
        )?;
        ingestor.forget(&source);
    }
    outcome.legacy_rows_removed += ledger.remove_duplicate_legacy_rows(&transcript_lines)?;
    outcome.absorb(ledger.rebuild_runtime_usage()?);
    ledger.reject_token_rows_without_transcript(&transcript_keys)?;
    outcome.usage_facts = ledger.usage_fact_count()?;
    outcome.usage_rejects = ledger.usage_reject_count()?;
    if outcome.missing_sources > 0 {
        log::warn!("[kpi] usage rebuild skipped {} sources: {} sources with missing files, {} provider-less sources, {} sources with unavailable recorded providers", outcome.missing_sources, outcome.missing_file_sources, outcome.providerless_sources, outcome.unavailable_provider_sources);
    }
    Ok(outcome)
}

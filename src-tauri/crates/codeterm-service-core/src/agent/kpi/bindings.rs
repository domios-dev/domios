//! Ledger-thread side of session bindings: recording them, reading every bound source
//! (past sessions included) and counting each transcript for the audit.

use std::collections::BTreeMap;
use std::sync::Arc;

use super::attribution::KpiAttribution;
use super::recorder::{ingest_into_ledger, response_span_ms, Committed};
use super::usage::{UsageIngestor, UsageSource};
use crate::agent::kpi_ledger::{
    normalize_usage_source_key, KpiLedger, TranscriptCoverage, UsageAuditReport, UsageBinding,
};
use codeterm_plugin::token_usage::UsageAccounting;

type Providers<'a> = Option<&'a Arc<crate::agent::registry::AgentRegistry>>;

pub(super) fn register(ledger: &KpiLedger, bindings: &[UsageBinding]) {
    for binding in bindings {
        if let Err(error) = ledger.register_usage_binding(binding) {
            log::warn!(
                "[kpi] usage binding {} for tab {} not recorded: {error}",
                binding.source_key,
                binding.tab_id
            );
        }
    }
}

fn recorded_bindings(ledger: &KpiLedger, tab_id: Option<&str>) -> Vec<UsageBinding> {
    ledger.usage_bindings(tab_id).unwrap_or_else(|error| {
        log::warn!("[kpi] usage bindings unreadable: {error}");
        Vec::new()
    })
}

/// Every source the tab was bound to, so a session left before its last turn was read
/// still lands. Another provider's earlier session keeps its own stored identity.
pub(super) fn ingest_tab(
    ledger: &KpiLedger,
    ingestor: &mut UsageIngestor,
    tab_id: &str,
    attribution: &KpiAttribution,
    committed: &mut Committed,
    providers: Providers<'_>,
    quota: Option<&codeterm_usage::UsageStore>,
) {
    for binding in recorded_bindings(ledger, Some(tab_id)) {
        if binding.provider == attribution.provider {
            ingest_binding(
                ledger,
                ingestor,
                &binding,
                attribution,
                committed,
                providers,
                quota,
            );
        }
    }
}

/// Reads every bound source through its end: whatever a refused hook, a disabled
/// recorder or a closed tab left unread is recorded once, from the persisted cursor on.
pub(super) fn catch_up(
    ledger: &KpiLedger,
    ingestor: &mut UsageIngestor,
    committed: &mut Committed,
    providers: Providers<'_>,
    quota: Option<&codeterm_usage::UsageStore>,
) {
    for binding in recorded_bindings(ledger, None) {
        let attribution = stored_attribution(ledger, &binding);
        ingest_binding(
            ledger,
            ingestor,
            &binding,
            &attribution,
            committed,
            providers,
            quota,
        );
    }
}

/// The identity stored with the binding, else the tab's newest recorded identity; with
/// neither, the provider alone, so its responses become documented rejects.
fn stored_attribution(ledger: &KpiLedger, binding: &UsageBinding) -> KpiAttribution {
    let identity = binding.identity.clone().or_else(|| {
        ledger
            .latest_tab_identity(&binding.tab_id)
            .unwrap_or_else(|error| {
                log::warn!("[kpi] tab {} identity unreadable: {error}", binding.tab_id);
                None
            })
            .filter(|identity| identity.provider == binding.provider)
    });
    let mut attribution = match identity {
        Some(identity) => KpiAttribution::from_identity(&identity),
        None => {
            KpiAttribution::for_tab(binding.tab_id.clone()).provider(Some(binding.provider.clone()))
        }
    };
    attribution.tab_id = binding.tab_id.clone();
    attribution.provider = binding.provider.clone();
    attribution.duration_ms = None;
    attribution.mark_quota_stamped();
    attribution
}

fn ingest_binding(
    ledger: &KpiLedger,
    ingestor: &mut UsageIngestor,
    binding: &UsageBinding,
    attribution: &KpiAttribution,
    committed: &mut Committed,
    providers: Providers<'_>,
    quota: Option<&codeterm_usage::UsageStore>,
) {
    let source = UsageSource::from_key(&binding.source_key);
    if !source.path.is_file() {
        log::debug!(
            "[kpi] bound source {} for session {} is not on disk",
            source.path.display(),
            binding.session_id
        );
        return;
    }
    ingest_into_ledger(
        ledger,
        ingestor,
        &source,
        Some(&binding.session_id),
        attribution,
        committed,
        providers,
        quota,
    );
}

/// Ledger checks plus transcript parity over every bound source (recorded, known only
/// from history, or merely cursored). Sessions accounted by runtime turns are skipped.
pub(super) fn audit(
    ledger: &KpiLedger,
    history: &[UsageBinding],
    providers: Providers<'_>,
) -> Result<UsageAuditReport, String> {
    let mut sources: BTreeMap<String, (String, String)> = BTreeMap::new();
    for binding in recorded_bindings(ledger, None).iter().chain(history) {
        sources
            .entry(normalize_usage_source_key(&binding.source_key))
            .or_insert_with(|| (binding.provider.clone(), binding.session_id.clone()));
    }
    for (key, _) in ledger.list_usage_cursors()? {
        let Some(provider) = ledger.usage_provider(&key)? else {
            continue;
        };
        let session = UsageSource::from_key(&key)
            .session_id
            .unwrap_or_else(|| key.clone());
        sources.entry(key).or_insert((provider, session));
    }
    let mut coverage = Vec::new();
    let mut unchecked: BTreeMap<String, u64> = BTreeMap::new();
    for (key, (provider, session_id)) in sources {
        let source = UsageSource::from_key(&key);
        if !source.path.is_file() {
            continue;
        }
        if ledger.usage_session_source(&provider, &session_id)?
            == Some(UsageAccounting::RuntimeTurn)
        {
            continue;
        }
        match transcript_responses(&source, &provider, providers) {
            Ok(responses) => coverage.push(TranscriptCoverage {
                responses,
                fact_session: source.session_id.clone().unwrap_or_else(|| source.key()),
                provider,
                session_id,
            }),
            Err(cause) => *unchecked.entry(cause).or_default() += 1,
        }
    }
    let mut report = ledger.usage_audit_with(&coverage)?;
    report.unchecked = unchecked
        .into_iter()
        .map(|(cause, sessions)| format!("{cause}: {sessions} sessions not checked"))
        .collect();
    Ok(report)
}

/// `(response key, end seconds)` of each token-reporting response, the same records
/// and end stamp the writers use. The error is the cause shared by every session it
/// blocks, so the audit can count them under one line.
fn transcript_responses(
    source: &UsageSource,
    provider: &str,
    providers: Providers<'_>,
) -> Result<Vec<(String, u64)>, String> {
    let read = match providers {
        Some(registry) => {
            let parser = registry
                .provider_arc(provider)
                .ok_or_else(|| format!("provider {provider} unavailable"))?;
            let now = super::attribution::now_epoch_secs();
            UsageIngestor::read_through_with_parser(
                source,
                u64::MAX,
                &|record| parser.parse_usage_record(record, now),
                parser
                    .usage_sql_query(source.session_id.is_some())
                    .as_deref(),
            )
        }
        None => UsageIngestor::read_through(source, u64::MAX),
    };
    let (batch, _) = read.map_err(|error| {
        log::warn!("[kpi] usage audit {}: {error}", source.path.display());
        format!("provider {provider} transcript unreadable")
    })?;
    Ok(batch
        .records
        .iter()
        .filter(|record| record.tokens.is_some_and(|tokens| tokens.total() > 0))
        .map(|record| {
            let ended = response_span_ms(record).map_or(record.timestamp, |(_, end)| end / 1000);
            (record.key.clone(), ended)
        })
        .collect())
}

#[cfg(test)]
mod tests;

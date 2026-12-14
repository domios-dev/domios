use std::sync::Arc;

use crate::agent::kpi::{KpiAttribution, KpiRecorder, UsageSource};
use crate::agent::kpi_ledger::{
    identity_missing, KpiEventKind, KpiLedger, UsageAuditReport, UsageBinding,
};
use crate::multiplexer::types::AgentRole;
use codeterm_plugin::token_usage::UsageAccounting;

const PARITY: &str = "transcript_responses_unaccounted";

fn worker(tab: &str) -> KpiAttribution {
    let mut attribution = KpiAttribution::for_tab(tab)
        .plan(Some("pl_late".into()), Some("task_late".into()))
        .role(Some(AgentRole::Worker), None)
        .provider(Some("claude".into()))
        .model(Some("claude-haiku".into()))
        .workspace(Some("ws-late".into()))
        .team(Some(identity_missing::NO_TEAM.into()))
        .effort(Some("high".into()))
        .work_unit(Some("task_late".into()));
    attribution.mark_quota_stamped();
    attribution
}

/// A session file no settled turn ever read: the live path's loss.
fn unread_session(dir: &std::path::Path) -> (UsageSource, Arc<KpiLedger>, KpiRecorder) {
    let path = dir.join("late-session.jsonl");
    std::fs::write(
        &path,
        include_str!("../usage/fixtures/claude-streamed-responses.jsonl"),
    )
    .unwrap();
    let ledger = Arc::new(KpiLedger::open(&dir.join("ledger")).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());
    (UsageSource::new(path), ledger, recorder)
}

fn binding(source: &UsageSource, identity: bool) -> UsageBinding {
    UsageBinding {
        source_key: source.key(),
        provider: "claude".into(),
        session_id: "late-session".into(),
        tab_id: "tab-late".into(),
        identity: identity.then(|| worker("tab-late").event_at(KpiEventKind::TokenUsage, 0, 0)),
    }
}

fn parity(report: &UsageAuditReport) -> (u64, Vec<String>) {
    let check = report
        .checks
        .iter()
        .find(|check| check.name == PARITY)
        .expect("parity check present");
    (check.violations, check.examples.clone())
}

#[test]
fn audit_names_a_bound_session_whose_responses_were_never_recorded() {
    let dir = tempfile::tempdir().unwrap();
    let (source, ledger, recorder) = unread_session(dir.path());
    recorder.register_bindings(vec![binding(&source, true)]);

    let report = recorder.usage_audit(Vec::new()).unwrap();
    assert!(
        !report.passed,
        "an unread bound session must fail the audit"
    );
    let (violations, examples) = parity(&report);
    assert_eq!(violations, 1);
    assert!(
        examples[0].starts_with("claude/late-session: transcript=")
            && examples[0].contains(" facts=0 "),
        "the example names the session and its counts: {examples:?}"
    );
    assert_eq!(ledger.usage_fact_count().unwrap(), 0);
}

#[test]
fn audit_counts_history_bindings_without_recording_them() {
    let dir = tempfile::tempdir().unwrap();
    let (source, ledger, recorder) = unread_session(dir.path());

    let report = recorder.usage_audit(vec![binding(&source, false)]).unwrap();
    assert_eq!(parity(&report).0, 1);
    assert!(
        ledger.usage_bindings(None).unwrap().is_empty(),
        "the audit is read-only"
    );
}

#[test]
fn catch_up_records_every_bound_response_exactly_once_and_claims_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let (source, ledger, recorder) = unread_session(dir.path());
    recorder.register_bindings(vec![binding(&source, true)]);

    recorder.request_catch_up();
    recorder.drain();
    let facts = ledger.usage_fact_count().unwrap();
    assert!(
        facts > 0,
        "the stored identity charges the caught-up responses"
    );
    assert_eq!(parity(&recorder.usage_audit(Vec::new()).unwrap()).0, 0);
    assert_eq!(
        ledger
            .usage_session_source("claude", "late-session")
            .unwrap(),
        Some(UsageAccounting::Transcript),
        "a per-session file claims its bound session"
    );

    recorder.request_catch_up();
    recorder.request_tab_ingest("tab-late", worker("tab-late"));
    recorder.drain();
    assert_eq!(ledger.usage_fact_count().unwrap(), facts, "exactly once");
}

#[test]
fn catch_up_without_identity_charges_the_tabs_newest_recorded_identity() {
    let dir = tempfile::tempdir().unwrap();
    let (source, ledger, recorder) = unread_session(dir.path());
    recorder.record(worker("tab-late").event_at(KpiEventKind::Send, 10, 1_700_000_000));
    recorder.register_bindings(vec![binding(&source, false)]);

    recorder.request_catch_up();
    recorder.drain();
    assert!(ledger.usage_fact_count().unwrap() > 0);
    assert_eq!(parity(&recorder.usage_audit(Vec::new()).unwrap()).0, 0);
}

#[test]
fn audit_names_sessions_of_an_unavailable_provider_and_still_checks_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let (source, _ledger, recorder) = unread_session(dir.path());
    recorder.set_provider_registry(Arc::new(crate::agent::registry::AgentRegistry::new()));
    recorder.register_bindings(vec![binding(&source, true)]);

    let report = recorder.usage_audit(Vec::new()).unwrap();
    assert_eq!(
        report.unchecked,
        vec!["provider claude unavailable: 1 sessions not checked".to_string()]
    );
    assert_eq!(
        parity(&report).0,
        0,
        "an unread source is named, not counted"
    );
    assert!(report.passed, "the ledger checks still run and pass");
}

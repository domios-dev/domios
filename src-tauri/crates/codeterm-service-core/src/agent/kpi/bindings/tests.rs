use std::sync::Arc;

use crate::agent::kpi::{KpiAttribution, KpiRecorder, UsageSource};
use crate::agent::kpi_ledger::{
    identity_missing, KpiEventKind, KpiLedger, UsageAuditReport, UsageBinding,
};
use crate::multiplexer::types::AgentRole;
use codeterm_plugin::token_usage::UsageAccounting;

const PARITY: &str = "transcript_responses_unaccounted";

const STREAMED_RESPONSES: &str = concat!(
    r#"{"parentUuid":null,"isSidechain":false,"type":"user","message":{"role":"user","content":"List the enum-like constants in the demo folder."},"uuid":"00000000-0000-4000-8000-000000000001","timestamp":"2026-09-13T18:55:51.854Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
    r#"{"parentUuid":"00000000-0000-4000-8000-000000000001","isSidechain":false,"message":{"model":"fixture-model","id":"msg_01AAAAAAAAAAAAAAAAAAAAAA","type":"message","role":"assistant","content":[{"type":"thinking","thinking":"","signature":""}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"cache_creation_input_tokens":1896,"cache_read_input_tokens":36329,"cache_creation":{"ephemeral_5m_input_tokens":1896,"ephemeral_1h_input_tokens":0},"output_tokens":1,"service_tier":"standard"}},"apiBlockIndex":0,"requestId":"req_01AAAAAAAAAAAAAAAAAAAAAA","type":"assistant","uuid":"00000000-0000-4000-8000-000000000002","timestamp":"2026-09-13T18:55:55.756Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
    r#"{"parentUuid":"00000000-0000-4000-8000-000000000002","isSidechain":false,"message":{"model":"fixture-model","id":"msg_01AAAAAAAAAAAAAAAAAAAAAA","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_01AAAAAAAAAAAAAAAAAAAAA1","name":"Grep","input":{"pattern":"enum","path":"/repo/demo"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"cache_creation_input_tokens":1896,"cache_read_input_tokens":36329,"cache_creation":{"ephemeral_5m_input_tokens":1896,"ephemeral_1h_input_tokens":0},"output_tokens":160,"service_tier":"standard"}},"apiBlockIndex":1,"requestId":"req_01AAAAAAAAAAAAAAAAAAAAAA","type":"assistant","uuid":"00000000-0000-4000-8000-000000000003","timestamp":"2026-09-13T18:55:56.329Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
    r#"{"parentUuid":"00000000-0000-4000-8000-000000000003","isSidechain":false,"message":{"model":"fixture-model","id":"msg_01AAAAAAAAAAAAAAAAAAAAAA","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_01AAAAAAAAAAAAAAAAAAAAA2","name":"Glob","input":{"pattern":"**/*.py"}}],"stop_reason":"tool_use","stop_sequence":null,"usage":{"input_tokens":8,"cache_creation_input_tokens":1896,"cache_read_input_tokens":36329,"cache_creation":{"ephemeral_5m_input_tokens":1896,"ephemeral_1h_input_tokens":0},"output_tokens":160,"service_tier":"standard"}},"apiBlockIndex":2,"requestId":"req_01AAAAAAAAAAAAAAAAAAAAAA","type":"assistant","uuid":"00000000-0000-4000-8000-000000000004","timestamp":"2026-09-13T18:55:56.394Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
    r#"{"parentUuid":"00000000-0000-4000-8000-000000000004","isSidechain":false,"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_01AAAAAAAAAAAAAAAAAAAAA1","type":"tool_result","content":"demo/constants.py"}]},"uuid":"00000000-0000-4000-8000-000000000005","timestamp":"2026-09-13T18:55:57.100Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
    r#"{"parentUuid":"00000000-0000-4000-8000-000000000005","isSidechain":false,"message":{"model":"fixture-model","id":"msg_01BBBBBBBBBBBBBBBBBBBBBB","type":"message","role":"assistant","content":[{"type":"thinking","thinking":"","signature":""}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"cache_creation_input_tokens":2309,"cache_read_input_tokens":38225,"cache_creation":{"ephemeral_5m_input_tokens":2309,"ephemeral_1h_input_tokens":0},"output_tokens":1,"service_tier":"standard"}},"apiBlockIndex":0,"requestId":"req_01BBBBBBBBBBBBBBBBBBBBBB","type":"assistant","uuid":"00000000-0000-4000-8000-000000000006","timestamp":"2026-09-13T18:55:58.824Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
    r#"{"parentUuid":"00000000-0000-4000-8000-000000000006","isSidechain":false,"message":{"model":"fixture-model","id":"msg_01BBBBBBBBBBBBBBBBBBBBBB","type":"message","role":"assistant","content":[{"type":"text","text":"Found three enum-like constant groups."}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":8,"cache_creation_input_tokens":2309,"cache_read_input_tokens":38225,"cache_creation":{"ephemeral_5m_input_tokens":2309,"ephemeral_1h_input_tokens":0},"output_tokens":447,"service_tier":"standard"}},"apiBlockIndex":1,"requestId":"req_01BBBBBBBBBBBBBBBBBBBBBB","type":"assistant","uuid":"00000000-0000-4000-8000-000000000007","timestamp":"2026-09-13T18:55:59.976Z","userType":"external","entrypoint":"cli","cwd":"/repo/demo","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.270","gitBranch":"HEAD"}"#,
    "\n",
);

fn worker(tab: &str) -> KpiAttribution {
    let mut attribution = KpiAttribution::for_tab(tab)
        .plan(Some("pl_late".into()), Some("task_late".into()))
        .role(Some(AgentRole::Worker), None)
        .provider(Some("fixture-provider".into()))
        .model(Some("fixture-model".into()))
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
    std::fs::write(&path, STREAMED_RESPONSES).unwrap();
    let ledger = Arc::new(KpiLedger::open(&dir.join("ledger")).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());
    (UsageSource::new(path), ledger, recorder)
}

fn binding(source: &UsageSource, identity: bool) -> UsageBinding {
    UsageBinding {
        source_key: source.key(),
        provider: "fixture-provider".into(),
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
        examples[0].starts_with("fixture-provider/late-session: transcript=")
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
            .usage_session_source("fixture-provider", "late-session")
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
        vec!["provider fixture-provider unavailable: 1 sessions not checked".to_string()]
    );
    assert_eq!(
        parity(&report).0,
        0,
        "an unread source is named, not counted"
    );
    assert!(report.passed, "the ledger checks still run and pass");
}

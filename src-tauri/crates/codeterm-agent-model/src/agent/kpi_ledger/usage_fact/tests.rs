use super::*;
use crate::agent::kpi_ledger::TokenCounts;

fn candidate(effort: Option<&str>, response: &str) -> UsageCandidate {
    UsageCandidate {
        event: KpiEventInput {
            plan_id: Some("plan".into()),
            task_id: None,
            tab_id: "tab".into(),
            role: Some("worker".into()),
            provider: "fixture-provider".into(),
            model: Some("opus".into()),
            timestamp: 1_700_000_000,
            kind: KpiEventKind::TokenUsage,
            bytes: 12,
            tokens: Some(TokenCounts {
                input: 10,
                uncached_input: 8,
                output: 2,
            }),
            dedup_key: None,
            workspace_id: Some("ws".into()),
            tab_kind: None,
            team_id: Some("team".into()),
            effort: effort.map(str::to_string),
            quota_weekly_pct: None,
            work_unit_id: Some("unit".into()),
            duration_ms: Some(1500),
        },
        session_id: Some("session".into()),
        response_id: Some(response.into()),
        ts_end_ms: None,
    }
}

fn ledger() -> (tempfile::TempDir, KpiLedger) {
    let dir = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(dir.path()).unwrap();
    (dir, ledger)
}

#[test]
fn usage_reject_takes_incomplete_envelope_without_a_fact() {
    let (_dir, ledger) = ledger();
    let outcome = ledger
        .record_usage_candidate(&candidate(None, "r1"))
        .unwrap();
    assert_eq!(outcome, UsageWrite::Rejected("effort"));
    let mut no_duration = candidate(Some("high"), "r2");
    no_duration.event.duration_ms = None;
    assert_eq!(
        ledger.record_usage_candidate(&no_duration).unwrap(),
        UsageWrite::Rejected("duration_ms")
    );
    assert_eq!(ledger.usage_fact_count().unwrap(), 0);
    assert_eq!(ledger.usage_reject_count().unwrap(), 2);
    // replay of the same incomplete response stays one reject row
    ledger
        .record_usage_candidate(&candidate(None, "r1"))
        .unwrap();
    assert_eq!(ledger.usage_reject_count().unwrap(), 2);
    assert_eq!(
        ledger.usage_reject_counts_by_reason().unwrap(),
        vec![("duration_ms".into(), 1), ("effort".into(), 1)]
    );
}

#[test]
fn usage_fact_is_keyed_by_session_and_response_and_idempotent() {
    let (_dir, ledger) = ledger();
    let complete = candidate(Some("high"), "r1");
    assert_eq!(
        ledger.record_usage_candidate(&complete).unwrap(),
        UsageWrite::Fact
    );
    assert_eq!(
        ledger.record_usage_candidate(&complete).unwrap(),
        UsageWrite::Fact
    );
    assert_eq!(ledger.usage_fact_count().unwrap(), 1);
    assert_eq!(ledger.usage_reject_count().unwrap(), 0);
    ledger
        .record_usage_candidate(&candidate(Some("high"), "r2"))
        .unwrap();
    assert_eq!(ledger.usage_fact_count().unwrap(), 2);
}

#[test]
fn usage_fact_refuses_lifecycle_kinds() {
    let (_dir, ledger) = ledger();
    let mut lifecycle = candidate(Some("high"), "r1");
    lifecycle.event.kind = KpiEventKind::Send;
    assert!(ledger.record_usage_candidate(&lifecycle).is_err());
    assert_eq!(ledger.usage_fact_count().unwrap(), 0);
    assert_eq!(ledger.usage_reject_count().unwrap(), 0);
}

#[test]
fn usage_fact_keeps_the_response_span_to_the_millisecond() {
    let (_dir, ledger) = ledger();
    let mut precise = candidate(Some("high"), "r1");
    precise.event.duration_ms = Some(734);
    precise.ts_end_ms = Some(1_700_000_000_834);
    ledger.record_usage_candidate(&precise).unwrap();
    let span: (i64, i64, i64) = ledger
        .conn
        .lock()
        .query_row(
            "SELECT ts_start_ms, ts_end_ms, duration_ms FROM usage_fact",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(span, (1_700_000_000_100, 1_700_000_000_834, 734));
}

#[test]
fn usage_audit_passes_clean_facts_and_names_each_violation() {
    let (_dir, ledger) = ledger();
    ledger
        .record_usage_candidate(&candidate(Some("high"), "r1"))
        .unwrap();
    let clean = ledger.usage_audit().unwrap();
    assert!(clean.passed && clean.facts == 1);

    let mut slow = candidate(Some("high"), "r2");
    slow.event.duration_ms = Some(audit::MAX_TURN_DURATION_MS as u64 + 1);
    ledger.record_usage_candidate(&slow).unwrap();
    ledger
        .conn
        .lock()
        .execute(
            "UPDATE usage_fact SET model = '' WHERE response_id = 'r1'",
            [],
        )
        .unwrap();
    let report = ledger.usage_audit().unwrap();
    assert!(!report.passed);
    let violations = |name: &str| {
        report
            .checks
            .iter()
            .find(|check| check.name == name)
            .unwrap()
            .violations
    };
    assert_eq!(violations("empty_required_fields"), 1);
    assert_eq!(violations("turn_duration_above_threshold"), 1);
    assert_eq!(violations("child_outside_parent_unit"), 0);
}

#[test]
fn usage_audit_fails_on_impossible_generation_speed() {
    let (_dir, ledger) = ledger();
    let mut fast = candidate(Some("high"), "fast");
    fast.event.tokens = Some(TokenCounts {
        input: 10,
        uncached_input: 8,
        output: 500,
    });
    fast.event.duration_ms = Some(40);
    ledger.record_usage_candidate(&fast).unwrap();
    let mut sane = candidate(Some("high"), "sane");
    sane.event.tokens = fast.event.tokens;
    sane.event.duration_ms = Some(20_000);
    ledger.record_usage_candidate(&sane).unwrap();
    let report = ledger.usage_audit().unwrap();
    let check = report
        .checks
        .iter()
        .find(|check| check.name == "impossible_generation_speed")
        .unwrap();
    assert!(!report.passed);
    assert_eq!(check.violations, 1);
    assert!(check.examples[0].starts_with("fast "));
}

#[test]
fn usage_audit_flags_a_fact_outside_its_unit_and_a_rejected_response_clears_on_fact() {
    let (_dir, ledger) = ledger();
    ledger
        .record_usage_candidate(&candidate(None, "r1"))
        .unwrap();
    assert_eq!(ledger.usage_reject_count().unwrap(), 1);
    ledger
        .record_usage_candidate(&candidate(Some("high"), "r1"))
        .unwrap();
    assert_eq!(ledger.usage_reject_count().unwrap(), 0);
    ledger
        .conn
        .lock()
        .execute("UPDATE unit SET plan_id = 'other'", [])
        .unwrap();
    let report = ledger.usage_audit().unwrap();
    assert!(!report.passed);
    assert_eq!(
        report
            .checks
            .iter()
            .find(|check| check.name == "child_outside_parent_unit")
            .unwrap()
            .violations,
        1
    );
}

#[test]
fn usage_fact_clean_history_sets_a_cutoff_writers_honor_and_is_once_only() {
    let (_dir, ledger) = ledger();
    ledger
        .record_usage_candidate(&candidate(Some("high"), "old"))
        .unwrap();
    let mut old_event = candidate(Some("high"), "old").event;
    old_event.dedup_key = Some("usage:old".into());
    ledger.insert(&old_event).unwrap();

    let cleaned = ledger.clean_history(1_800_000_000, None).unwrap();
    assert!(cleaned.cleaned_now);
    assert_eq!((cleaned.deleted_facts, cleaned.deleted_units), (1, 1));
    assert!(std::path::Path::new(cleaned.snapshot.as_deref().unwrap()).is_file());
    assert_eq!(ledger.usage_fact_count().unwrap(), 0);
    assert!(ledger.list_all().unwrap().is_empty());

    assert_eq!(
        ledger
            .record_usage_candidate(&candidate(Some("high"), "old"))
            .unwrap(),
        UsageWrite::BeforeCleanCutoff
    );
    ledger.insert(&old_event).unwrap();
    assert!(ledger.list_all().unwrap().is_empty());

    let mut fresh = candidate(Some("high"), "new");
    fresh.event.timestamp = 1_800_000_100;
    assert_eq!(
        ledger.record_usage_candidate(&fresh).unwrap(),
        UsageWrite::Fact
    );
    assert!(ledger.usage_audit().unwrap().passed);

    let again = ledger.clean_history(1_900_000_000, None).unwrap();
    assert!(!again.cleaned_now);
    assert_eq!(again.clean_started_at, 1_800_000_000);
    assert_eq!(ledger.usage_fact_count().unwrap(), 1);
}

#[test]
fn writer_and_audit_allow_missing_dimensions_for_known_providers() {
    use crate::agent::kpi_ledger::identity_missing as missing;
    use codeterm_plan::service_plan::state::analytics::BucketBound;

    let (_dir, ledger) = ledger();
    let mut unclassified = candidate(Some(missing::EFFORT_NOT_REPORTED), "s1");
    unclassified.event.model = Some(missing::MODEL_NOT_REPORTED.into());
    unclassified.event.role = Some(missing::NO_ROLE.into());
    assert_eq!(
        ledger.record_usage_candidate(&unclassified).unwrap(),
        UsageWrite::Fact
    );
    assert!(ledger.usage_audit().unwrap().passed);
    let buckets = [BucketBound {
        start: 1_700_000_000,
        end: 1_700_000_001,
        label: "fixture".into(),
    }];
    let aggregates = ledger.analytics_aggregates(&buckets).unwrap();
    let [usage] = aggregates.tokens.as_slice() else {
        panic!("expected one response group");
    };
    assert_eq!(usage.model, None);
    assert_eq!(usage.effort, None);
    assert_eq!(usage.role, None);

    ledger
        .record_usage_candidate(&candidate(Some("high"), "s1"))
        .unwrap();
    ledger.record_usage_candidate(&unclassified).unwrap();
    let aggregates = ledger.analytics_aggregates(&buckets).unwrap();
    let [usage] = aggregates.tokens.as_slice() else {
        panic!("expected one response group after enrichment");
    };
    assert_eq!(usage.model.as_deref(), Some("opus"));
    assert_eq!(usage.effort.as_deref(), Some("high"));
    assert_eq!(usage.role.as_deref(), Some("worker"));
    assert_eq!(usage.turns, 1);

    let mut provider = candidate(Some("high"), "s4");
    provider.event.provider = missing::PROVIDER_NOT_REPORTED.into();
    assert_eq!(
        ledger.record_usage_candidate(&provider).unwrap(),
        UsageWrite::Rejected("provider_not_reported")
    );
    assert_eq!(ledger.usage_fact_count().unwrap(), 1);

    ledger
        .conn
        .lock()
        .execute(
            "UPDATE usage_fact SET provider = ?1",
            [missing::PROVIDER_NOT_REPORTED],
        )
        .unwrap();
    let report = ledger.usage_audit().unwrap();
    assert!(!report.passed);
    assert_eq!(
        report
            .checks
            .iter()
            .find(|c| c.name == "identity_sentinel_stored")
            .unwrap()
            .violations,
        1
    );
}

fn fact_at(ledger: &KpiLedger, response: &str, ts_secs: u64) {
    let mut c = candidate(Some("high"), response);
    c.event.timestamp = ts_secs;
    ledger.record_usage_candidate(&c).unwrap();
}

#[test]
fn forward_re_cut_deletes_only_older_rows_and_moves_the_cutoff() {
    let (_dir, ledger) = ledger();
    fact_at(&ledger, "a", 1_700_000_000);
    fact_at(&ledger, "b", 1_700_000_500);
    fact_at(&ledger, "c", 1_700_001_000);
    ledger.clean_history(1_700_002_000, None).unwrap();
    assert_eq!(ledger.usage_fact_count().unwrap(), 0);
    fact_at(&ledger, "d", 1_700_002_100);
    fact_at(&ledger, "e", 1_700_002_900);

    let cut = ledger
        .clean_history(1_700_003_000, Some(1_700_002_500))
        .unwrap();
    assert!(cut.cleaned_now);
    assert_eq!(
        (cut.clean_started_at, cut.deleted_facts),
        (1_700_002_500, 1)
    );
    assert!(std::path::Path::new(cut.snapshot.as_deref().unwrap()).is_file());
    assert_eq!(ledger.usage_fact_count().unwrap(), 1);
    assert_eq!(ledger.clean_started_at().unwrap(), Some(1_700_002_500));
    assert_eq!(
        ledger
            .record_usage_candidate(&candidate(Some("high"), "d"))
            .unwrap(),
        UsageWrite::BeforeCleanCutoff
    );
}

#[test]
fn re_cut_refuses_backward_equal_and_future_cutoffs_without_changes() {
    let (_dir, ledger) = ledger();
    ledger.clean_history(1_800_000_000, None).unwrap();
    fact_at(&ledger, "a", 1_800_000_100);
    for since in [1_799_999_999, 1_800_000_000] {
        assert!(matches!(
            ledger.clean_history(1_800_000_500, Some(since)),
            Err(CleanHistoryError::Refused(_))
        ));
    }
    assert!(matches!(
        ledger.clean_history(1_800_000_500, Some(1_800_000_501)),
        Err(CleanHistoryError::Refused(_))
    ));
    assert_eq!(ledger.clean_started_at().unwrap(), Some(1_800_000_000));
    assert_eq!(ledger.usage_fact_count().unwrap(), 1);

    let again = ledger.clean_history(1_800_000_500, None).unwrap();
    assert!(!again.cleaned_now);
    assert_eq!(again.clean_started_at, 1_800_000_000);
    assert_eq!(ledger.usage_fact_count().unwrap(), 1);
}

#[test]
fn conflict_update_keeps_span_equal_to_duration() {
    let (_dir, ledger) = ledger();
    let mut first = candidate(Some("high"), "r1");
    first.event.duration_ms = Some(500);
    first.ts_end_ms = Some(1_700_000_000_600);
    ledger.record_usage_candidate(&first).unwrap();
    let mut grown = candidate(Some("high"), "r1");
    grown.event.duration_ms = Some(2_000);
    grown.ts_end_ms = Some(1_700_000_001_000);
    ledger.record_usage_candidate(&grown).unwrap();
    let mut shorter = candidate(Some("high"), "r1");
    shorter.event.duration_ms = Some(100);
    shorter.ts_end_ms = Some(1_700_000_000_900);
    ledger.record_usage_candidate(&shorter).unwrap();
    let span: (i64, i64, i64) = ledger
        .conn
        .lock()
        .query_row(
            "SELECT ts_start_ms, ts_end_ms, duration_ms FROM usage_fact",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(span, (1_699_999_999_000, 1_700_000_001_000, 2_000));
    assert!(ledger.usage_audit().unwrap().passed);

    ledger
        .conn
        .lock()
        .execute("UPDATE usage_fact SET ts_start_ms = ts_start_ms - 1", [])
        .unwrap();
    let report = ledger.usage_audit().unwrap();
    let broken = report
        .checks
        .iter()
        .find(|c| c.name == "span_differs_from_duration")
        .unwrap();
    assert_eq!(broken.violations, 1);
}

#[test]
fn transcript_parity_fails_per_session_until_each_response_has_a_fact_or_reject() {
    let (_dir, ledger) = ledger();
    let coverage = |responses: &[(&str, u64)]| {
        vec![TranscriptCoverage {
            provider: "fixture-provider".into(),
            session_id: "bound-session".into(),
            fact_session: "session".into(),
            responses: responses
                .iter()
                .map(|(id, ended)| (id.to_string(), *ended))
                .collect(),
        }]
    };
    let all = coverage(&[
        ("r1", 1_700_000_000),
        ("r2", 1_700_000_000),
        ("r3", 1_700_000_000),
    ]);
    let parity = |report: &UsageAuditReport| {
        report
            .checks
            .iter()
            .find(|check| check.name == "transcript_responses_unaccounted")
            .map(|check| (check.violations, check.examples.clone()))
            .unwrap()
    };

    let report = ledger.usage_audit_with(&all).unwrap();
    assert!(
        !report.passed,
        "no facts for a bound session fails the audit"
    );
    assert_eq!(
        parity(&report),
        (
            1,
            vec![
                "fixture-provider/bound-session: transcript=3 facts=0 rejects=0 missing=3"
                    .to_string()
            ]
        )
    );

    ledger
        .record_usage_candidate(&candidate(Some("high"), "r1"))
        .unwrap();
    ledger
        .record_usage_candidate(&candidate(None, "r2"))
        .unwrap();
    assert_eq!(
        parity(&ledger.usage_audit_with(&all).unwrap()).1,
        vec![
            "fixture-provider/bound-session: transcript=3 facts=1 rejects=1 missing=1".to_string()
        ]
    );

    ledger
        .record_usage_candidate(&candidate(Some("high"), "r3"))
        .unwrap();
    assert!(ledger.usage_audit_with(&all).unwrap().passed);

    ledger.clean_history(1_800_000_000, None).unwrap();
    let before_cutoff = coverage(&[("old", 1_700_000_000)]);
    assert!(
        ledger.usage_audit_with(&before_cutoff).unwrap().passed,
        "responses before the clean cutoff are out of range"
    );
}

#[test]
fn rebuild_replaces_a_long_stored_duration_with_the_short_rederived_span() {
    let (_dir, ledger) = ledger();
    let mut long = candidate(Some("high"), "rebuilt");
    long.event.duration_ms = Some(7_645_272);
    long.event.tokens = Some(TokenCounts {
        input: 100,
        uncached_input: 90,
        output: 40,
    });
    long.ts_end_ms = Some(1_700_000_000_000 + 7_645_272);
    ledger.record_usage_candidate(&long).unwrap();
    let mut short = long.clone();
    short.event.duration_ms = Some(1_200);
    short.event.tokens = Some(TokenCounts {
        input: 30,
        uncached_input: 20,
        output: 4,
    });
    short.ts_end_ms = Some(1_700_000_000_000 + 1_200);
    short.event.quota_weekly_pct = Some(12.5);
    ledger.record_rebuilt_usage_candidate(&short).unwrap();
    let replaced: (i64, i64, i64, i64, f64) = ledger
        .conn
        .lock()
        .query_row(
            "SELECT ts_start_ms, ts_end_ms, duration_ms, input_tokens, quota_weekly_pct
             FROM usage_fact WHERE response_id = 'rebuilt'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(
        replaced,
        (1_700_000_000_000, 1_700_000_001_200, 1_200, 30, 12.5)
    );
}

#[test]
fn clean_started_at_is_loaded_on_open_and_cached_without_per_row_sql() {
    let dir = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(dir.path()).unwrap();
    assert_eq!(ledger.clean_started_at().unwrap(), None);
    ledger.clean_history(1_800_000_000, None).unwrap();
    assert_eq!(ledger.clean_started_at().unwrap(), Some(1_800_000_000));
    drop(ledger);

    let reopened = KpiLedger::open(dir.path()).unwrap();
    assert_eq!(reopened.clean_started_at().unwrap(), Some(1_800_000_000));
    // Clearing the mark row behind the open handle proves writes check the atomic cache, not SQL.
    reopened
        .conn
        .lock()
        .execute(
            "DELETE FROM kpi_ledger_marks WHERE mark = 'clean_started_at'",
            [],
        )
        .unwrap();
    assert_eq!(
        reopened
            .record_usage_candidate(&candidate(Some("high"), "pre-cutoff"))
            .unwrap(),
        UsageWrite::BeforeCleanCutoff
    );
    let mut old_event = candidate(Some("high"), "pre-cutoff-event").event;
    old_event.kind = KpiEventKind::Send;
    old_event.tokens = None;
    reopened.insert(&old_event).unwrap();
    assert!(reopened.list_all().unwrap().is_empty());
}

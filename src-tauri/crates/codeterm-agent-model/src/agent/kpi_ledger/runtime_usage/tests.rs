use super::*;
use crate::agent::kpi_ledger::TokenCounts;

#[test]
fn session_accounting_authority_survives_reload_and_later_source_discovery() {
    let root = tempfile::tempdir().unwrap();
    {
        let ledger = KpiLedger::open(root.path()).unwrap();
        assert!(ledger
            .claim_usage_session_source(
                "fixture_provider",
                "modern",
                codeterm_plugin::token_usage::UsageAccounting::RuntimeTurn
            )
            .unwrap());
        assert!(ledger
            .claim_usage_session_source(
                "fixture_provider",
                "legacy",
                codeterm_plugin::token_usage::UsageAccounting::Transcript
            )
            .unwrap());
    }
    let ledger = KpiLedger::open(root.path()).unwrap();
    assert!(!ledger
        .claim_usage_session_source(
            "fixture_provider",
            "modern",
            codeterm_plugin::token_usage::UsageAccounting::Transcript
        )
        .unwrap());
    assert!(!ledger
        .claim_usage_session_source(
            "fixture_provider",
            "legacy",
            codeterm_plugin::token_usage::UsageAccounting::RuntimeTurn
        )
        .unwrap());
    assert!(ledger
        .claim_usage_session_source(
            "other",
            "modern",
            codeterm_plugin::token_usage::UsageAccounting::Transcript
        )
        .unwrap());
    assert!(ledger
        .claim_usage_session_source(
            "fixture_provider",
            "modern",
            codeterm_plugin::token_usage::UsageAccounting::RuntimeTurn
        )
        .unwrap());
}

#[test]
fn empty_old_scoped_cursor_cannot_claim_runtime_session_authority() {
    let root = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(root.path()).unwrap();
    let source = "legacy.db\u{1}exact-session";
    ledger
        .remember_usage_provider(source, "fixture_provider")
        .unwrap();
    ledger
        .insert_usage_batch(&[], source, super::super::UsageCursorState::default())
        .unwrap();
    assert!(ledger
        .claim_usage_session_source(
            "fixture_provider",
            "exact-session",
            codeterm_plugin::token_usage::UsageAccounting::RuntimeTurn
        )
        .unwrap());
    assert!(!ledger
        .claim_usage_session_source(
            "fixture_provider",
            "exact-session",
            codeterm_plugin::token_usage::UsageAccounting::Transcript
        )
        .unwrap());
}

fn usage(response: &str, input: u64) -> KpiEventInput {
    KpiEventInput {
        plan_id: Some("plan".into()),
        task_id: Some("task".into()),
        tab_id: "tab".into(),
        role: Some("Worker".into()),
        provider: "runtime".into(),
        model: None,
        timestamp: 123,
        kind: KpiEventKind::TokenUsage,
        bytes: input + 3,
        tokens: Some(TokenCounts {
            input,
            uncached_input: input,
            output: 3,
        }),
        dedup_key: Some(format!("usage:runtime:{response}")),
        workspace_id: Some("workspace".into()),
        tab_kind: None,
        team_id: None,
        effort: None,
        quota_weekly_pct: None,
        work_unit_id: None,
        // A span-less response must stay NULL through upsert and rebuild.
        duration_ms: None,
    }
}

#[test]
fn runtime_usage_archive_replay_restart_and_rebuild_are_idempotent() {
    let root = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(root.path()).unwrap();
    ledger
        .record_runtime_usage(&usage("response-a", 10))
        .unwrap();
    ledger
        .record_runtime_usage(&usage("response-a", 20))
        .unwrap();
    ledger
        .record_runtime_usage(&usage("response-a", 5))
        .unwrap();
    ledger
        .record_runtime_usage(&usage("response-b", 0))
        .unwrap();
    let expected = ledger.list_all().unwrap();
    assert_eq!(expected.len(), 2);
    assert_eq!(
        expected
            .iter()
            .map(|row| row.tokens.unwrap().input)
            .sum::<u64>(),
        20
    );
    drop(ledger);
    let ledger = KpiLedger::open(root.path()).unwrap();
    let rebuilt = ledger.rebuild_runtime_usage().unwrap();
    assert_eq!(rebuilt.responses, 2);
    assert!(rebuilt.plans.contains("plan"));
    ledger.rebuild_runtime_usage().unwrap();
    assert_eq!(ledger.list_all().unwrap(), expected);
    ledger
        .conn
        .lock()
        .execute("DELETE FROM kpi_events WHERE kind = 'token_usage'", [])
        .unwrap();
    ledger.rebuild_runtime_usage().unwrap();
    let recovered = ledger.list_all().unwrap();
    assert_eq!(recovered.len(), 2);
    assert_eq!(
        recovered
            .iter()
            .map(|row| row.tokens.unwrap().input)
            .sum::<u64>(),
        20
    );
    assert!(recovered
        .iter()
        .all(|row| row.task_id.as_deref() == Some("task")));
}

#[test]
fn runtime_usage_archive_refuses_unknown_usage_and_foreign_owners() {
    let root = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(root.path()).unwrap();
    let mut unknown = usage("unknown", 0);
    unknown.tokens = None;
    assert!(ledger.record_runtime_usage(&unknown).is_err());
    assert!(ledger.list_all().unwrap().is_empty());
    let mut zero = usage("zero", 0);
    zero.tokens = Some(TokenCounts {
        input: 0,
        uncached_input: 0,
        output: 0,
    });
    zero.bytes = 0;
    assert!(
        ledger.record_runtime_usage(&zero).is_err(),
        "token_usage without tokens is refused"
    );
    assert!(ledger.list_all().unwrap().is_empty());
    ledger.remember_usage_provider("source", "owner").unwrap();
    assert!(ledger.remember_usage_provider("source", "other").is_err());
    assert_eq!(
        ledger.usage_provider("source").unwrap().as_deref(),
        Some("owner")
    );
    assert_eq!(ledger.usage_provider("unseen").unwrap(), None);
}

#[test]
fn runtime_usage_persists_quota_duration_and_work_unit() {
    let root = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(root.path()).unwrap();
    let mut event = usage("quota-turn", 11);
    event.quota_weekly_pct = Some(42.5);
    event.duration_ms = Some(1500);
    event.work_unit_id = Some("task-wu".into());
    event.effort = Some("high".into());
    ledger.record_runtime_usage(&event).unwrap();
    let row = ledger.list_all().unwrap().into_iter().next().unwrap();
    assert_eq!(row.quota_weekly_pct, Some(42.5));
    assert_eq!(row.duration_ms, Some(1500));
    assert_eq!(row.work_unit_id.as_deref(), Some("task-wu"));
    assert_eq!(row.effort.as_deref(), Some("high"));
    assert!(row.tokens.is_some());
}

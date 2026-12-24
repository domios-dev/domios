use super::*;

fn ledger() -> (tempfile::TempDir, KpiLedger) {
    let dir = tempfile::tempdir().unwrap();
    let ledger = KpiLedger::open(dir.path()).unwrap();
    (dir, ledger)
}

fn identity(tab: &str, model: &str, ts: u64) -> KpiEventInput {
    KpiEventInput {
        plan_id: Some("plan".into()),
        task_id: None,
        tab_id: tab.into(),
        role: Some("Worker".into()),
        provider: "fixture-provider".into(),
        model: Some(model.into()),
        timestamp: ts,
        kind: KpiEventKind::Send,
        bytes: 1,
        tokens: None,
        dedup_key: None,
        workspace_id: Some("ws".into()),
        tab_kind: None,
        team_id: Some("team".into()),
        effort: Some("high".into()),
        quota_weekly_pct: None,
        work_unit_id: Some("unit".into()),
        duration_ms: None,
    }
}

fn binding(tab: &str, identity: Option<KpiEventInput>) -> UsageBinding {
    UsageBinding {
        source_key: "/logs/session.jsonl".into(),
        provider: "fixture-provider".into(),
        session_id: "session".into(),
        tab_id: tab.into(),
        identity,
    }
}

#[test]
fn live_binding_takes_a_source_over_and_history_never_replaces_it() {
    let (_dir, ledger) = ledger();
    ledger
        .register_usage_binding(&binding("tab-a", None))
        .unwrap();
    let live = Some(identity("tab-b", "opus", 1));
    ledger
        .register_usage_binding(&binding("tab-b", live.clone()))
        .unwrap();
    ledger
        .register_usage_binding(&binding("tab-c", None))
        .unwrap();

    let bindings = ledger.usage_bindings(None).unwrap();
    assert_eq!(bindings, vec![binding("tab-b", live)]);
    assert!(ledger.usage_bindings(Some("tab-a")).unwrap().is_empty());
}

#[test]
fn latest_tab_identity_skips_rows_without_a_reported_model() {
    let (_dir, ledger) = ledger();
    ledger.insert(&identity("tab", "haiku", 10)).unwrap();
    ledger
        .insert(&identity("tab", identity_missing::MODEL_NOT_REPORTED, 20))
        .unwrap();
    let found = ledger.latest_tab_identity("tab").unwrap().unwrap();
    assert_eq!(
        (found.model.as_deref(), found.kind),
        (Some("haiku"), KpiEventKind::TokenUsage)
    );
    assert!(ledger.latest_tab_identity("other").unwrap().is_none());
}

#[test]
fn a_ledger_newer_than_this_build_is_refused_by_name() {
    let dir = tempfile::tempdir().unwrap();
    drop(KpiLedger::open(dir.path()).unwrap());
    rusqlite::Connection::open(dir.path().join("kpi_ledger.db"))
        .unwrap()
        .execute_batch(&format!(
            "PRAGMA user_version = {};",
            super::super::CURRENT_KPI_SCHEMA_VERSION + 1
        ))
        .unwrap();
    let error = KpiLedger::open(dir.path()).err().unwrap();
    assert!(error.contains("newer than this build"), "{error}");
}

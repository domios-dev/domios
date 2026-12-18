use std::sync::Arc;

use codeterm_plan::service_plan::state::analytics::{
    BucketBound, TabCreatedKind, TokenAggregateRow, UnitSplit,
};
use rusqlite::{params, Connection};

use super::super::{
    owner_message_unit_id, owner_repeat_bounce_dedup_key, review_bounce_kpi_round,
    review_verdict_dedup_key, KpiEventInput, KpiEventKind, KpiLedger, TokenCounts, UsageCandidate,
    UsageWrite,
};

const DAY: u64 = 86_400;
const START: u64 = 1_788_220_800;

struct TempDb {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
}

impl std::ops::Deref for TempDb {
    type Target = std::path::Path;
    fn deref(&self) -> &std::path::Path {
        &self.path
    }
}

impl AsRef<std::path::Path> for TempDb {
    fn as_ref(&self) -> &std::path::Path {
        &self.path
    }
}

/// Declared before the ledger, so the directory is deleted after the SQLite handle closes.
fn temp_db() -> TempDb {
    let dir = tempfile::Builder::new()
        .prefix("kpi-analytics-test-")
        .tempdir()
        .unwrap();
    let path = dir.path().join("kpi_ledger.db");
    TempDb { _dir: dir, path }
}

fn buckets(count: u64) -> Vec<BucketBound> {
    (0..count)
        .map(|index| BucketBound {
            start: START + index * DAY,
            end: START + (index + 1) * DAY,
            label: format!("day-{index}"),
        })
        .collect()
}

fn token_event(
    timestamp: u64,
    workspace: Option<&str>,
    plan: Option<&str>,
    uncached: u64,
) -> KpiEventInput {
    KpiEventInput {
        plan_id: plan.map(str::to_string),
        task_id: None,
        tab_id: "tab-a".into(),
        role: None,
        provider: "prov-a".into(),
        model: Some("m1".into()),
        timestamp,
        kind: KpiEventKind::TokenUsage,
        bytes: uncached,
        tokens: Some(TokenCounts {
            input: uncached * 2,
            uncached_input: uncached,
            output: 1,
        }),
        dedup_key: Some(ulid::Ulid::new().to_string()),
        workspace_id: workspace.map(str::to_string),
        tab_kind: None,
        team_id: None,
        effort: None,
        quota_weekly_pct: None,
        work_unit_id: None,
        duration_ms: None,
    }
}

fn tab_event(timestamp: u64, workspace: Option<&str>, kind: TabCreatedKind) -> KpiEventInput {
    KpiEventInput {
        kind: KpiEventKind::TabCreated,
        tokens: None,
        bytes: 0,
        tab_kind: Some(kind),
        ..token_event(timestamp, workspace, None, 0)
    }
}

fn fact_event(workspace: &str, plan: &str, unit: &str, uncached: u64) -> KpiEventInput {
    KpiEventInput {
        role: Some("worker".into()),
        team_id: Some("team-1".into()),
        effort: Some("high".into()),
        work_unit_id: Some(unit.into()),
        duration_ms: Some(1_500),
        ..token_event(0, Some(workspace), Some(plan), uncached)
    }
}

/// Facts enter only through the validated writer, as in production.
fn write_fact(ledger: &KpiLedger, response: &str, ts_end_ms: u64, event: KpiEventInput) {
    let candidate = UsageCandidate {
        event: KpiEventInput {
            timestamp: ts_end_ms / 1000,
            ..event
        },
        session_id: Some("session-1".into()),
        response_id: Some(response.into()),
        ts_end_ms: Some(ts_end_ms),
    };
    assert_eq!(
        ledger.record_usage_candidate(&candidate).unwrap(),
        UsageWrite::Fact
    );
}

#[test]
fn analytics_host_aggregates_group_rows_by_bucket_and_scope() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let ms = |secs: u64| secs * 1000;
    write_fact(
        &ledger,
        "a",
        ms(START + 10),
        fact_event("ws-1", "pl-1", "u1", 5),
    );
    write_fact(
        &ledger,
        "b",
        ms(START + 20),
        fact_event("ws-1", "pl-1", "u1", 7),
    );
    write_fact(
        &ledger,
        "c",
        ms(START + DAY + 5),
        fact_event("ws-2", "pl-2", "u2", 3),
    );
    write_fact(
        &ledger,
        "d",
        ms(START + 2 * DAY),
        fact_event("ws-1", "pl-1", "u1", 900),
    );
    write_fact(
        &ledger,
        "e",
        ms(START) - 1,
        fact_event("ws-1", "pl-1", "u1", 900),
    );
    for event in [
        // kpi_events-only token rows no longer feed any volume.
        token_event(START + 15, Some("ws-1"), Some("pl-1"), 4_000),
        tab_event(START + 30, Some("ws-1"), TabCreatedKind::Agent),
        tab_event(START + DAY + 1, None, TabCreatedKind::Terminal),
        KpiEventInput {
            kind: KpiEventKind::Send,
            tokens: None,
            bytes: 64,
            ..token_event(START + 40, Some("ws-1"), None, 0)
        },
    ] {
        ledger.insert(&event).unwrap();
    }

    let aggregates = ledger.analytics_aggregates(&buckets(2)).unwrap();
    assert_eq!(
        aggregates.tokens.len(),
        2,
        "rows outside the range and kpi_events token rows stay out"
    );
    let first = aggregates
        .tokens
        .iter()
        .find(|row| row.bucket == 0)
        .unwrap();
    assert_eq!(first.turns, 2);
    assert_eq!(first.uncached_input_tokens, 12);
    assert_eq!(first.input_tokens, 24);
    assert_eq!(first.output_tokens, 2);
    assert_eq!(first.duration_ms, 3_000);
    assert_eq!(
        first.quota_stamped_turns, 0,
        "no stamp is never a zero stamp"
    );
    assert_eq!(first.workspace_id.as_deref(), Some("ws-1"));
    assert_eq!(first.plan_id.as_deref(), Some("pl-1"));
    assert_eq!(first.work_unit_id.as_deref(), Some("u1"));
    let second = aggregates
        .tokens
        .iter()
        .find(|row| row.bucket == 1)
        .unwrap();
    assert_eq!(second.workspace_id.as_deref(), Some("ws-2"));
    assert_eq!(second.uncached_input_tokens, 3);

    assert_eq!(aggregates.tabs.len(), 2);
    let agent = aggregates.tabs.iter().find(|row| row.bucket == 0).unwrap();
    assert_eq!(agent.tab_kind, TabCreatedKind::Agent);
    assert_eq!(agent.count, 1);
    assert!(aggregates.coverage.tabs_counted_since.is_some());
    drop(ledger);
}

#[test]
fn analytics_host_cache_rereads_only_after_a_new_row_commits() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    write_fact(
        &ledger,
        "a",
        (START + 10) * 1000,
        fact_event("ws-1", "pl-1", "u1", 5),
    );

    let first = ledger.analytics_aggregates(&buckets(2)).unwrap();
    let again = ledger.analytics_aggregates(&buckets(2)).unwrap();
    assert!(
        Arc::ptr_eq(&first, &again),
        "an unchanged ledger answers from the cache"
    );
    assert_eq!(ledger.analytics_reads(), 1);

    ledger.analytics_aggregates(&buckets(1)).unwrap();
    assert_eq!(
        ledger.analytics_reads(),
        2,
        "a different bucket set is its own read"
    );
    ledger.analytics_aggregates(&buckets(2)).unwrap();
    assert_eq!(ledger.analytics_reads(), 2, "both bucket sets stay cached");

    write_fact(
        &ledger,
        "b",
        (START + 20) * 1000,
        fact_event("ws-1", "pl-1", "u1", 7),
    );
    let fresh = ledger.analytics_aggregates(&buckets(2)).unwrap();
    assert_eq!(
        ledger.analytics_reads(),
        3,
        "a committed fact invalidates the cache"
    );
    assert_eq!(fresh.tokens[0].turns, 2);
    drop(ledger);
}

#[test]
fn analytics_host_refuses_a_range_past_its_row_bound() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    write_fact(
        &ledger,
        "a",
        (START + 1) * 1000,
        fact_event("ws-1", "pl-1", "u1", 1),
    );
    write_fact(
        &ledger,
        "b",
        (START + 2) * 1000,
        fact_event("ws-2", "pl-2", "u2", 1),
    );

    let refused = ledger.analytics_aggregates_within(&buckets(1), 1);
    assert!(refused.is_err(), "two grouped rows exceed a bound of one");
    let within = ledger.analytics_aggregates_within(&buckets(1), 2).unwrap();
    assert_eq!(within.tokens.len(), 2);
    drop(ledger);
}

#[test]
fn analytics_host_usage_rows_keep_each_effort_and_quota_stamp_apart() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let stamped = |effort: &str, quota| KpiEventInput {
        effort: Some(effort.into()),
        quota_weekly_pct: quota,
        ..fact_event("ws-1", "pl-1", "u1", 5)
    };
    write_fact(
        &ledger,
        "a",
        (START + 1) * 1000,
        stamped("high", Some(10.0)),
    );
    write_fact(&ledger, "b", (START + 2) * 1000, stamped("high", None));
    write_fact(&ledger, "c", (START + 3) * 1000, stamped("low", Some(30.0)));

    let rows = ledger
        .analytics_aggregates(&buckets(1))
        .unwrap()
        .tokens
        .clone();
    assert_eq!(
        rows.len(),
        2,
        "one unit under two efforts is two grouped rows"
    );
    let high = rows
        .iter()
        .find(|r| r.effort.as_deref() == Some("high"))
        .unwrap();
    assert_eq!(
        (high.turns, high.quota_stamped_turns, high.quota_pct_sum),
        (2, 1, 10.0)
    );
    let low = rows
        .iter()
        .find(|r| r.effort.as_deref() == Some("low"))
        .unwrap();
    assert_eq!(
        (low.turns, low.quota_stamped_turns, low.quota_pct_sum),
        (1, 1, 30.0)
    );
    drop(ledger);
}

#[test]
fn analytics_host_v4_migration_leaves_earlier_rows_unrecorded_without_backfill() {
    const OLD_TS: u64 = 1_700_000_000;
    let db = temp_db();
    std::fs::create_dir_all(db.parent().unwrap()).unwrap();
    {
        let conn = Connection::open(&db).unwrap();
        KpiLedger::create_v1_schema(&conn).unwrap();
        KpiLedger::add_v2_token_columns(&conn).unwrap();
        KpiLedger::add_v3_dedup_and_cursors(&conn).unwrap();
        conn.execute(
            "INSERT INTO kpi_events (schema_version, tab_id, provider, ts, kind, bytes,
                                     input_tokens, uncached_input_tokens, output_tokens)
             VALUES (3, 'tab-old', 'prov-a', ?1, 'token_usage', 11, 10, 4, 1)",
            params![OLD_TS as i64],
        )
        .unwrap();
    }

    let ledger = KpiLedger::open_at(&db).unwrap();
    let rows = ledger.list_all().unwrap();
    assert_eq!(rows.len(), 1, "the v3 row survives the v4 migration");
    assert_eq!(rows[0].workspace_id, None);
    assert_eq!(rows[0].tab_kind, None);

    let window = [BucketBound {
        start: OLD_TS - 10,
        end: OLD_TS + DAY,
        label: "old".into(),
    }];
    let aggregates = ledger.analytics_aggregates(&window).unwrap();
    assert!(
        aggregates.tokens.is_empty(),
        "a legacy kpi_events token row is not a usage fact"
    );
    let since = aggregates
        .coverage
        .workspace_recorded_since
        .expect("the migration stamps the workspace mark");
    assert!(
        since > OLD_TS,
        "the mark dates the upgrade, after the row it leaves alone"
    );
    assert!(aggregates.coverage.tabs_counted_since.is_some());
    assert!(
        aggregates.tabs.is_empty(),
        "no tab-created row is invented for history"
    );
    drop(ledger);
}

#[test]
fn analytics_host_tab_created_rows_stay_out_of_board_plan_aggregates() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    ledger
        .insert(&KpiEventInput {
            plan_id: Some("pl-1".into()),
            ..tab_event(START, Some("ws-1"), TabCreatedKind::Agent)
        })
        .unwrap();
    ledger
        .insert(&tab_event(START, None, TabCreatedKind::Terminal))
        .unwrap();
    ledger
        .insert(&KpiEventInput {
            kind: KpiEventKind::Send,
            tokens: None,
            bytes: 40,
            ..token_event(START, Some("ws-1"), Some("pl-1"), 0)
        })
        .unwrap();

    let plans = ledger.aggregate_by_plan().unwrap();
    assert_eq!(
        plans.len(),
        1,
        "a tab-created row never opens a plan bucket"
    );
    assert_eq!(plans[0].plan_id.as_deref(), Some("pl-1"));
    assert_eq!(plans[0].count, 1);
    assert_eq!(plans[0].total_bytes, 40);
    drop(ledger);
}

#[test]
fn compare_token_rows_group_by_task_tab_and_skip_untasked() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    ledger
        .insert(&KpiEventInput {
            task_id: Some("task_a".into()),
            tab_id: "tab-1".into(),
            role: Some("worker".into()),
            ..token_event(START + 10, Some("ws-1"), Some("pl-1"), 5)
        })
        .unwrap();
    ledger
        .insert(&KpiEventInput {
            task_id: Some("task_a".into()),
            tab_id: "tab-1".into(),
            role: Some("worker".into()),
            ..token_event(START + 20, Some("ws-1"), Some("pl-1"), 7)
        })
        .unwrap();
    ledger
        .insert(&KpiEventInput {
            task_id: Some("task_b".into()),
            tab_id: "tab-2".into(),
            role: Some("worker".into()),
            ..token_event(START + 30, Some("ws-1"), Some("pl-1"), 3)
        })
        .unwrap();
    ledger
        .insert(&token_event(START + 40, Some("ws-1"), Some("pl-1"), 90))
        .unwrap();

    let rows = ledger.compare_token_rows(START, START + DAY).unwrap();
    assert_eq!(rows.len(), 2);
    let task_a = rows
        .iter()
        .find(|row| row.task_id == "task_a")
        .expect("task_a row");
    assert_eq!(task_a.tab_id, "tab-1");
    assert_eq!(task_a.input_tokens, 24);
    assert_eq!(task_a.output_tokens, 2);
    assert_eq!(task_a.role.as_deref(), Some("worker"));
    let task_b = rows
        .iter()
        .find(|row| row.task_id == "task_b")
        .expect("task_b row");
    assert_eq!(task_b.input_tokens, 6);
    assert_eq!(task_b.output_tokens, 1);
    drop(ledger);
}

fn bounce_event(task_id: &str, role: &str, timestamp: u64, dedup_key: &str) -> KpiEventInput {
    KpiEventInput {
        plan_id: Some("pl_h8v6b8".into()),
        task_id: Some(task_id.into()),
        tab_id: "tab-orch".into(),
        role: Some(role.into()),
        provider: "grok".into(),
        model: Some("grok-4.5".into()),
        timestamp,
        kind: KpiEventKind::Bounce,
        bytes: 24,
        tokens: None,
        dedup_key: Some(dedup_key.into()),
        workspace_id: Some("ws-1".into()),
        tab_kind: None,
        team_id: None,
        effort: None,
        quota_weekly_pct: None,
        work_unit_id: None,
        duration_ms: None,
    }
}

#[test]
fn quality_minus_rows_count_without_message_text() {
    use crate::agent::kpi_ledger::{
        quality_minus_dedup_key, quality_minus_effort_from_dedup, quality_minus_reason_from_dedup,
    };
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let key = quality_minus_dedup_key("correction", Some("low"), "nonce-1");
    assert_eq!(
        quality_minus_reason_from_dedup(&key).as_deref(),
        Some("correction")
    );
    assert_eq!(
        quality_minus_effort_from_dedup(&key).as_deref(),
        Some("low")
    );
    ledger
        .insert(&KpiEventInput {
            plan_id: None,
            task_id: Some("task_x".into()),
            tab_id: "tab_worker".into(),
            role: Some("worker".into()),
            provider: "grok".into(),
            model: Some("grok-4.5".into()),
            timestamp: START + 5,
            kind: KpiEventKind::QualityMinus,
            bytes: 0,
            tokens: None,
            dedup_key: Some(key),
            workspace_id: None,
            tab_kind: None,
            team_id: None,
            effort: Some("low".into()),
            quota_weekly_pct: None,
            work_unit_id: Some("task_x".into()),
            duration_ms: None,
        })
        .unwrap();
    let rows = ledger.quality_minus_rows(START, START + DAY).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].reason, "correction");
    assert_eq!(rows[0].effort.as_deref(), Some("low"));
    assert_eq!(rows[0].model.as_deref(), Some("grok-4.5"));
    assert_eq!(rows[0].work_unit_id.as_deref(), Some("task_x"));
    // Reader selects identity columns only — no message/body field exists on the row.
    let encoded = format!("{:?}", rows[0]);
    assert!(!encoded.contains("fix this"));
    assert!(!encoded.contains("insult"));
    assert!(ledger
        .quality_minus_rows(START + DAY, START + 2 * DAY)
        .unwrap()
        .is_empty());
    drop(ledger);
}

#[test]
fn bounce_task_rows_surface_review_and_owner_repeat_bounces() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let review_key = review_verdict_dedup_key(
        "task_090flv",
        review_bounce_kpi_round(1),
        KpiEventKind::Bounce,
    );
    let owner_unit = owner_message_unit_id(42);
    let owner_key = owner_repeat_bounce_dedup_key(&owner_unit);

    ledger
        .insert(&bounce_event(
            "task_090flv",
            "Orchestrator",
            START + 10,
            &review_key,
        ))
        .unwrap();
    ledger
        .insert(&bounce_event(
            &owner_unit,
            "Orchestrator",
            START + 20,
            &owner_key,
        ))
        .unwrap();
    // Untasked bounce must not appear in bounce_task_rows.
    ledger
        .insert(&KpiEventInput {
            task_id: None,
            ..bounce_event("ignored", "Orchestrator", START + 30, "orphan:bounce")
        })
        .unwrap();

    let rows = ledger.bounce_task_rows(START, START + DAY).unwrap();
    assert_eq!(rows.len(), 2, "only tasked bounce rows surface");
    assert!(rows.iter().any(|row| row.task_id == "task_090flv"));
    assert!(rows.iter().any(|row| row.task_id == owner_unit));
    assert!(
        ledger
            .bounce_task_rows(START + DAY, START + 2 * DAY)
            .unwrap()
            .is_empty(),
        "empty window stays empty — no invented bounce evidence"
    );

    drop(ledger);
}

#[test]
fn owner_message_unit_from_full_ledger_row_retains_identity() {
    use crate::agent::kpi_ledger::identity_missing;
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    ledger
        .insert(&KpiEventInput {
            plan_id: Some("pl-full".into()),
            task_id: None,
            tab_id: "tab-orch".into(),
            role: Some("orchestrator".into()),
            provider: "grok".into(),
            model: Some("grok-4.5".into()),
            timestamp: START + 11,
            kind: KpiEventKind::Send,
            bytes: 32,
            tokens: None,
            dedup_key: Some("owner-full-1".into()),
            workspace_id: Some("ws-full".into()),
            tab_kind: None,
            team_id: Some("team-alpha".into()),
            effort: Some("high".into()),
            quota_weekly_pct: Some(12.5),
            work_unit_id: Some("wu-owner-1".into()),
            duration_ms: Some(4_000),
        })
        .unwrap();

    let units = ledger.owner_message_units(START, START + DAY).unwrap();
    assert_eq!(units.len(), 1);
    let unit = &units[0];
    assert_eq!(unit.workspace_id.as_deref(), Some("ws-full"));
    assert_eq!(unit.team_id.as_deref(), Some("team-alpha"));
    assert_eq!(unit.plan_id.as_deref(), Some("pl-full"));
    assert_eq!(unit.effort.as_deref(), Some("high"));
    assert_eq!(unit.work_unit_id.as_deref(), Some("wu-owner-1"));
    assert_ne!(unit.team_id.as_deref(), Some(identity_missing::NO_TEAM));
    drop(ledger);
}

#[test]
fn stored_unit_judgments_are_read_once_and_unjudged_units_stay_visible() {
    use codeterm_plan::service_plan::state::analytics::{JevUnitJudgment, TaskContinuity};
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    for (n, key) in ["a", "b"].into_iter().enumerate() {
        ledger
            .insert(&KpiEventInput {
                plan_id: None,
                task_id: None,
                tab_id: "tab-main".into(),
                role: Some("general_agent".into()),
                provider: "grok".into(),
                model: None,
                timestamp: START + n as u64,
                kind: KpiEventKind::Send,
                bytes: 1,
                tokens: None,
                dedup_key: Some(key.into()),
                workspace_id: None,
                tab_kind: None,
                team_id: None,
                effort: None,
                quota_weekly_pct: None,
                work_unit_id: None,
                duration_ms: None,
            })
            .unwrap();
    }
    let units = ledger.unjudged_owner_units(10).unwrap();
    assert_eq!(units.len(), 2);
    let judgment = JevUnitJudgment {
        bounce: Some(true),
        continuity: Some(TaskContinuity::New),
    };
    ledger
        .record_unit_judgment(&units[0].unit_id, Ok(judgment))
        .unwrap();
    ledger
        .record_unit_judgment(&units[0].unit_id, Err("later"))
        .unwrap();
    ledger
        .record_unit_judgment(&units[1].unit_id, Err("no confident answer"))
        .unwrap();
    assert!(ledger.unjudged_owner_units(10).unwrap().is_empty());
    let read = ledger.owner_message_units(START, START + DAY).unwrap();
    assert_eq!(read[0].jev_judgment, Some(judgment));
    assert_eq!(read[1].jev_judgment, None);
    assert_eq!(
        read[1].judgment_state.as_deref(),
        Some("no confident answer")
    );
    let counts = ledger.unit_judgment_counts(START, START + DAY).unwrap();
    assert_eq!((counts.total, counts.judged, counts.failed), (2, 1, 1));
    // A row from an older request version is not a judgment: it is judged once more.
    ledger
        .conn
        .lock()
        .execute("UPDATE kpi_unit_judgments SET request_version = 0", [])
        .unwrap();
    assert_eq!(ledger.unjudged_owner_units(10).unwrap().len(), 2);
    ledger
        .record_unit_judgment(&units[0].unit_id, Err("redone"))
        .unwrap();
    let counts = ledger.unit_judgment_counts(START, START + DAY).unwrap();
    assert_eq!((counts.total, counts.judged, counts.failed), (2, 0, 1));
    drop(ledger);
}

#[test]
fn owner_message_unit_from_main_like_row_keeps_workspace_and_explicit_no_team() {
    use crate::agent::kpi_ledger::identity_missing;
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    ledger
        .insert(&KpiEventInput {
            plan_id: None,
            task_id: None,
            tab_id: "tab-main".into(),
            role: Some("general_agent".into()),
            provider: "grok".into(),
            model: Some("grok-4.5".into()),
            timestamp: START + 21,
            kind: KpiEventKind::Send,
            bytes: 16,
            tokens: None,
            dedup_key: Some("owner-main-1".into()),
            workspace_id: Some("ws-main".into()),
            tab_kind: None,
            team_id: None,
            effort: None,
            quota_weekly_pct: None,
            work_unit_id: None,
            duration_ms: None,
        })
        .unwrap();

    let units = ledger.owner_message_units(START, START + DAY).unwrap();
    assert_eq!(units.len(), 1);
    let unit = &units[0];
    assert_eq!(unit.workspace_id.as_deref(), Some("ws-main"));
    assert_eq!(
        unit.team_id.as_deref(),
        Some(identity_missing::NO_TEAM),
        "Main missing team is the explicit no_team fact on the unit"
    );
    assert!(unit.team_id.is_some(), "team_id is present, never omitted");
    drop(ledger);
}

#[test]
fn analytics_selects_project_identity_envelope_columns() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    write_fact(
        &ledger,
        "r-env",
        START * 1000 + 5_000,
        KpiEventInput {
            role: Some("worker".into()),
            provider: "grok".into(),
            model: Some("grok-4.5".into()),
            team_id: Some("team-env".into()),
            effort: Some("low".into()),
            quota_weekly_pct: Some(8.0),
            ..fact_event("ws-env", "pl-env", "wu-env", 10)
        },
    );
    ledger
        .insert(&KpiEventInput {
            plan_id: Some("pl-env".into()),
            task_id: Some("task-env".into()),
            tab_id: "tab-env".into(),
            role: Some("Orchestrator".into()),
            provider: "grok".into(),
            model: Some("grok-4.5".into()),
            timestamp: START + 6,
            kind: KpiEventKind::Bounce,
            bytes: 0,
            tokens: None,
            dedup_key: Some("bounce-env-1".into()),
            workspace_id: Some("ws-env".into()),
            tab_kind: None,
            team_id: Some("team-env".into()),
            effort: Some("low".into()),
            quota_weekly_pct: Some(8.0),
            work_unit_id: Some("wu-env".into()),
            duration_ms: Some(900),
        })
        .unwrap();

    let aggregates = ledger.analytics_aggregates(&buckets(1)).unwrap();
    assert_eq!(aggregates.tokens.len(), 1);
    let token = &aggregates.tokens[0];
    assert_eq!(token.provider, "grok");
    assert_eq!(token.team_id.as_deref(), Some("team-env"));
    assert_eq!(token.effort.as_deref(), Some("low"));
    assert_eq!(token.work_unit_id.as_deref(), Some("wu-env"));
    assert_eq!(token.quota_stamped_turns, 1);
    assert_eq!(token.quota_pct_sum, 8.0);
    assert_eq!(token.duration_ms, 1_500);

    let bounces = ledger.bounce_task_rows(START, START + DAY).unwrap();
    assert_eq!(bounces.len(), 1);
    assert_eq!(bounces[0].team_id.as_deref(), Some("team-env"));
    assert_eq!(bounces[0].effort.as_deref(), Some("low"));
    assert_eq!(bounces[0].work_unit_id.as_deref(), Some("wu-env"));
    assert_eq!(bounces[0].quota_weekly_pct, Some(8.0));
    assert_eq!(bounces[0].duration_ms, Some(900));

    drop(ledger);
}

#[test]
fn jev_split_moves_later_facts_to_the_derived_unit_without_changing_totals() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    for (response, offset) in [("a", 1), ("b", 5), ("c", 9)] {
        write_fact(
            &ledger,
            response,
            (START + offset) * 1000,
            fact_event("ws-1", "pl-1", "u1", 5),
        );
    }
    let split = UnitSplit {
        tab_id: "tab-a".into(),
        parent_unit: "u1".into(),
        at_ms: (START + 4) * 1000,
        key: "u1#jev:owner:2".into(),
    };
    let plain = ledger.analytics_aggregates(&buckets(1)).unwrap();
    let split_rows = ledger
        .analytics_aggregates_split(&buckets(1), std::slice::from_ref(&split))
        .unwrap();
    let turns = |unit: &str| {
        split_rows
            .tokens
            .iter()
            .filter(|row| row.work_unit_id.as_deref() == Some(unit))
            .map(|row| row.turns)
            .sum::<u64>()
    };
    assert_eq!((turns("u1"), turns("u1#jev:owner:2")), (1, 2));
    let total = |rows: &[TokenAggregateRow]| rows.iter().map(|row| row.turns).sum::<u64>();
    assert_eq!(total(&split_rows.tokens), total(&plain.tokens));
}

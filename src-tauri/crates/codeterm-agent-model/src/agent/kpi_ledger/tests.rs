use super::*;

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
        .prefix("kpi-ledger-test-")
        .tempdir()
        .unwrap();
    let path = dir.path().join("kpi_ledger.db");
    TempDb { _dir: dir, path }
}

fn event(kind: KpiEventKind, plan_id: Option<&str>, tab_id: &str, bytes: u64) -> KpiEventInput {
    KpiEventInput {
        plan_id: plan_id.map(String::from),
        task_id: Some("task_1".into()),
        tab_id: tab_id.into(),
        role: Some("worker".into()),
        provider: "prov-a".into(),
        model: Some("model-default".into()),
        timestamp: 1_700_000_000,
        kind,
        bytes,
        tokens: None,
        dedup_key: None,
        workspace_id: None,
        tab_kind: None,
        team_id: None,
        effort: None,
        quota_weekly_pct: None,
        work_unit_id: None,
        duration_ms: None,
    }
}

#[test]
fn fresh_db_migrates_to_current_schema_version() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let conn = ledger.conn.lock();
    assert_eq!(
        KpiLedger::user_version(&conn).unwrap(),
        CURRENT_KPI_SCHEMA_VERSION
    );
    drop(conn);
}

#[test]
fn insert_and_list_round_trip_carries_schema_version() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 128))
        .unwrap();
    ledger
        .insert(&event(KpiEventKind::Report, Some("pl_1"), "tab-b", 512))
        .unwrap();

    let all = ledger.list_all().unwrap();
    assert_eq!(all.len(), 2, "append-only: both rows land, no upsert");
    for row in &all {
        assert_eq!(
            row.schema_version, CURRENT_KPI_SCHEMA_VERSION,
            "every row carries the current schema version"
        );
    }
    assert_eq!(all[0].kind, KpiEventKind::Send);
    assert_eq!(all[0].bytes, 128);
    assert_eq!(all[0].tab_id, "tab-a");
    assert_eq!(all[1].kind, KpiEventKind::Report);
    assert_eq!(all[1].bytes, 512);
}

#[test]
fn list_for_plan_scopes_and_excludes_unattributed() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 10))
        .unwrap();
    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_2"), "tab-b", 20))
        .unwrap();
    ledger
        .insert(&event(KpiEventKind::Send, None, "tab-c", 30))
        .unwrap();

    let pl1 = ledger.list_for_plan("pl_1").unwrap();
    assert_eq!(pl1.len(), 1);
    assert_eq!(pl1[0].tab_id, "tab-a");

    let pl2 = ledger.list_for_plan("pl_2").unwrap();
    assert_eq!(pl2.len(), 1);
    assert_eq!(pl2[0].tab_id, "tab-b");

    assert_eq!(ledger.list_for_plan("nobody").unwrap().len(), 0);
    assert_eq!(
        ledger.list_all().unwrap().len(),
        3,
        "unattributed row still stored"
    );
}

/// The exact fixture the task's own test plan calls for: an accepted lifecycle event
/// retried twice with the same dedup key, plus once with a distinct key, must land as
/// exactly two rows — a retried choke-point call is a no-op, a genuinely new event isn't.
#[test]
fn retried_events_with_the_same_dedup_key_collapse_to_one_row() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    let retried = KpiEventInput {
        dedup_key: Some("task_1:0:accept".into()),
        ..event(KpiEventKind::Accept, Some("pl_1"), "tab-a", 10)
    };
    ledger.insert(&retried).unwrap();
    ledger.insert(&retried).unwrap(); // simulated RPC retry — same round, same verdict

    let distinct = KpiEventInput {
        dedup_key: Some("task_2:0:bounce".into()),
        ..event(KpiEventKind::Bounce, Some("pl_1"), "tab-a", 20)
    };
    ledger.insert(&distinct).unwrap();

    let rows = ledger.list_all().unwrap();
    assert_eq!(
        rows.len(),
        2,
        "two retries of the same dedup key plus one distinct key is exactly two rows"
    );
    assert_eq!(rows[0].kind, KpiEventKind::Accept);
    assert_eq!(rows[0].dedup_key.as_deref(), Some("task_1:0:accept"));
    assert_eq!(rows[1].kind, KpiEventKind::Bounce);
}

#[test]
fn events_without_a_dedup_key_never_collide_with_each_other() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    for _ in 0..3 {
        ledger
            .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 5))
            .unwrap();
    }

    assert_eq!(
        ledger.list_all().unwrap().len(),
        3,
        "kinds that leave dedup_key=None insert unconditionally, same as before the column existed"
    );
}

#[test]
fn rows_survive_drop_and_reopen() {
    let db = temp_db();
    {
        let ledger = KpiLedger::open_at(&db).unwrap();
        ledger
            .insert(&event(KpiEventKind::Spawn, Some("pl_1"), "tab-a", 64))
            .unwrap();
    } // Connection dropped — simulates daemon restart.

    let reopened = KpiLedger::open_at(&db).unwrap();
    let rows = reopened.list_all().unwrap();
    assert_eq!(rows.len(), 1, "ledger rows persist across reopen");
    assert_eq!(rows[0].kind, KpiEventKind::Spawn);
}

#[test]
fn usage_cursor_round_trips_through_insert_usage_batch() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    assert_eq!(
        ledger.load_usage_cursor("/sessions/a.jsonl").unwrap(),
        None,
        "a never-ingested source has no watermark"
    );

    let first = UsageCursorState {
        offset: 4_096,
        cumulative: None,
        input_stamp_ms: None,
    };
    ledger
        .insert_usage_batch(
            &[KpiEventInput {
                dedup_key: Some("usage:response:msg_a:req_a".into()),
                ..event(KpiEventKind::TokenUsage, Some("pl_1"), "tab-a", 10)
            }],
            "/sessions/a.jsonl",
            first,
        )
        .unwrap();

    assert_eq!(
        ledger.load_usage_cursor("/sessions/a.jsonl").unwrap(),
        Some(first)
    );
    assert_eq!(ledger.list_all().unwrap().len(), 1);

    // A later pass over the same source updates the watermark in place, not a new row.
    let second = UsageCursorState {
        offset: 8_192,
        cumulative: Some(CumulativeUsage {
            input: 300,
            cached_input: 200,
            output: 20,
            total: 320,
        }),
        input_stamp_ms: Some(1_700_000_000_123),
    };
    ledger
        .insert_usage_batch(&[], "/sessions/a.jsonl", second)
        .unwrap();
    assert_eq!(
        ledger.load_usage_cursor("/sessions/a.jsonl").unwrap(),
        Some(second)
    );
}

#[test]
fn v1_ledger_migrates_to_v2_keeping_existing_rows() {
    let db = temp_db();
    {
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        let conn = Connection::open(&db).unwrap();
        KpiLedger::create_v1_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO kpi_events (schema_version, plan_id, tab_id, provider, ts, kind, bytes)
             VALUES (1, 'pl_1', 'tab-a', 'claude', 1700000000, 'send', 42)",
            [],
        )
        .unwrap();
        assert_eq!(KpiLedger::user_version(&conn).unwrap(), 1);
    }

    let ledger = KpiLedger::open_at(&db).unwrap();
    {
        let conn = ledger.conn.lock();
        assert_eq!(
            KpiLedger::user_version(&conn).unwrap(),
            CURRENT_KPI_SCHEMA_VERSION
        );
    }
    let rows = ledger.list_all().unwrap();
    assert_eq!(rows.len(), 1, "v1 row survives the v2 migration");
    assert_eq!(rows[0].bytes, 42);
    assert_eq!(rows[0].tokens, None, "pre-v2 rows have no token breakdown");

    ledger
        .insert(&KpiEventInput {
            tokens: Some(TokenCounts {
                input: 1000,
                uncached_input: 250,
                output: 40,
            }),
            dedup_key: Some("usage:response:msg_v2:req_v2".into()),
            ..event(KpiEventKind::TokenUsage, Some("pl_1"), "tab-a", 1040)
        })
        .unwrap();
    let rows = ledger.list_all().unwrap();
    assert_eq!(
        rows[1].tokens,
        Some(TokenCounts {
            input: 1000,
            uncached_input: 250,
            output: 40
        })
    );
}

#[test]
fn percentile_matches_textbook_nearest_rank_values() {
    let sorted: Vec<u64> = (1..=10).collect(); // [1..10]
    assert_eq!(percentile(&sorted, 50.0), 5, "ceil(0.50*10)=5th value");
    assert_eq!(percentile(&sorted, 95.0), 10, "ceil(0.95*10)=10th value");
    assert_eq!(percentile(&[], 50.0), 0, "empty input has no percentile");
    assert_eq!(
        percentile(&[42], 95.0),
        42,
        "single element is its own percentile"
    );
}

#[test]
fn aggregate_by_kind_counts_totals_and_percentiles() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    for bytes in [10, 20, 30, 40, 50] {
        ledger
            .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", bytes))
            .unwrap();
    }
    ledger
        .insert(&event(KpiEventKind::Report, Some("pl_1"), "tab-b", 999))
        .unwrap();

    let agg = ledger.aggregate_by_kind(None).unwrap();
    let send = agg.iter().find(|a| a.kind == KpiEventKind::Send).unwrap();
    assert_eq!(send.count, 5);
    assert_eq!(send.total_bytes, 150);
    assert_eq!(
        send.p50_bytes, 30,
        "ceil(0.5*5)=3rd smallest of [10,20,30,40,50]"
    );
    assert_eq!(send.p95_bytes, 50, "ceil(0.95*5)=5th smallest");

    let report = agg.iter().find(|a| a.kind == KpiEventKind::Report).unwrap();
    assert_eq!(report.count, 1);
    assert_eq!(report.total_bytes, 999);

    assert!(
        agg.iter().all(|a| a.kind != KpiEventKind::Bounce),
        "kinds with zero events are omitted, not zero-filled"
    );
}

#[test]
fn aggregate_by_kind_scopes_to_plan() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 100))
        .unwrap();
    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_2"), "tab-b", 200))
        .unwrap();

    let pl1_agg = ledger.aggregate_by_kind(Some("pl_1")).unwrap();
    assert_eq!(pl1_agg.len(), 1);
    assert_eq!(pl1_agg[0].total_bytes, 100);
}

#[test]
fn aggregate_by_plan_rolls_up_unattributed_to_none() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 10))
        .unwrap();
    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-b", 20))
        .unwrap();
    ledger
        .insert(&event(KpiEventKind::Send, None, "tab-c", 5))
        .unwrap();

    let agg = ledger.aggregate_by_plan().unwrap();
    let pl1 = agg
        .iter()
        .find(|a| a.plan_id.as_deref() == Some("pl_1"))
        .unwrap();
    assert_eq!(pl1.count, 2);
    assert_eq!(pl1.total_bytes, 30);

    let unattributed = agg.iter().find(|a| a.plan_id.is_none()).unwrap();
    assert_eq!(unattributed.count, 1);
    assert_eq!(unattributed.total_bytes, 5);
}

/// Config files written before `[kpi]` existed must keep loading, and an explicit
/// choice must survive the load/serialize round trip the config route performs.
#[test]
fn kpi_config_round_trips_without_losing_enabled() {
    use crate::config::schema::AppConfig;

    let legacy = r#"
[theme]
name = "dracula"

[font]
size = 16
"#;
    let loaded: AppConfig = toml::from_str(legacy).expect("a config with no [kpi] must still load");
    assert_eq!(loaded.theme.name, "dracula");
    assert!(
        loaded.kpi.enabled,
        "an absent section takes the default, it does not fail the load"
    );

    let opted_out: AppConfig = toml::from_str("[kpi]\nenabled = false\n").unwrap();
    assert!(!opted_out.kpi.enabled);
    let opted_in: AppConfig = toml::from_str("[kpi]\nenabled = true\n").unwrap();
    assert!(opted_in.kpi.enabled);

    for original in [opted_out, opted_in] {
        let expected = original.kpi.enabled;
        let toml_text = toml::to_string_pretty(&original).expect("config must serialize");
        let reloaded: AppConfig = toml::from_str(&toml_text).expect("config must reload");
        assert_eq!(
            reloaded.kpi.enabled, expected,
            "a write-back must not flip the stored choice"
        );

        let json = serde_json::to_value(&original).unwrap();
        assert_eq!(json["kpi"]["enabled"].as_bool(), Some(expected));
        let from_json: AppConfig = serde_json::from_value(json).unwrap();
        assert_eq!(from_json.kpi.enabled, expected);
    }
}

#[test]
fn aggregate_by_plan_counts_only_message_payloads_as_bytes() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 40))
        .unwrap();
    ledger
        .insert(&KpiEventInput {
            tokens: Some(TokenCounts {
                input: 146_534,
                uncached_input: 3_430,
                output: 5,
            }),
            dedup_key: Some("usage:response:msg_bytes:req_bytes".into()),
            ..event(KpiEventKind::TokenUsage, Some("pl_1"), "tab-a", 146_539)
        })
        .unwrap();

    let agg = ledger.aggregate_by_plan().unwrap();
    let pl1 = agg
        .iter()
        .find(|a| a.plan_id.as_deref() == Some("pl_1"))
        .unwrap();
    assert_eq!(pl1.count, 2);
    assert_eq!(pl1.turns, 1);
    assert_eq!(pl1.total_bytes, 40);
    assert_eq!(pl1.input_tokens, 146_534);
}

#[test]
fn output_tokens_for_tab_and_provider_model_rollup_cache_stay_exact() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    assert_eq!(ledger.output_tokens_for_tab("tab-a").unwrap(), None);
    assert!(ledger
        .aggregate_token_usage_by_provider_model()
        .unwrap()
        .is_empty());
    assert_eq!(ledger.provider_model_reads(), 1);

    // Non-token writes must not invalidate the cached provider/model spend read.
    ledger
        .insert(&event(KpiEventKind::Send, Some("pl_1"), "tab-a", 128))
        .unwrap();
    assert!(ledger
        .aggregate_token_usage_by_provider_model()
        .unwrap()
        .is_empty());
    assert_eq!(
        ledger.provider_model_reads(),
        1,
        "non-token writes keep provider/model cache warm"
    );

    let first = KpiEventInput {
        model: Some("model-a".into()),
        tokens: Some(TokenCounts {
            input: 1_000,
            uncached_input: 400,
            output: 120,
        }),
        dedup_key: Some("usage:resp-1".into()),
        ..event(KpiEventKind::TokenUsage, Some("pl_1"), "tab-a", 1_120)
    };
    ledger.insert(&first).unwrap();

    // Growing usage on the same dedup_key exercises the ON CONFLICT DO UPDATE trigger path.
    let updated = KpiEventInput {
        tokens: Some(TokenCounts {
            input: 1_500,
            uncached_input: 550,
            output: 200,
        }),
        ..first.clone()
    };
    ledger.insert(&updated).unwrap();

    // Separate None vs Some("") model buckets for the same provider.
    ledger
        .insert(&KpiEventInput {
            model: None,
            tokens: Some(TokenCounts {
                input: 300,
                uncached_input: 100,
                output: 50,
            }),
            dedup_key: Some("usage:resp-null".into()),
            ..event(KpiEventKind::TokenUsage, Some("pl_1"), "tab-a", 350)
        })
        .unwrap();
    ledger
        .insert(&KpiEventInput {
            model: Some(String::new()),
            tokens: Some(TokenCounts {
                input: 200,
                uncached_input: 80,
                output: 30,
            }),
            dedup_key: Some("usage:resp-empty".into()),
            ..event(KpiEventKind::TokenUsage, Some("pl_1"), "tab-b", 230)
        })
        .unwrap();

    assert_eq!(ledger.output_tokens_for_tab("tab-a").unwrap(), Some(250));
    assert_eq!(ledger.output_tokens_for_tab("tab-b").unwrap(), Some(30));
    assert_eq!(ledger.output_tokens_for_tab("tab-missing").unwrap(), None);

    let agg = ledger.aggregate_token_usage_by_provider_model().unwrap();
    assert_eq!(ledger.provider_model_reads(), 2);
    assert_eq!(agg.len(), 3);
    assert_eq!(
        agg[0],
        ProviderModelUsage {
            provider: "prov-a".into(),
            model: Some("model-a".into()),
            turns: 1,
            input_tokens: 1_500,
            uncached_input_tokens: 550,
            output_tokens: 200,
        }
    );
    assert_eq!(
        agg[1],
        ProviderModelUsage {
            provider: "prov-a".into(),
            model: None,
            turns: 1,
            input_tokens: 300,
            uncached_input_tokens: 100,
            output_tokens: 50,
        }
    );
    assert_eq!(
        agg[2],
        ProviderModelUsage {
            provider: "prov-a".into(),
            model: Some(String::new()),
            turns: 1,
            input_tokens: 200,
            uncached_input_tokens: 80,
            output_tokens: 30,
        }
    );

    // Repeat read hits cache without another SQLite read.
    assert_eq!(
        ledger.aggregate_token_usage_by_provider_model().unwrap(),
        agg
    );
    assert_eq!(ledger.provider_model_reads(), 2);

    // Reopening from disk preserves the trigger-maintained rollup table.
    drop(ledger);
    let reopened = KpiLedger::open_at(&db).unwrap();
    assert_eq!(
        reopened.aggregate_token_usage_by_provider_model().unwrap(),
        agg
    );
    assert_eq!(reopened.output_tokens_for_tab("tab-a").unwrap(), Some(250));
}

#[test]
fn review_bounce_dedup_key_uses_round_under_review() {
    assert_eq!(review_bounce_kpi_round(1), 0);
    assert_eq!(review_bounce_kpi_round(0), 0);
    assert_eq!(
        review_verdict_dedup_key(
            "task_090flv",
            review_bounce_kpi_round(1),
            KpiEventKind::Bounce
        ),
        "task_090flv:0:bounce"
    );
}

#[test]
fn owner_repeat_bounce_keys_match_overview_unit_id() {
    assert_eq!(owner_message_unit_id(2580), "owner:2580");
    assert_eq!(
        owner_repeat_bounce_dedup_key("owner:2580"),
        "owner:2580:bounce"
    );
}

#[test]
fn identity_envelope_columns_exist_after_v8_migration() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let conn = ledger.conn.lock();
    assert_eq!(
        KpiLedger::user_version(&conn).unwrap(),
        CURRENT_KPI_SCHEMA_VERSION
    );
    let mut stmt = conn.prepare("PRAGMA table_info(kpi_events)").unwrap();
    let names: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    for col in [
        "team_id",
        "effort",
        "quota_weekly_pct",
        "work_unit_id",
        "duration_ms",
    ] {
        assert!(
            names.iter().any(|n| n == col),
            "kpi_events missing column {col}"
        );
    }
    drop(stmt);
    drop(conn);
}

#[test]
fn insert_and_list_round_trip_preserves_identity_envelope() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    let input = KpiEventInput {
        team_id: Some(identity_missing::NO_TEAM.into()),
        effort: Some(identity_missing::EFFORT_NOT_REPORTED.into()),
        quota_weekly_pct: None,
        work_unit_id: Some("owner:42".into()),
        duration_ms: Some(1_250),
        workspace_id: Some(identity_missing::WORKSPACE_NOT_RECORDED.into()),
        plan_id: Some(identity_missing::NO_PLAN.into()),
        role: Some(identity_missing::NO_ROLE.into()),
        provider: identity_missing::PROVIDER_NOT_REPORTED.into(),
        model: Some(identity_missing::MODEL_NOT_REPORTED.into()),
        ..event(KpiEventKind::Send, Some("pl_env"), "tab-env", 64)
    };
    // Document the numeric-column unavailable reason (NULL, not a parallel enum).
    assert_eq!(identity_missing::QUOTA_UNAVAILABLE, "quota_unavailable");

    ledger.insert(&input).unwrap();
    let rows = ledger.list_all().unwrap();
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(row.team_id.as_deref(), Some(identity_missing::NO_TEAM));
    assert_eq!(
        row.effort.as_deref(),
        Some(identity_missing::EFFORT_NOT_REPORTED)
    );
    assert_eq!(row.quota_weekly_pct, None);
    assert_eq!(row.work_unit_id.as_deref(), Some("owner:42"));
    assert_eq!(row.duration_ms, Some(1_250));
    assert_eq!(
        row.workspace_id.as_deref(),
        Some(identity_missing::WORKSPACE_NOT_RECORDED)
    );
    assert_eq!(row.plan_id.as_deref(), Some(identity_missing::NO_PLAN));
    assert_eq!(row.role.as_deref(), Some(identity_missing::NO_ROLE));
    assert_eq!(row.provider, identity_missing::PROVIDER_NOT_REPORTED);
    assert_eq!(
        row.model.as_deref(),
        Some(identity_missing::MODEL_NOT_REPORTED)
    );
}

#[test]
fn token_usage_round_trip_preserves_quota_duration_and_work_unit() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();

    let input = KpiEventInput {
        tokens: Some(TokenCounts {
            input: 1_200,
            uncached_input: 800,
            output: 90,
        }),
        dedup_key: Some("usage:resp-envelope".into()),
        team_id: Some("team_fe2e4c2f".into()),
        effort: Some("low".into()),
        quota_weekly_pct: Some(37.5),
        work_unit_id: Some("task_pke0te".into()),
        duration_ms: Some(4_200),
        ..event(
            KpiEventKind::TokenUsage,
            Some("pl_h8v6b8"),
            "tab-worker",
            1_290,
        )
    };
    ledger.insert(&input).unwrap();

    let rows = ledger.list_all().unwrap();
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(row.kind, KpiEventKind::TokenUsage);
    assert_eq!(
        row.tokens,
        Some(TokenCounts {
            input: 1_200,
            uncached_input: 800,
            output: 90,
        })
    );
    assert_eq!(row.team_id.as_deref(), Some("team_fe2e4c2f"));
    assert_eq!(row.effort.as_deref(), Some("low"));
    assert_eq!(row.quota_weekly_pct, Some(37.5));
    assert_eq!(row.work_unit_id.as_deref(), Some("task_pke0te"));
    assert_eq!(row.duration_ms, Some(4_200));
}

#[test]
fn recorded_review_bounce_survives_reopen_with_task_id() {
    let db = temp_db();
    {
        let ledger = KpiLedger::open_at(&db).unwrap();
        let round = review_bounce_kpi_round(1);
        let mut bounce = event(KpiEventKind::Bounce, Some("pl_h8v6b8"), "tab-orch", 64);
        bounce.task_id = Some("task_090flv".into());
        bounce.role = Some("Orchestrator".into());
        bounce.dedup_key = Some(review_verdict_dedup_key(
            "task_090flv",
            round,
            KpiEventKind::Bounce,
        ));
        ledger.insert(&bounce).unwrap();
        ledger.insert(&bounce).unwrap();
    }

    let reopened = KpiLedger::open_at(&db).unwrap();
    let rows = reopened.list_all().unwrap();
    assert_eq!(rows.len(), 1, "retried bounce collapses on dedup_key");
    assert_eq!(rows[0].kind, KpiEventKind::Bounce);
    assert_eq!(rows[0].task_id.as_deref(), Some("task_090flv"));
    assert_eq!(rows[0].dedup_key.as_deref(), Some("task_090flv:0:bounce"));
}

#[test]
fn owner_repeat_bounce_writes_kind_bounce_without_jev() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let unit_id = owner_message_unit_id(99);
    let mut bounce = event(KpiEventKind::Bounce, Some("pl_h8v6b8"), "tab-orch", 32);
    bounce.task_id = Some(unit_id.clone());
    bounce.role = Some("Orchestrator".into());
    bounce.dedup_key = Some(owner_repeat_bounce_dedup_key(&unit_id));
    ledger.insert(&bounce).unwrap();
    ledger.insert(&bounce).unwrap();

    let rows = ledger.list_all().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].kind, KpiEventKind::Bounce);
    assert_eq!(rows[0].task_id.as_deref(), Some("owner:99"));
    assert_eq!(rows[0].dedup_key.as_deref(), Some("owner:99:bounce"));
    // Absence of a bounce row is simply empty — writers never invent a 0% rate.
    assert!(
        ledger
            .list_all()
            .unwrap()
            .iter()
            .filter(|row| row.kind == KpiEventKind::Bounce)
            .count()
            == 1
    );
}

#[test]
fn prune_unread_events_deletes_only_old_unattributed_coordination_rows() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let now = 1_800_000_000u64;
    let old_ts = now - KpiLedger::UNREAD_COORDINATION_RETENTION_SECS - 3_600;
    let recent_ts = now - 5 * 86_400;

    let mut old_unattributed_send = event(KpiEventKind::Send, None, "tab-old-send", 120);
    old_unattributed_send.timestamp = old_ts;
    let mut old_unattributed_report = event(KpiEventKind::Report, None, "tab-old-rep", 80);
    old_unattributed_report.timestamp = old_ts;
    let mut recent_unattributed_send = event(KpiEventKind::Send, None, "tab-recent-send", 90);
    recent_unattributed_send.timestamp = recent_ts;
    let mut old_plan_send = event(KpiEventKind::Send, Some("pl_keep"), "tab-plan-send", 200);
    old_plan_send.timestamp = old_ts;
    let old_token_usage = KpiEventInput {
        plan_id: None,
        task_id: None,
        tab_id: "tab-tok".into(),
        role: None,
        provider: "prov-a".into(),
        model: Some("model-x".into()),
        timestamp: old_ts,
        kind: KpiEventKind::TokenUsage,
        bytes: 150,
        tokens: Some(TokenCounts {
            input: 100,
            uncached_input: 40,
            output: 50,
        }),
        dedup_key: Some("resp-old-1".into()),
        workspace_id: None,
        tab_kind: None,
        team_id: None,
        effort: None,
        quota_weekly_pct: None,
        work_unit_id: None,
        duration_ms: None,
    };
    let old_tab_created = KpiEventInput {
        plan_id: None,
        task_id: None,
        tab_id: "tab-created".into(),
        role: None,
        provider: String::new(),
        model: None,
        timestamp: old_ts,
        kind: KpiEventKind::TabCreated,
        bytes: 0,
        tokens: None,
        dedup_key: None,
        workspace_id: Some("ws-1".into()),
        tab_kind: Some(TabCreatedKind::Agent),
        team_id: None,
        effort: None,
        quota_weekly_pct: None,
        work_unit_id: None,
        duration_ms: None,
    };

    ledger
        .insert_many(&[
            old_unattributed_send,
            old_unattributed_report,
            recent_unattributed_send,
            old_plan_send,
            old_token_usage,
            old_tab_created,
        ])
        .unwrap();

    let deleted = ledger.prune_unread_events(now, 100).unwrap();
    assert_eq!(deleted, 2);
    assert_eq!(ledger.prune_unread_events(now, 100).unwrap(), 0);

    let remaining = ledger.list_all().unwrap();
    let remaining_tabs: Vec<&str> = remaining.iter().map(|row| row.tab_id.as_str()).collect();
    assert_eq!(
        remaining_tabs,
        vec!["tab-plan-send", "tab-tok", "tab-created", "tab-recent-send"]
    );
    assert_eq!(
        ledger
            .aggregate_for_plan("pl_keep")
            .unwrap()
            .unwrap()
            .total_bytes,
        200
    );
    assert_eq!(ledger.output_tokens_for_tab("tab-tok").unwrap(), Some(50));
    assert_eq!(
        ledger
            .aggregate_token_usage_by_provider_model()
            .unwrap()
            .len(),
        1
    );

    cleanup(&db);
}

#[test]
fn prune_unread_events_bounds_no_plan_coordination_while_preserving_quality_and_owner_sends() {
    let db = temp_db();
    let ledger = KpiLedger::open_at(&db).unwrap();
    let now = 1_800_000_000u64;
    let old_ts = now - KpiLedger::UNREAD_COORDINATION_RETENTION_SECS - 3_600;
    let no_plan = Some(identity_missing::NO_PLAN);

    let row = |kind: KpiEventKind,
               plan: Option<&str>,
               tab: &str,
               role: Option<&str>,
               task_id: Option<&str>| {
        let mut ev = event(kind, plan, tab, 32);
        ev.timestamp = old_ts;
        ev.role = role.map(str::to_string);
        ev.task_id = task_id.map(str::to_string);
        ev
    };

    let rows = vec![
        row(
            KpiEventKind::Report,
            no_plan,
            "no-plan-report",
            Some("worker"),
            None,
        ),
        row(
            KpiEventKind::Spawn,
            no_plan,
            "no-plan-spawn",
            Some("orchestrator"),
            None,
        ),
        row(
            KpiEventKind::Send,
            no_plan,
            "no-plan-worker-send",
            Some("worker"),
            None,
        ),
        row(
            KpiEventKind::Send,
            no_plan,
            "no-plan-main-send",
            Some("general_agent"),
            None,
        ),
        row(
            KpiEventKind::Send,
            no_plan,
            "no-plan-orch-send",
            Some("Orchestrator"),
            None,
        ),
        row(
            KpiEventKind::QualityMinus,
            no_plan,
            "no-plan-qm",
            Some("general_agent"),
            None,
        ),
        row(KpiEventKind::QualityMinus, None, "null-plan-qm", None, None),
        row(
            KpiEventKind::Bounce,
            no_plan,
            "no-plan-task-bounce",
            Some("worker"),
            Some("task_1"),
        ),
        row(
            KpiEventKind::Bounce,
            no_plan,
            "no-plan-loose-bounce",
            Some("worker"),
            None,
        ),
        row(
            KpiEventKind::Report,
            Some("pl_real"),
            "real-plan-report",
            Some("worker"),
            None,
        ),
    ];
    ledger.insert_many(&rows).unwrap();

    let count_by_kind = |entries: &[KpiEventRecord]| {
        let mut counts = std::collections::BTreeMap::<&'static str, usize>::new();
        for entry in entries {
            *counts.entry(entry.kind.label()).or_default() += 1;
        }
        counts
    };

    let before = count_by_kind(&ledger.list_all().unwrap());
    assert_eq!(before.get("report"), Some(&2));
    assert_eq!(before.get("spawn"), Some(&1));
    assert_eq!(before.get("send"), Some(&3));
    assert_eq!(before.get("quality_minus"), Some(&2));
    assert_eq!(before.get("bounce"), Some(&2));

    let deleted = ledger.prune_unread_events(now, 100).unwrap();
    assert_eq!(deleted, 4);

    let remaining = ledger.list_all().unwrap();
    let after = count_by_kind(&remaining);
    assert_eq!(after.get("report"), Some(&1));
    assert_eq!(after.get("spawn"), None);
    assert_eq!(after.get("send"), Some(&2));
    assert_eq!(after.get("quality_minus"), Some(&2));
    assert_eq!(after.get("bounce"), Some(&1));

    let remaining_tabs: Vec<&str> = remaining.iter().map(|r| r.tab_id.as_str()).collect();
    assert_eq!(
        remaining_tabs,
        vec![
            "no-plan-main-send",
            "no-plan-orch-send",
            "no-plan-qm",
            "null-plan-qm",
            "no-plan-task-bounce",
            "real-plan-report",
        ]
    );

    assert_eq!(ledger.last_read_at(), 0);
    let _ = ledger.quality_minus_rows(0, now).unwrap();
    assert!(ledger.last_read_at() > 0);

    cleanup(&db);
}

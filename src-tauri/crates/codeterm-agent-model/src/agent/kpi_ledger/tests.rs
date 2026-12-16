use super::*;

fn temp_db() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "kpi-ledger-test-{}/kpi_ledger.db",
        ulid::Ulid::new()
    ))
}

fn cleanup(db: &std::path::Path) {
    std::fs::remove_dir_all(db.parent().unwrap()).ok();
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
    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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
    };
    ledger
        .insert_usage_batch(&[], "/sessions/a.jsonl", second)
        .unwrap();
    assert_eq!(
        ledger.load_usage_cursor("/sessions/a.jsonl").unwrap(),
        Some(second)
    );

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

    cleanup(&db);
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

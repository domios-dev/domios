use super::*;

fn make_snapshot(ms: i64) -> UsageSample {
    let mut s = UsageSample::empty("claude", "raw", ms);
    s.session_pct = Some(42.0);
    s.weekly_pct = Some(10.0);
    s
}

fn guarded_snapshot(
    ms: i64,
    session_pct: f32,
    weekly_pct: f32,
    session_reset: i64,
    weekly_reset: i64,
) -> UsageSample {
    let mut s = UsageSample::empty("codex", "OpenAI Codex\nraw usage screen", ms);
    s.session_pct = Some(session_pct);
    s.weekly_pct = Some(weekly_pct);
    s.session_resets_at_ms = Some(session_reset);
    s.weekly_resets_at_ms = Some(weekly_reset);
    s
}

fn failed_rows(store: &UsageStore, provider: &str) -> Vec<UsageSnapshotRow> {
    store.with_conn(|conn| {
        let sql = format!("{SELECT_HEADER} WHERE provider = ?1 AND parsed_ok = 0 ORDER BY id DESC");
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt.query_map([provider], row_to_header).unwrap();
        rows.collect::<Result<Vec<_>, _>>().unwrap()
    })
}

#[test]
fn add_missing_columns_migrates_pre_spend_db() {
    // Pre-spend schema: original columns only, no spend_* yet.
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE usage_snapshots (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           provider TEXT NOT NULL, account_id TEXT,
           captured_at INTEGER NOT NULL, parsed_ok INTEGER NOT NULL,
           session_pct REAL, session_resets_at INTEGER,
           weekly_pct REAL, weekly_resets_at INTEGER);",
    )
    .unwrap();
    assert!(!table_columns(&conn).unwrap().contains("spend_cents"));

    add_missing_columns(&conn).unwrap();
    let cols = table_columns(&conn).unwrap();
    assert!(cols.contains("spend_cents"), "spend_cents added");
    assert!(
        cols.contains("spend_limit_cents"),
        "spend_limit_cents added"
    );
    assert!(
        cols.contains("spend_remaining_cents"),
        "spend_remaining_cents added"
    );
    assert!(cols.contains("spend_resets_at"), "spend_resets_at added");
    assert!(cols.contains("raw_excerpt"), "raw_excerpt added");
    assert!(cols.contains("debug_json"), "debug_json added");

    // Idempotent: a second pass on an already-migrated DB is a no-op.
    add_missing_columns(&conn).unwrap();
}

#[test]
fn insert_select_roundtrip() {
    let store = UsageStore::open_in_memory().unwrap();
    let snap = make_snapshot(1_000_000_000_000);
    let id = store.insert_snapshot(&snap).unwrap();
    assert!(id > 0);
    let got = store.get_latest("claude", None).unwrap().unwrap();
    assert_eq!(got.id, id);
    assert_eq!(got.session_pct, Some(42.0));
    assert_eq!(got.weekly_pct, Some(10.0));
}

#[test]
fn history_returns_newest_first() {
    let store = UsageStore::open_in_memory().unwrap();
    for ms in [1_000_000_000_000_i64, 1_000_000_500_000, 1_000_001_000_000] {
        store.insert_snapshot(&make_snapshot(ms)).unwrap();
    }
    let hist = store.get_history("claude", 0, 10, None).unwrap();
    assert_eq!(hist.len(), 3);
    assert!(hist[0].captured_at > hist[1].captured_at);
    assert!(hist[1].captured_at > hist[2].captured_at);
}

#[test]
fn daily_rollup_arithmetic_on_three_days() {
    let store = UsageStore::open_in_memory().unwrap();
    let day_a = 1_700_000_000_000_i64;
    let day_b = day_a + 86_400_000;
    let day_c = day_a + 2 * 86_400_000;
    let mut snaps = Vec::new();
    for &ms in &[day_a, day_a + 1000, day_b, day_c, day_c + 5000] {
        snaps.push(make_snapshot(ms));
    }
    snaps[0].session_pct = Some(20.0);
    snaps[1].session_pct = Some(40.0);
    snaps[2].session_pct = Some(50.0);
    snaps[3].session_pct = Some(10.0);
    snaps[4].session_pct = Some(70.0);
    for s in &snaps {
        store.insert_snapshot(s).unwrap();
    }
    let roll = store.get_daily_rollup("claude", 0, None).unwrap();
    assert_eq!(roll.len(), 3, "three distinct days");
    let day0 = &roll[0];
    assert_eq!(day0.avg_session_pct, Some(30.0), "avg of 20+40");
    assert_eq!(day0.max_session_pct, Some(40.0));
    let day2 = &roll[2];
    assert_eq!(day2.max_session_pct, Some(70.0));
}

#[test]
fn get_latest_skips_parse_failures() {
    let store = UsageStore::open_in_memory().unwrap();
    let good = make_snapshot(1_000_000_000_000);
    store.insert_snapshot(&good).unwrap();
    store
        .insert_failure("claude", None, Some("raw"), "regex panic", Some("/usage"))
        .unwrap();
    let latest = store.get_latest("claude", None).unwrap().unwrap();
    assert!(latest.parsed_ok, "get_latest must skip failed snapshots");
    assert_eq!(latest.session_pct, Some(42.0));
    let hist = store.get_history("claude", 0, 10, None).unwrap();
    assert_eq!(hist.len(), 1, "history contains only the good reading");
    let hist = failed_rows(&store, &good.provider);
    assert_eq!(
        hist[0].failure_reason.as_deref(),
        Some("PARSE_ERROR: regex panic")
    );
    assert_eq!(hist[0].probe_command.as_deref(), Some("/usage"));
    assert_eq!(hist[0].raw_excerpt.as_deref(), Some("raw"));
    assert!(hist[0]
        .debug_json
        .as_deref()
        .unwrap_or("")
        .contains("regex panic"));
}

#[test]
fn codex_zero_zero_with_backward_resets_is_rejected() {
    let store = UsageStore::open_in_memory().unwrap();
    let prev = guarded_snapshot(
        1_783_601_000_000,
        6.0,
        9.0,
        1_783_609_680_000,
        1_784_139_960_000,
    );
    store.insert_snapshot(&prev).unwrap();

    let bad = guarded_snapshot(
        1_783_601_095_000,
        0.0,
        0.0,
        1_783_608_240_000,
        1_784_132_760_000,
    );
    store.insert_snapshot(&bad).unwrap();

    let latest = store.get_latest("codex", None).unwrap().unwrap();
    assert_eq!(latest.session_pct, Some(6.0));
    let hist = failed_rows(&store, "codex");
    assert!(!hist[0].parsed_ok);
    assert_eq!(hist[0].session_pct, Some(0.0));
    assert_eq!(hist[0].weekly_pct, Some(0.0));
    assert!(hist[0]
        .failure_reason
        .as_deref()
        .unwrap_or("")
        .contains("0%/0%"));
    assert!(hist[0]
        .raw_excerpt
        .as_deref()
        .unwrap_or("")
        .contains("OpenAI Codex"));
}

#[test]
fn codex_hundred_hundred_with_identical_resets_is_rejected() {
    let store = UsageStore::open_in_memory().unwrap();
    let prev = guarded_snapshot(
        1_783_601_000_000,
        6.0,
        9.0,
        1_783_609_680_000,
        1_784_139_960_000,
    );
    store.insert_snapshot(&prev).unwrap();

    let bad = guarded_snapshot(
        1_783_601_095_000,
        100.0,
        100.0,
        1_783_700_000_000,
        1_783_700_000_000,
    );
    store.insert_snapshot(&bad).unwrap();

    let hist = failed_rows(&store, "codex");
    assert!(!hist[0].parsed_ok);
    assert!(hist[0]
        .failure_reason
        .as_deref()
        .unwrap_or("")
        .contains("100%/100%"));
}

/// The failure mode that cost a day: the gauge kept rendering its last good
/// reading and nothing anywhere said why it had stopped moving. The newest
/// failure now rides on the row the panel already draws.
#[test]
fn a_frozen_reading_carries_the_failure_that_froze_it() {
    let store = UsageStore::open_in_memory().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    store
        .insert_snapshot(&guarded_snapshot(now - 86_400_000, 12.0, 7.0, 0, 0))
        .unwrap();
    store
        .insert_failure_kind(
            "codex",
            None,
            None,
            UsageFailureKind::CapabilityDenied,
            "plugin denied readFile",
            None,
        )
        .unwrap();

    let row = store
        .get_latest_with_stale_reason("codex", None)
        .unwrap()
        .expect("the last good reading is still what the panel renders");
    assert!(row.parsed_ok, "the rendered row is still the good reading");
    assert_eq!(row.weekly_pct, Some(7.0));
    let reason = row
        .failure_reason
        .as_deref()
        .expect("staleness must name its cause");
    assert!(
        reason.starts_with(UsageFailureKind::CapabilityDenied.as_str()),
        "the cause is carried as the kind constant, got {reason}"
    );
}

#[test]
fn an_account_with_only_failed_reads_surfaces_its_failure() {
    let store = UsageStore::open_in_memory().unwrap();
    store
        .insert_failure_kind(
            "fixture",
            Some("profile:only-failed"),
            None,
            UsageFailureKind::FetchError,
            "opaque cause",
            None,
        )
        .unwrap();

    assert!(store
        .get_latest_with_stale_reason("fixture", Some("profile:only-failed"))
        .unwrap()
        .is_none());
    let row = store
        .get_latest_or_failure("fixture", Some("profile:only-failed"))
        .unwrap()
        .expect("a failed read is what the account has to show");
    assert!(!row.parsed_ok);
    assert!(row.failure_reason.unwrap().ends_with("opaque cause"));
    assert!(store
        .get_latest_or_failure("fixture", Some("profile:unread"))
        .unwrap()
        .is_none());
}

#[test]
fn a_kept_reading_outranks_a_newer_failure_and_carries_its_cause() {
    let store = UsageStore::open_in_memory().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    let kept = guarded_snapshot(now - 86_400_000, 12.0, 7.0, 0, 0);
    store.insert_snapshot(&kept).unwrap();
    store
        .insert_failure_kind(
            &kept.provider,
            None,
            None,
            UsageFailureKind::FetchError,
            "opaque cause",
            None,
        )
        .unwrap();

    let row = store
        .get_latest_or_failure(&kept.provider, None)
        .unwrap()
        .unwrap();
    assert!(row.parsed_ok);
    assert!(row.failure_reason.unwrap().ends_with("opaque cause"));
}

#[test]
fn a_reading_newer_than_the_last_failure_is_not_marked_stale() {
    let store = UsageStore::open_in_memory().unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    store
        .insert_failure_kind(
            "codex",
            None,
            None,
            UsageFailureKind::CapabilityDenied,
            "plugin denied readFile",
            None,
        )
        .unwrap();
    store.with_conn(|conn| {
        conn.execute("UPDATE usage_snapshots SET captured_at = ?1", [now - 1000])
            .unwrap();
    });
    store
        .insert_snapshot(&guarded_snapshot(now, 12.0, 7.0, 0, 0))
        .unwrap();

    let row = store
        .get_latest_with_stale_reason("codex", None)
        .unwrap()
        .unwrap();
    assert_eq!(
        row.failure_reason, None,
        "a recovered probe must not keep flagging a cause that has passed"
    );
}

#[test]
fn codex_zero_after_supported_reset_is_accepted() {
    let store = UsageStore::open_in_memory().unwrap();
    let prev = guarded_snapshot(
        1_783_601_000_000,
        98.0,
        9.0,
        1_783_609_680_000,
        1_784_139_960_000,
    );
    store.insert_snapshot(&prev).unwrap();

    let reset = guarded_snapshot(
        1_783_610_000_000,
        0.0,
        9.0,
        1_783_628_000_000,
        1_784_139_960_000,
    );
    store.insert_snapshot(&reset).unwrap();

    let latest = store.get_latest("codex", None).unwrap().unwrap();
    assert!(latest.parsed_ok);
    assert_eq!(latest.session_pct, Some(0.0));
    assert_eq!(latest.weekly_pct, Some(9.0));
}

#[test]
fn codex_exhaustion_with_distinct_resets_is_accepted() {
    let store = UsageStore::open_in_memory().unwrap();
    let prev = guarded_snapshot(
        1_783_601_000_000,
        98.0,
        99.0,
        1_783_609_680_000,
        1_784_139_960_000,
    );
    store.insert_snapshot(&prev).unwrap();

    let full = guarded_snapshot(
        1_783_601_095_000,
        100.0,
        100.0,
        1_783_609_680_000,
        1_784_139_960_000,
    );
    store.insert_snapshot(&full).unwrap();

    let latest = store.get_latest("codex", None).unwrap().unwrap();
    assert!(latest.parsed_ok);
    assert_eq!(latest.session_pct, Some(100.0));
    assert_eq!(latest.weekly_pct, Some(100.0));
}

#[test]
fn failure_taxonomy_is_persisted_in_reason_prefix() {
    let store = UsageStore::open_in_memory().unwrap();
    for (kind, detail) in [
        (UsageFailureKind::Timeout, "agent not ready"),
        (UsageFailureKind::FetchError, "request timed out"),
        (UsageFailureKind::ParseError, "bad frame"),
        (UsageFailureKind::Skip, "empty usage frame"),
    ] {
        store
            .insert_failure_kind("cursor", None, Some("raw"), kind, detail, Some("/usage"))
            .unwrap();
    }

    assert!(store.get_history("cursor", 0, 10, None).unwrap().is_empty());
    let hist = failed_rows(&store, "cursor");
    let mut reasons: Vec<_> = hist
        .iter()
        .filter_map(|row| row.failure_reason.as_deref())
        .collect();
    reasons.sort_unstable();
    assert_eq!(
        reasons,
        vec![
            "FETCH_ERROR: request timed out",
            "PARSE_ERROR: bad frame",
            "SKIP: empty usage frame",
            "TIMEOUT: agent not ready"
        ]
    );
}

#[test]
fn subscription_billing_without_limits_roundtrips() {
    let store = UsageStore::open_in_memory().unwrap();
    let mut snapshot = UsageSample::empty("fixture", "{}", 1000);
    snapshot.billing_mode = crate::contract::BillingMode::Subscription;
    store.insert_snapshot(&snapshot).unwrap();
    let row = store.get_latest("fixture", None).unwrap().unwrap();
    assert_eq!(row.billing_mode, crate::contract::BillingMode::Subscription);
    assert!(!row.limits_reported);
    assert_eq!(row.spend_cents, None);
    snapshot.limits_reported = true;
    snapshot.weekly_pct = Some(0.0);
    snapshot.captured_at_ms = 2000;
    store.insert_snapshot(&snapshot).unwrap();
    let row = store.get_latest("fixture", None).unwrap().unwrap();
    assert!(row.limits_reported);
    assert_eq!(row.weekly_pct, Some(0.0));
}

#[test]
fn spend_fields_roundtrip() {
    let store = UsageStore::open_in_memory().unwrap();
    let mut s = UsageSample::empty("cursor", "raw", 1_000_000_000_000);
    s.spend_cents = Some(1743.5);
    s.spend_limit_cents = Some(2000.0);
    s.spend_remaining_cents = Some(256.5);
    s.spend_resets_at_ms = Some(1_785_542_400_000);
    let id = store.insert_snapshot(&s).unwrap();
    assert!(id > 0);
    let got = store.get_latest("cursor", None).unwrap().unwrap();
    assert_eq!(got.spend_cents, Some(1743.5));
    assert_eq!(got.spend_limit_cents, Some(2000.0));
    assert_eq!(got.spend_remaining_cents, Some(256.5));
    assert_eq!(got.spend_resets_at, Some(1_785_542_400_000));
    assert_eq!(got.session_pct, None);
}

#[test]
fn account_id_filter_isolation() {
    let store = UsageStore::open_in_memory().unwrap();
    let mut s1 = make_snapshot(1_000_000_000_000);
    s1.account_id = Some("acct-a".into());
    let mut s2 = make_snapshot(1_000_000_001_000);
    s2.account_id = Some("acct-b".into());
    store.insert_snapshot(&s1).unwrap();
    store.insert_snapshot(&s2).unwrap();
    let a = store.get_latest("claude", Some("acct-a")).unwrap().unwrap();
    assert_eq!(a.account_id.as_deref(), Some("acct-a"));
    assert!(store.get_latest(&s1.provider, None).unwrap().is_none());
    store
        .insert_snapshot(&make_snapshot(1_000_000_002_000))
        .unwrap();
    store
        .insert_failure_kind(
            &s1.provider,
            Some("acct-b"),
            None,
            UsageFailureKind::FetchError,
            "foreign failure",
            None,
        )
        .unwrap();
    let usual = store
        .get_latest_with_stale_reason(&s1.provider, None)
        .unwrap()
        .unwrap();
    assert!(usual.account_id.is_none());
    assert!(usual.failure_reason.is_none());
    let usual = store.get_history(&s1.provider, 0, 10, None).unwrap();
    assert_eq!(usual.len(), 1);
    assert!(usual.iter().all(|row| row.account_id.is_none()));
    let named = store
        .get_history(&s1.provider, 0, 10, Some("acct-a"))
        .unwrap();
    assert_eq!(named.len(), 1);
    assert!(named
        .iter()
        .all(|row| row.account_id.as_deref() == Some("acct-a")));
    assert_eq!(
        store
            .get_provider_history(&s1.provider, 0, 10)
            .unwrap()
            .len(),
        3
    );
    let absent = store
        .get_daily_rollup(&s1.provider, 0, Some("absent"))
        .unwrap();
    assert!(absent.is_empty());
}

#[test]
fn trim_to_cap_keeps_only_last_n() {
    // The trim logic is cap-agnostic, so a 50-row cap proves the same behavior.
    const CAP: i64 = 50;
    let store = UsageStore::open_in_memory_with_cap(CAP).unwrap();
    for i in 0..(CAP + 25) {
        store
            .insert_snapshot(&make_snapshot(1_000_000_000_000 + i * 1000))
            .unwrap();
    }
    let count: i64 = store.with_conn(|c| {
        c.query_row(
            "SELECT COUNT(*) FROM usage_snapshots WHERE provider='claude'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    });
    assert_eq!(count, CAP, "rows beyond cap are pruned");
    let latest = store.get_latest("claude", None).unwrap().unwrap();
    let expected_latest = 1_000_000_000_000 + (CAP + 24) * 1000;
    assert_eq!(latest.captured_at, expected_latest, "newest row survives");
}

#[test]
fn prune_older_than_removes_old_rows() {
    let store = UsageStore::open_in_memory().unwrap();
    let s1 = make_snapshot(1_000_000_000_000);
    let s2 = make_snapshot(1_500_000_000_000);
    store.insert_snapshot(&s1).unwrap();
    store.insert_snapshot(&s2).unwrap();
    let n = store.prune_older_than(1_250_000_000_000).unwrap();
    assert_eq!(n, 1);
    let hist = store.get_history("claude", 0, 10, None).unwrap();
    assert_eq!(hist.len(), 1);
    assert_eq!(hist[0].captured_at, s2.captured_at_ms);
}
#[test]
fn validated_runtime_snapshots_accept_extremes_without_text_probe_heuristics() {
    let store = UsageStore::open_in_memory().unwrap();
    let previous = guarded_snapshot(1000, 20.0, 40.0, 5000, 9000);
    store.insert_snapshot(&previous).unwrap();
    let full = guarded_snapshot(2000, 100.0, 100.0, 9000, 9000);
    store.insert_runtime_snapshot(&full).unwrap();
    let zero = guarded_snapshot(3000, 0.0, 0.0, 4000, 8000);
    store.insert_runtime_snapshot(&zero).unwrap();
    store
        .insert_failure(&previous.provider, None, None, "foreign source", None)
        .unwrap();
    store.with_conn(|conn| {
        conn.execute(
            "INSERT INTO usage_snapshots (provider, captured_at, parsed_ok, weekly_pct)
             VALUES (?1, 4000, 1, 99)",
            [&previous.provider],
        )
        .unwrap();
    });
    let current = store
        .get_latest_with_stale_reason(&previous.provider, None)
        .unwrap()
        .unwrap();
    assert_eq!(current.captured_at, 3000);
    assert_eq!(current.failure_reason, None);
    let rows = store.get_history(&previous.provider, 0, 10, None).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|row| row.parsed_ok && row.failure_reason.is_none()));
    assert_eq!(rows[0].session_pct, Some(0.0));
    assert_eq!(rows[1].session_pct, Some(100.0));
    assert_eq!(
        store
            .get_latest(&previous.provider, None)
            .unwrap()
            .unwrap()
            .captured_at,
        3000
    );
}

#[test]
fn runtime_snapshots_share_retention_with_probe_snapshots() {
    let store = UsageStore::open_in_memory_with_cap(2).unwrap();
    let sample = make_snapshot(1000);
    store.insert_snapshot(&sample).unwrap();
    store.insert_runtime_snapshot(&make_snapshot(2000)).unwrap();
    store.insert_runtime_snapshot(&make_snapshot(3000)).unwrap();
    let rows = store.get_history(&sample.provider, 0, 10, None).unwrap();
    assert_eq!(
        rows.iter().map(|row| row.captured_at).collect::<Vec<_>>(),
        vec![3000, 2000]
    );
}

#[test]
fn weekly_pct_at_uses_the_latest_parsed_row_at_or_before() {
    let store = UsageStore::open_in_memory().unwrap();
    let mut early = make_snapshot(1_000);
    early.provider = "fixture-a".into();
    early.account_id = Some("acct".into());
    early.weekly_pct = Some(10.0);
    let mut later = make_snapshot(3_000);
    later.provider = "fixture-a".into();
    later.account_id = Some("acct".into());
    later.weekly_pct = Some(40.0);
    let mut other = make_snapshot(2_000);
    other.provider = "fixture-b".into();
    other.weekly_pct = Some(99.0);
    store.insert_snapshot(&early).unwrap();
    store.insert_snapshot(&later).unwrap();
    store.insert_snapshot(&other).unwrap();
    store
        .insert_failure("fixture-a", Some("acct"), Some("bad"), "unparsed", None)
        .unwrap();
    assert_eq!(
        store
            .weekly_pct_at("fixture-a", Some("acct"), 2_500)
            .unwrap(),
        Some(10.0)
    );
    assert_eq!(
        store
            .weekly_pct_at("fixture-a", Some("acct"), 3_000)
            .unwrap(),
        Some(40.0)
    );
    assert_eq!(
        store.weekly_pct_at("fixture-a", Some("acct"), 999).unwrap(),
        None
    );
    assert_eq!(
        store.weekly_pct_at("fixture-a", None, 2_500).unwrap(),
        Some(10.0)
    );
}

#[test]
fn real_observations_select_separate_meter_sources_and_fall_back_after_reset() {
    let store = UsageStore::open_in_memory().unwrap();
    let mut turn = UsageSample::empty("fixture", "", 100);
    turn.weekly_pct = Some(8.0);
    turn.weekly_resets_at_ms = Some(500);
    store
        .insert_snapshot_from(&turn, UsageSource::Turn)
        .unwrap();
    assert_eq!(
        store
            .latest_at("fixture", None, 100)
            .unwrap()
            .unwrap()
            .weekly_pct,
        Some(8.0)
    );

    let mut plan = turn.clone();
    plan.captured_at_ms = 200;
    plan.weekly_pct = Some(9.0);
    store
        .insert_snapshot_from(&plan, UsageSource::Plan)
        .unwrap();
    turn.captured_at_ms = 300;
    turn.session_pct = Some(45.0);
    turn.session_resets_at_ms = Some(550);
    store
        .insert_snapshot_from(&turn, UsageSource::Turn)
        .unwrap();
    let current = store.latest_at("fixture", None, 300).unwrap().unwrap();
    assert_eq!(
        (current.session_pct, current.weekly_pct),
        (Some(45.0), Some(9.0))
    );

    turn.captured_at_ms = 501;
    turn.weekly_pct = Some(2.0);
    turn.weekly_resets_at_ms = Some(1000);
    store
        .insert_snapshot_from(&turn, UsageSource::Turn)
        .unwrap();
    assert_eq!(
        store
            .latest_at("fixture", None, 501)
            .unwrap()
            .unwrap()
            .weekly_pct,
        Some(2.0)
    );
}

#[test]
fn stored_session_with_reset_beyond_24h_is_ignored_while_short_and_no_reset_rows_win() {
    let day = 86_400_000_i64;
    let base = 1_700_000_000_000_i64;

    // 1. Only a bogus session row with reset 6 days away: ignored in latest, history, and rollup.
    let store = UsageStore::open_in_memory().unwrap();
    let mut six_day = UsageSample::empty("fixture", "", base);
    six_day.limits_reported = true;
    six_day.session_pct = Some(10.0);
    six_day.session_resets_at_ms = Some(base + 6 * day);
    six_day.weekly_pct = Some(10.0);
    six_day.weekly_resets_at_ms = Some(base + 6 * day);
    store
        .insert_snapshot_from(&six_day, UsageSource::Runtime)
        .unwrap();
    let latest = store
        .latest_at("fixture", None, base + 1_000)
        .unwrap()
        .unwrap();
    assert_eq!(latest.session_pct, None);
    assert_eq!(latest.session_resets_at, None);
    assert_eq!(latest.weekly_pct, Some(10.0));
    let hist = store.get_history("fixture", 0, 10, None).unwrap();
    assert_eq!(hist.len(), 1);
    assert_eq!(hist[0].session_pct, None);
    assert_eq!(hist[0].session_resets_at, None);
    let rollup = store.get_daily_rollup("fixture", 0, None).unwrap();
    assert_eq!(rollup.len(), 1);
    assert_eq!(rollup[0].avg_session_pct, None);
    assert_eq!(rollup[0].max_session_pct, None);
    assert_eq!(rollup[0].max_weekly_pct, Some(10.0));

    // 2. A normal 5 h session row still wins even when a newer bogus 6-day row exists.
    let mut five_hour = UsageSample::empty("fixture", "", base - 10_000);
    five_hour.limits_reported = true;
    five_hour.session_pct = Some(25.0);
    five_hour.session_resets_at_ms = Some(base + 5 * 3_600_000);
    five_hour.weekly_pct = Some(9.0);
    five_hour.weekly_resets_at_ms = Some(base + 6 * day);
    store
        .insert_snapshot_from(&five_hour, UsageSource::Runtime)
        .unwrap();
    let latest = store
        .latest_at("fixture", None, base + 1_000)
        .unwrap()
        .unwrap();
    assert_eq!(latest.session_pct, Some(25.0));
    assert_eq!(latest.session_resets_at, Some(base + 5 * 3_600_000));
    assert_eq!(latest.weekly_pct, Some(10.0));

    // 3. A session row without a reset still wins and does not inherit the bogus 6-day reset.
    let store_no_reset = UsageStore::open_in_memory().unwrap();
    store_no_reset
        .insert_snapshot_from(&six_day, UsageSource::Runtime)
        .unwrap();
    let mut no_reset = UsageSample::empty("fixture", "", base + 2_000);
    no_reset.limits_reported = true;
    no_reset.session_pct = Some(33.0);
    no_reset.weekly_pct = Some(11.0);
    no_reset.weekly_resets_at_ms = Some(base + 6 * day);
    store_no_reset
        .insert_snapshot_from(&no_reset, UsageSource::Runtime)
        .unwrap();
    let latest = store_no_reset
        .latest_at("fixture", None, base + 3_000)
        .unwrap()
        .unwrap();
    assert_eq!(latest.session_pct, Some(33.0));
    assert_eq!(latest.session_resets_at, None);
    assert_eq!(latest.weekly_pct, Some(11.0));

    // 4. Session-only bogus 6-day row (weekly_pct NULL, subscription billing): fallback must not
    // leak the invalid session reading.
    let store_session_only = UsageStore::open_in_memory().unwrap();
    let mut bogus_session_only = UsageSample::empty("fixture", "", base);
    bogus_session_only.billing_mode = crate::contract::BillingMode::Subscription;
    bogus_session_only.limits_reported = true;
    bogus_session_only.session_pct = Some(10.0);
    bogus_session_only.session_resets_at_ms = Some(base + 6 * day);
    store_session_only
        .insert_snapshot_from(&bogus_session_only, UsageSource::Runtime)
        .unwrap();
    let latest = store_session_only
        .latest_at("fixture", None, base + 1_000)
        .unwrap();
    assert!(latest.as_ref().is_none_or(|row| {
        row.session_pct.is_none() && row.session_resets_at.is_none() && !row.limits_reported
    }));
}

#[test]
fn expired_session_is_dropped_only_after_newer_complete_weekly_reading() {
    let base = 1_700_000_000_000_i64;
    let session_reset = base + 5 * 3_600_000;
    let weekly_reset = base + 7 * 86_400_000;

    struct Case {
        name: &'static str,
        weekly_source: UsageSource,
        weekly_at: i64,
        session_return_at: Option<i64>,
        now: i64,
        expected_session: Option<f32>,
    }

    let cases = [
        Case {
            name: "before post-reset poll keeps zeroed session",
            weekly_source: UsageSource::Probe,
            weekly_at: base + 1_000,
            session_return_at: None,
            now: session_reset + 1_000,
            expected_session: Some(0.0),
        },
        Case {
            name: "partial turn weekly after reset keeps zeroed session",
            weekly_source: UsageSource::Turn,
            weekly_at: session_reset + 60_000,
            session_return_at: None,
            now: session_reset + 120_000,
            expected_session: Some(0.0),
        },
        Case {
            name: "complete weekly reading after reset drops expired session",
            weekly_source: UsageSource::Runtime,
            weekly_at: session_reset + 60_000,
            session_return_at: None,
            now: session_reset + 120_000,
            expected_session: None,
        },
        Case {
            name: "returning session window reappears immediately",
            weekly_source: UsageSource::Probe,
            weekly_at: session_reset + 60_000,
            session_return_at: Some(session_reset + 120_000),
            now: session_reset + 180_000,
            expected_session: Some(14.0),
        },
    ];

    for case in cases {
        let store = UsageStore::open_in_memory().unwrap();
        let mut old = UsageSample::empty("fixture", "", base);
        old.limits_reported = true;
        old.session_pct = Some(23.0);
        old.session_resets_at_ms = Some(session_reset);
        old.weekly_pct = Some(10.0);
        old.weekly_resets_at_ms = Some(weekly_reset);
        store
            .insert_snapshot_from(&old, UsageSource::Probe)
            .unwrap();

        let mut weekly = UsageSample::empty("fixture", "", case.weekly_at);
        weekly.limits_reported = true;
        weekly.weekly_pct = Some(12.0);
        weekly.weekly_resets_at_ms = Some(weekly_reset);
        store
            .insert_snapshot_from(&weekly, case.weekly_source)
            .unwrap();

        if let Some(return_at) = case.session_return_at {
            let mut returned = UsageSample::empty("fixture", "", return_at);
            returned.limits_reported = true;
            returned.session_pct = Some(14.0);
            returned.session_resets_at_ms = Some(return_at + 5 * 3_600_000);
            returned.weekly_pct = Some(12.0);
            returned.weekly_resets_at_ms = Some(weekly_reset);
            store
                .insert_snapshot_from(&returned, UsageSource::Runtime)
                .unwrap();
        }

        let latest = store.latest_at("fixture", None, case.now).unwrap().unwrap();
        assert_eq!(latest.session_pct, case.expected_session, "{}", case.name);
        assert_eq!(latest.weekly_pct, Some(12.0), "{}", case.name);
    }
}

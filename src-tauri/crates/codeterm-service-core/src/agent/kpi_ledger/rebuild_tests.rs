use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::{params, Connection};

use super::{identity_missing, CumulativeUsage, KpiEventKind, KpiLedger};
use crate::agent::kpi::usage::{UsageIngestor, UsageSource};
use crate::agent::kpi::{KpiAttribution, KpiRecorder};
use crate::multiplexer::types::AgentRole;

const CLAUDE_STREAMED: &str = include_str!("../kpi/usage/fixtures/claude-streamed-responses.jsonl");
const CUMULATIVE_RESPONSES: &str =
    include_str!("../kpi/usage/fixtures/codex-repeated-token-count.jsonl");
const SUBAGENT_PARENT: &str = include_str!(
    "../../../../../../plugins/provider-claude/tests/fixtures/subagents/projects/C--Users-dev-AppData-Local-Temp-snake-demo/f44205ef-4a6f-4090-9506-1978b4eada1b.jsonl"
);
const SIDECHAIN: &str = include_str!(
    "../../../../../../plugins/provider-claude/tests/fixtures/subagents/projects/C--Users-dev-AppData-Local-Temp-snake-demo/f44205ef-4a6f-4090-9506-1978b4eada1b/subagents/agent-af66d7d8e4a99a6bb.jsonl"
);

struct LegacySource<'a> {
    path: PathBuf,
    tab: &'a str,
    plan: &'a str,
    provider: &'a str,
}

fn scratch(name: &str) -> crate::agent::kpi::scratch_dir::ScratchDir {
    crate::agent::kpi::scratch_dir::ScratchDir::new(&format!("kpi-rebuild-{name}"))
}

fn first_lines(body: &str, count: usize) -> String {
    body.split_inclusive('\n').take(count).collect()
}

fn write(path: &Path, body: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
}

fn settle_attribution(tab: &str, provider: &str, plan: Option<&str>) -> KpiAttribution {
    let mut attribution = KpiAttribution::for_tab(tab)
        .plan(
            Some(plan.unwrap_or(identity_missing::NO_PLAN).to_string()),
            None,
        )
        .role(Some(AgentRole::Worker), None)
        .provider(Some(provider.into()))
        .model(Some("fixture-model".into()))
        .workspace(Some("ws-rebuild".into()))
        .team(Some(identity_missing::NO_TEAM.into()))
        .effort(Some("high".into()))
        .work_unit(Some(format!("tab:{tab}")))
        .duration_ms(Some(1_000));
    attribution.mark_quota_stamped();
    attribution
}

/// A v4 ledger as the line-counting ingestor left it: one keyless row per usage line
/// and a cursor at the end of every transcript.
fn legacy_ledger(db: &Path, sources: &[LegacySource<'_>]) {
    let conn = Connection::open(db).unwrap();
    KpiLedger::create_v1_schema(&conn).unwrap();
    KpiLedger::add_v2_token_columns(&conn).unwrap();
    KpiLedger::add_v3_dedup_and_cursors(&conn).unwrap();
    KpiLedger::add_v4_workspace_and_tab_created(&conn).unwrap();
    for source in sources {
        insert_legacy_rows(&conn, source);
        let len = std::fs::metadata(&source.path).unwrap().len();
        conn.execute(
            "INSERT INTO kpi_usage_cursors (source_path, cursor_offset) VALUES (?1, ?2)",
            params![source.path.to_string_lossy(), len as i64],
        )
        .unwrap();
    }
}

fn insert_legacy_rows(conn: &Connection, source: &LegacySource<'_>) {
    let len = std::fs::metadata(&source.path).unwrap().len();
    let (batch, _) = UsageIngestor::read_through(&UsageSource::new(&source.path), len).unwrap();
    let lines = batch
        .records
        .iter()
        .flat_map(|record| record.observed.iter())
        .chain(batch.superseded.iter());
    for (timestamp, tokens) in lines {
        conn.execute(
            "INSERT INTO kpi_events (schema_version, plan_id, tab_id, role, provider, model,
                 ts, kind, bytes, input_tokens, uncached_input_tokens, output_tokens)
             VALUES (4, ?1, ?2, 'Worker', ?3, 'model-x', ?4, 'token_usage', ?5, ?6, ?7, ?8)",
            params![
                source.plan,
                source.tab,
                source.provider,
                *timestamp as i64,
                tokens.total() as i64,
                tokens.input as i64,
                tokens.uncached_input as i64,
                tokens.output as i64,
            ],
        )
        .unwrap();
    }
}

/// `(turns, input, uncached input, output)` for one provider's token rows.
fn provider_usage(ledger: &KpiLedger, provider: &str) -> (u64, u64, u64, u64) {
    ledger
        .aggregate_token_usage_by_provider_model()
        .unwrap()
        .into_iter()
        .filter(|row| row.provider == provider)
        .fold((0, 0, 0, 0), |acc, row| {
            (
                acc.0 + row.turns,
                acc.1 + row.input_tokens,
                acc.2 + row.uncached_input_tokens,
                acc.3 + row.output_tokens,
            )
        })
}

#[test]
fn kpi_usage_rebuild_restores_ground_truth_and_is_idempotent() {
    let dir = scratch("truth");
    let claude = dir.join("claude.jsonl");
    let parent = dir.join("parent.jsonl");
    let sidechain = dir
        .join("parent")
        .join("subagents")
        .join("agent-af66d7d8e4a99a6bb.jsonl");
    let codex = dir.join("rollout.jsonl");
    write(&claude, CLAUDE_STREAMED);
    write(&parent, SUBAGENT_PARENT);
    write(&sidechain, SIDECHAIN);
    write(&codex, CUMULATIVE_RESPONSES);
    // The streamed fixture reuses sidechain lines verbatim, so two sources share line tuples.
    let db = dir.join("kpi_ledger.db");
    let claude_tab = |path: &PathBuf| LegacySource {
        path: path.clone(),
        tab: "tab-claude",
        plan: "pl_claude",
        provider: "claude",
    };
    legacy_ledger(
        &db,
        &[
            claude_tab(&claude),
            claude_tab(&parent),
            claude_tab(&sidechain),
            LegacySource {
                path: codex.clone(),
                tab: "tab-codex",
                plan: "pl_codex",
                provider: "codex",
            },
        ],
    );
    let ledger = Arc::new(KpiLedger::open_at(&db).unwrap());
    assert_eq!(provider_usage(&ledger, "claude").0, 5 + 1 + 7);
    assert_eq!(provider_usage(&ledger, "codex").0, 6);

    let recorder = KpiRecorder::with_ledger(ledger.clone());
    let outcome = recorder.rebuild_usage().unwrap();

    assert_eq!(outcome.sources, 4);
    assert_eq!(outcome.missing_sources, 0);
    assert_eq!(outcome.responses, 2 + 1 + 3 + 3);
    assert_eq!(outcome.legacy_rows_removed, 13 + 6);
    assert_eq!(outcome.unattributed_responses, 0);
    assert_eq!(
        outcome.plans,
        BTreeSet::from(["pl_claude".to_string(), "pl_codex".to_string()])
    );
    // Streamed fixture, sub-agent parent and sidechain, each response's largest line.
    assert_eq!(
        provider_usage(&ledger, "claude"),
        (
            6,
            78_775 + 116_295 + 115_114,
            4_221 + 78 + 40_560,
            607 + 544 + 838
        )
    );
    assert_eq!(provider_usage(&ledger, "codex"), (3, 50_000, 10_000, 700));
    let rows = ledger.list_all().unwrap();
    for row in rows
        .iter()
        .filter(|row| row.kind == KpiEventKind::TokenUsage)
    {
        assert!(row.dedup_key.is_some());
        let expected = if row.provider == "codex" {
            ("tab-codex", "pl_codex")
        } else {
            ("tab-claude", "pl_claude")
        };
        assert_eq!(
            (row.tab_id.as_str(), row.plan_id.as_deref()),
            (expected.0, Some(expected.1))
        );
    }

    let again = recorder.rebuild_usage().unwrap();
    assert_eq!(again.responses, outcome.responses);
    assert_eq!(again.legacy_rows_removed, 0);
    assert_eq!(again.unattributed_responses, 0);
    assert_eq!(ledger.list_all().unwrap(), rows);
}

#[test]
fn kpi_usage_rebuild_removes_lines_recorded_twice() {
    let dir = scratch("twice");
    let claude = dir.join("claude.jsonl");
    write(&claude, CLAUDE_STREAMED);
    let db = dir.join("kpi_ledger.db");
    let source = |tab: &'static str| LegacySource {
        path: claude.clone(),
        tab,
        plan: "pl_claude",
        provider: "claude",
    };
    legacy_ledger(&db, &[source("tab-claude")]);
    insert_legacy_rows(&Connection::open(&db).unwrap(), &source("tab-restored"));
    let ledger = Arc::new(KpiLedger::open_at(&db).unwrap());
    assert_eq!(provider_usage(&ledger, "claude").0, 10);

    let outcome = KpiRecorder::with_ledger(ledger.clone())
        .rebuild_usage()
        .unwrap();

    assert_eq!(
        (
            outcome.responses,
            outcome.legacy_rows_removed,
            outcome.unattributed_responses
        ),
        (2, 10, 0)
    );
    assert_eq!(provider_usage(&ledger, "claude"), (2, 78_775, 4_221, 607));
    assert!(ledger
        .list_all()
        .unwrap()
        .iter()
        .all(|row| row.tab_id == "tab-claude"));
}

#[test]
fn kpi_usage_rebuild_persists_codex_totals_for_the_next_ingest() {
    let dir = scratch("codex-resume");
    let codex = dir.join("rollout.jsonl");
    write(&codex, &first_lines(CUMULATIVE_RESPONSES, 7));
    let db = dir.join("kpi_ledger.db");
    legacy_ledger(
        &db,
        &[LegacySource {
            path: codex.clone(),
            tab: "tab-codex",
            plan: "pl_codex",
            provider: "codex",
        }],
    );
    let ledger = Arc::new(KpiLedger::open_at(&db).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());

    recorder.rebuild_usage().unwrap();
    assert_eq!(provider_usage(&ledger, "codex"), (2, 38_000, 8_000, 500));
    let cursor = ledger
        .load_usage_cursor(&codex.to_string_lossy())
        .unwrap()
        .unwrap();
    assert_eq!(
        cursor.cumulative,
        Some(CumulativeUsage {
            input: 38_000,
            cached_input: 30_000,
            output: 500,
            total: 38_500,
        })
    );

    // The resumed session re-emits the second turn's totals before its third turn.
    write(&codex, CUMULATIVE_RESPONSES);
    let attribution = settle_attribution("tab-codex", "codex", Some("pl_codex"));
    recorder.request_ingest(UsageSource::new(&codex), attribution);
    recorder.drain();

    assert_eq!(provider_usage(&ledger, "codex"), (3, 50_000, 10_000, 700));
}

#[test]
fn kpi_usage_rebuild_counts_a_missing_transcript_and_keeps_its_rows() {
    let dir = scratch("missing");
    let claude = dir.join("claude.jsonl");
    write(&claude, CLAUDE_STREAMED);
    let db = dir.join("kpi_ledger.db");
    legacy_ledger(
        &db,
        &[LegacySource {
            path: claude.clone(),
            tab: "tab-claude",
            plan: "pl_claude",
            provider: "claude",
        }],
    );
    std::fs::remove_file(&claude).unwrap();
    let ledger = Arc::new(KpiLedger::open_at(&db).unwrap());
    let before = ledger.list_all().unwrap();

    let outcome = KpiRecorder::with_ledger(ledger.clone())
        .rebuild_usage()
        .unwrap();

    assert_eq!((outcome.sources, outcome.missing_sources), (0, 1));
    assert_eq!(ledger.list_all().unwrap(), before);
}

#[test]
fn kpi_usage_rebuild_skips_providerless_aliases_and_matches_fresh_ingest() {
    let dir = tempfile::tempdir().unwrap();
    let transcript = dir.path().join("owned.jsonl");
    let unknown = dir.path().join("unowned.jsonl");
    write(&transcript, CUMULATIVE_RESPONSES);
    write(&unknown, "{}\n");
    let registry = Arc::new(crate::agent::registry::AgentRegistry::new());
    registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session_file(
            "usage-fixture",
            transcript.clone(),
        ),
    ));
    let attribution = settle_attribution("usage-tab", "usage-fixture", None);
    let source = UsageSource::new(&transcript);
    let fresh = Arc::new(KpiLedger::open(&dir.path().join("fresh")).unwrap());
    let fresh_recorder = KpiRecorder::with_ledger(fresh.clone());
    fresh_recorder.set_provider_registry(registry.clone());
    fresh_recorder.request_ingest(source.clone(), attribution.clone());
    fresh_recorder.drain();
    let ledger_path = dir.path().join("rebuild");
    let ledger = Arc::new(KpiLedger::open(&ledger_path).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());
    recorder.set_provider_registry(registry);
    recorder.request_ingest(source.clone(), attribution);
    recorder.drain();
    let db = Connection::open(ledger_path.join("kpi_ledger.db")).unwrap();
    let unknown_key = UsageSource::new(&unknown).key();
    let end = std::fs::metadata(&transcript).unwrap().len();
    db.execute(
        "INSERT INTO kpi_usage_cursors (source_path, cursor_offset) VALUES (?1, 3)",
        [&unknown_key],
    )
    .unwrap();
    if cfg!(windows) {
        db.execute(
            "INSERT INTO kpi_usage_cursors (source_path, cursor_offset) VALUES (?1, 3)",
            [unknown_key.replace('/', "\\")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO kpi_usage_cursors (source_path, cursor_offset) VALUES (?1, ?2)",
            params![source.key().replace('/', "\\"), end as i64],
        )
        .unwrap();
    }
    let expected = provider_usage(&fresh, "usage-fixture");
    for _ in 0..2 {
        let outcome = recorder.rebuild_usage().unwrap();
        assert_eq!(outcome.missing_sources, 1);
        assert_eq!(outcome.providerless_sources, 1);
        assert_eq!(outcome.missing_file_sources, 0);
        assert_eq!(outcome.sources, 1);
        assert_eq!(outcome.responses, expected.0);
        assert_eq!(provider_usage(&ledger, "usage-fixture"), expected);
        assert_eq!(ledger.list_usage_cursors().unwrap().len(), 2);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM kpi_usage_cursors", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM kpi_usage_cursors WHERE source_path = ?1",
                [&unknown_key],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM kpi_usage_cursors WHERE source_path IN (?1, ?2)",
            params![source.key(), source.key().replace('/', "\\")],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}

#[test]
fn kpi_usage_rebuild_reports_all_skipped_sources_above_one_thousand() {
    let dir = tempfile::tempdir().unwrap();
    let ledger = Arc::new(KpiLedger::open(dir.path()).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());
    recorder.set_provider_registry(Arc::new(crate::agent::registry::AgentRegistry::new()));
    let unowned = dir.path().join("unowned.jsonl");
    let unavailable = dir.path().join("unavailable.jsonl");
    write(&unowned, "{}\n");
    write(&unavailable, "{}\n");
    let unavailable_key = UsageSource::new(&unavailable).key();
    ledger
        .remember_usage_provider(&unavailable_key, "unavailable-fixture")
        .unwrap();
    let mut db = Connection::open(dir.path().join("kpi_ledger.db")).unwrap();
    let tx = db.transaction().unwrap();
    for index in 0..1001 {
        let missing = UsageSource::new(dir.path().join(format!("missing-{index}.jsonl"))).key();
        tx.execute(
            "INSERT INTO kpi_usage_cursors (source_path, cursor_offset) VALUES (?1, 0)",
            [missing],
        )
        .unwrap();
    }
    for source in [UsageSource::new(&unowned).key(), unavailable_key] {
        tx.execute(
            "INSERT INTO kpi_usage_cursors (source_path, cursor_offset) VALUES (?1, 3)",
            [source],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    let outcome = recorder.rebuild_usage().unwrap();
    assert_eq!(outcome.missing_sources, 1003);
    assert_eq!(outcome.missing_file_sources, 1001);
    assert_eq!(outcome.providerless_sources, 1);
    assert_eq!(outcome.unavailable_provider_sources, 1);
    assert_eq!(outcome.sources, 0);
    let json = serde_json::to_value(&outcome).unwrap();
    assert_eq!(json["missing_sources"], 1003);
    assert_eq!(json["providerless_sources"], 1);
    assert_eq!(ledger.list_usage_cursors().unwrap().len(), 1003);
}

fn fact_keys(db: &Path) -> Vec<String> {
    let conn = Connection::open(db).unwrap();
    let mut stmt = conn
        .prepare("SELECT session_id || '|' || response_id FROM usage_fact ORDER BY 1")
        .unwrap();
    let rows = stmt.query_map([], |r| r.get(0)).unwrap();
    rows.collect::<Result<_, _>>().unwrap()
}

const STREAMED_FIXTURE: &str = concat!(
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

#[test]
fn rebuild_usage_regenerates_facts_from_transcripts_and_is_idempotent() {
    let dir = scratch("facts");
    let transcript = dir.join("streamed.jsonl");
    write(&transcript, STREAMED_FIXTURE);
    let db = dir.join("kpi_ledger.db");
    let ledger = Arc::new(KpiLedger::open_at(&db).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());
    recorder.request_ingest(
        UsageSource::new(&transcript),
        settle_attribution("tab-fixture", "fixture-provider", Some("pl_fixture")),
    );
    recorder.drain();
    let ingested = fact_keys(&db);
    assert!(!ingested.is_empty());

    Connection::open(&db)
        .unwrap()
        .execute_batch("DELETE FROM usage_fact; DELETE FROM usage_reject; DELETE FROM unit;")
        .unwrap();
    let first = recorder.rebuild_usage().unwrap();
    assert_eq!(fact_keys(&db), ingested);
    assert_eq!(first.usage_facts, ingested.len() as u64);
    let second = recorder.rebuild_usage().unwrap();
    assert_eq!(fact_keys(&db), ingested);
    assert_eq!(
        (second.usage_facts, second.usage_rejects),
        (first.usage_facts, first.usage_rejects)
    );
    assert!(ledger.usage_audit().unwrap().passed);
}

#[test]
fn rebuild_usage_rejects_rows_without_a_usable_transcript() {
    let dir = scratch("rejects");
    let transcript = dir.join("streamed.jsonl");
    let gone = dir.join("gone.jsonl");
    write(&transcript, STREAMED_FIXTURE);
    write(&gone, SIDECHAIN);
    let db = dir.join("kpi_ledger.db");
    let source = |path: &PathBuf| LegacySource {
        path: path.clone(),
        tab: "tab-fixture",
        plan: "pl_fixture",
        provider: "fixture-provider",
    };
    legacy_ledger(&db, &[source(&transcript), source(&gone)]);
    let ledger = Arc::new(KpiLedger::open_at(&db).unwrap());
    let recorder = KpiRecorder::with_ledger(ledger.clone());
    std::fs::remove_file(&gone).unwrap();
    let first = recorder.rebuild_usage().unwrap();
    assert_eq!(
        first.usage_facts, 0,
        "legacy rows carry no complete envelope"
    );
    assert!(first.usage_rejects > 0);
    let reasons = ledger.usage_reject_counts_by_reason().unwrap();
    assert!(reasons.iter().any(|(reason, _)| reason == "no_transcript"));
    let second = recorder.rebuild_usage().unwrap();
    assert_eq!(second.usage_rejects, first.usage_rejects);
    assert!(ledger.usage_audit().unwrap().passed);
}

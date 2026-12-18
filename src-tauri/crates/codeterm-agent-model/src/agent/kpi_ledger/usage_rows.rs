//! Usage ingestion's ledger side: the per-source read watermark and the explicit
//! re-derivation of token rows written before each row named its provider response.

use std::collections::BTreeSet;

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Serialize;

use super::source_keys::{normalize_usage_source_key, source_key_sql};
use super::{KpiEventInput, KpiEventKind, KpiLedger, TokenCounts};

/// Running session totals a provider reports on every usage line.
pub use codeterm_plugin::token_usage::CumulativeUsage;

/// `cumulative: None` on a persisted row means the watermark predates cumulative tracking.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UsageCursorState {
    pub offset: u64,
    pub cumulative: Option<CumulativeUsage>,
    /// Stamp (epoch ms) of the last request-bearing input read, so the first response
    /// after a restart still has its start.
    pub input_stamp_ms: Option<u64>,
}

/// One provider response re-derived from its transcript. `observed` holds the
/// `(timestamp, tokens)` each folded line reported, which is how legacy rows were keyed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebuiltResponse {
    pub key: String,
    pub timestamp: u64,
    pub tokens: TokenCounts,
    pub observed: Vec<(u64, TokenCounts)>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct UsageRebuildOutcome {
    pub sources: u64,
    pub missing_sources: u64,
    pub missing_file_sources: u64,
    pub providerless_sources: u64,
    pub unavailable_provider_sources: u64,
    pub responses: u64,
    pub legacy_rows_removed: u64,
    pub unattributed_responses: u64,
    /// Ledger totals once the rebuild finished, so a repeat run is comparable by eye.
    pub usage_facts: u64,
    pub usage_rejects: u64,
    #[serde(skip)]
    pub plans: BTreeSet<String>,
}

impl UsageRebuildOutcome {
    pub fn absorb(&mut self, other: UsageRebuildOutcome) {
        self.sources += other.sources;
        self.missing_sources += other.missing_sources;
        self.missing_file_sources += other.missing_file_sources;
        self.providerless_sources += other.providerless_sources;
        self.unavailable_provider_sources += other.unavailable_provider_sources;
        self.responses += other.responses;
        self.legacy_rows_removed += other.legacy_rows_removed;
        self.unattributed_responses += other.unattributed_responses;
        self.plans.extend(other.plans);
    }
}

struct LegacyRow {
    id: i64,
    plan_id: Option<String>,
    task_id: Option<String>,
    tab_id: String,
    role: Option<String>,
    provider: String,
    model: Option<String>,
    workspace_id: Option<String>,
}

impl LegacyRow {
    fn token_event(&self, response: &RebuiltResponse) -> KpiEventInput {
        KpiEventInput {
            plan_id: self.plan_id.clone(),
            task_id: self.task_id.clone(),
            tab_id: self.tab_id.clone(),
            role: self.role.clone(),
            provider: self.provider.clone(),
            model: self.model.clone(),
            timestamp: response.timestamp,
            kind: KpiEventKind::TokenUsage,
            bytes: response.tokens.total(),
            tokens: Some(response.tokens),
            dedup_key: Some(response.key.clone()),
            workspace_id: self.workspace_id.clone(),
            tab_kind: None,
            team_id: None,
            effort: None,
            quota_weekly_pct: None,
            work_unit_id: None,
            duration_ms: None,
        }
    }
}

impl KpiLedger {
    /// The batch and the advanced cursor commit in one transaction, so a restart never
    /// re-reads recorded bytes and never skips unrecorded ones.
    pub fn insert_usage_batch(
        &self,
        events: &[KpiEventInput],
        source_path: &str,
        cursor: UsageCursorState,
    ) -> Result<(), String> {
        let cutoff = self.cached_clean_cutoff();
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("kpi ledger usage transaction: {}", e))?;
        for event in events {
            Self::insert_with(&tx, event, false, cutoff)?;
        }
        upsert_cursor(&tx, source_path, cursor)?;
        tx.commit()
            .map_err(|e| format!("kpi ledger usage commit: {}", e))?;
        if events.iter().any(|e| e.kind == KpiEventKind::TokenUsage) {
            self.committed_token_usage();
        } else {
            self.committed();
        }
        Ok(())
    }

    /// `None` if this source has never been ingested (a fresh forward-from-zero read).
    pub fn load_usage_cursor(&self, source_path: &str) -> Result<Option<UsageCursorState>, String> {
        let source_path = normalize_usage_source_key(source_path);
        let identity = source_key_sql("source_path", &source_path);
        let conn = self.conn.lock();
        conn.query_row(
            &format!("SELECT {CURSOR_COLUMNS} FROM kpi_usage_cursors WHERE {identity} = ?1 ORDER BY cursor_offset DESC, cumulative_total IS NOT NULL DESC LIMIT 1"),
            params![source_path],
            cursor_from_row,
        )
        .optional()
        .map(|row| row.map(|(_, state)| state))
        .map_err(|e| format!("kpi ledger cursor load: {}", e))
    }

    pub fn list_usage_cursors(&self) -> Result<Vec<(String, UsageCursorState)>, String> {
        read_cursors(&self.conn.lock()).map(|inventory| inventory.rows)
    }

    pub fn normalize_usage_cursors(&self) -> Result<Vec<(String, UsageCursorState)>, String> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("kpi cursor normalization transaction: {e}"))?;
        let inventory = read_cursors(&tx)?;
        if inventory.changed {
            tx.execute("DELETE FROM kpi_usage_cursors", [])
                .map_err(|e| format!("kpi cursor normalization delete: {e}"))?;
            for (source, cursor) in &inventory.rows {
                store_cursor(&tx, source, *cursor)?;
            }
        }
        tx.commit()
            .map_err(|e| format!("kpi cursor normalization commit: {e}"))?;
        Ok(inventory.rows)
    }

    /// Replaces one source's line-counted rows with one keyed row per response, charged
    /// to the tab and plan the legacy rows carried. Keyed rows only merge, so a repeat
    /// run changes nothing.
    pub fn rebuild_usage_source(
        &self,
        source_path: &str,
        responses: &[RebuiltResponse],
        superseded: &[(u64, TokenCounts)],
        cursor: UsageCursorState,
    ) -> Result<UsageRebuildOutcome, String> {
        let cutoff = self.cached_clean_cutoff();
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("kpi ledger rebuild transaction: {}", e))?;
        let mut outcome = UsageRebuildOutcome {
            sources: 1,
            ..Default::default()
        };
        let mut claimed = BTreeSet::new();
        for response in responses {
            outcome.responses += 1;
            let mut owner: Option<LegacyRow> = None;
            for (timestamp, tokens) in &response.observed {
                let Some(row) = claim_legacy_row(&tx, *timestamp, *tokens, &mut claimed)? else {
                    continue;
                };
                if owner.as_ref().is_none_or(|current| row.id < current.id) {
                    owner = Some(row);
                }
            }
            match owner {
                Some(row) => {
                    outcome.plans.extend(row.plan_id.clone());
                    Self::insert_with(&tx, &row.token_event(response), true, cutoff)?;
                }
                None => {
                    if !merge_existing(&tx, response)? {
                        outcome.unattributed_responses += 1;
                    }
                }
            }
        }
        for (timestamp, tokens) in superseded {
            claim_legacy_row(&tx, *timestamp, *tokens, &mut claimed)?;
        }
        for id in &claimed {
            tx.execute("DELETE FROM kpi_events WHERE id = ?1", params![id])
                .map_err(|e| format!("kpi ledger rebuild delete: {}", e))?;
        }
        outcome.legacy_rows_removed = claimed.len() as u64;
        upsert_cursor(&tx, source_path, cursor)?;
        tx.commit()
            .map_err(|e| format!("kpi ledger rebuild commit: {}", e))?;
        self.committed_token_usage();
        Ok(outcome)
    }

    /// Keyless rows still matching a transcript line once every source claimed its own
    /// are that line recorded again, as when two tabs ingested one session.
    pub fn remove_duplicate_legacy_rows(
        &self,
        lines: &[(u64, TokenCounts)],
    ) -> Result<u64, String> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("kpi ledger duplicate transaction: {}", e))?;
        let mut removed = 0u64;
        for (timestamp, tokens) in lines {
            removed +=
                tx.execute(
                    r#"DELETE FROM kpi_events
                       WHERE kind = ?1 AND dedup_key IS NULL AND ts = ?2
                         AND input_tokens = ?3 AND uncached_input_tokens = ?4
                         AND output_tokens = ?5"#,
                    params![
                        KpiEventKind::TokenUsage.label(),
                        *timestamp as i64,
                        tokens.input as i64,
                        tokens.uncached_input as i64,
                        tokens.output as i64,
                    ],
                )
                .map_err(|e| format!("kpi ledger duplicate delete: {}", e))? as u64;
        }
        tx.commit()
            .map_err(|e| format!("kpi ledger duplicate commit: {}", e))?;
        self.committed_token_usage();
        Ok(removed)
    }
}

/// Each transcript line wrote one legacy row, so it claims one; an identical line in
/// another source keeps its own row and attribution.
fn claim_legacy_row(
    tx: &Transaction<'_>,
    timestamp: u64,
    tokens: TokenCounts,
    claimed: &mut BTreeSet<i64>,
) -> Result<Option<LegacyRow>, String> {
    Ok(legacy_rows(tx, timestamp, tokens)?
        .into_iter()
        .find(|row| claimed.insert(row.id)))
}

const CURSOR_COLUMNS: &str = "source_path, cursor_offset, cumulative_input, cumulative_cached, \
                              cumulative_output, cumulative_total, input_stamp_ms";

fn cursor_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(String, UsageCursorState)> {
    let totals = (
        r.get::<_, Option<i64>>(2)?,
        r.get::<_, Option<i64>>(3)?,
        r.get::<_, Option<i64>>(4)?,
        r.get::<_, Option<i64>>(5)?,
    );
    let cumulative = match totals {
        (Some(input), Some(cached), Some(output), Some(total)) => Some(CumulativeUsage {
            input: input as u64,
            cached_input: cached as u64,
            output: output as u64,
            total: total as u64,
        }),
        _ => None,
    };
    Ok((
        r.get(0)?,
        UsageCursorState {
            offset: r.get::<_, i64>(1)? as u64,
            cumulative,
            input_stamp_ms: r.get::<_, Option<i64>>(6)?.map(|ms| ms as u64),
        },
    ))
}

struct CursorInventory {
    rows: Vec<(String, UsageCursorState)>,
    changed: bool,
}

fn read_cursors(conn: &Connection) -> Result<CursorInventory, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {CURSOR_COLUMNS} FROM kpi_usage_cursors ORDER BY source_path ASC"
        ))
        .map_err(|e| format!("kpi ledger cursor list prepare: {e}"))?;
    let rows = stmt
        .query_map([], cursor_from_row)
        .map_err(|e| format!("kpi ledger cursor list: {e}"))?;
    let mut canonical = std::collections::BTreeMap::<String, UsageCursorState>::new();
    let mut changed = false;
    for row in rows {
        let (path, state) = row.map_err(|e| format!("kpi ledger cursor row: {e}"))?;
        let key = normalize_usage_source_key(&path);
        changed |= key != path || canonical.contains_key(&key);
        let held = canonical.entry(key).or_insert(state);
        if state.offset > held.offset || (state.offset == held.offset && held.cumulative.is_none())
        {
            *held = state;
        }
    }
    Ok(CursorInventory {
        rows: canonical.into_iter().collect(),
        changed,
    })
}

fn upsert_cursor(
    conn: &Connection,
    source_path: &str,
    cursor: UsageCursorState,
) -> Result<(), String> {
    let source_path = normalize_usage_source_key(source_path);
    let identity = source_key_sql("source_path", &source_path);
    conn.execute(
        &format!("DELETE FROM kpi_usage_cursors WHERE {identity} = ?1 AND source_path != ?1"),
        [&source_path],
    )
    .map_err(|e| format!("kpi ledger cursor normalization: {e}"))?;
    store_cursor(conn, &source_path, cursor)
}

fn store_cursor(
    conn: &Connection,
    source_path: &str,
    cursor: UsageCursorState,
) -> Result<(), String> {
    let totals = cursor.cumulative;
    conn.execute(
        r#"
        INSERT INTO kpi_usage_cursors (
            source_path, cursor_offset,
            cumulative_input, cumulative_cached, cumulative_output, cumulative_total,
            input_stamp_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT(source_path) DO UPDATE SET
            cursor_offset = excluded.cursor_offset,
            cumulative_input = excluded.cumulative_input,
            cumulative_cached = excluded.cumulative_cached,
            cumulative_output = excluded.cumulative_output,
            cumulative_total = excluded.cumulative_total,
            input_stamp_ms = excluded.input_stamp_ms
        "#,
        params![
            source_path,
            cursor.offset as i64,
            totals.map(|t| t.input as i64),
            totals.map(|t| t.cached_input as i64),
            totals.map(|t| t.output as i64),
            totals.map(|t| t.total as i64),
            cursor.input_stamp_ms.map(|ms| ms as i64),
        ],
    )
    .map_err(|e| format!("kpi ledger cursor upsert: {}", e))?;
    Ok(())
}

fn legacy_rows(
    tx: &Transaction<'_>,
    timestamp: u64,
    tokens: TokenCounts,
) -> Result<Vec<LegacyRow>, String> {
    let mut stmt = tx
        .prepare(
            r#"SELECT id, plan_id, task_id, tab_id, role, provider, model, workspace_id
               FROM kpi_events
               WHERE kind = ?1 AND dedup_key IS NULL AND ts = ?2
                 AND input_tokens = ?3 AND uncached_input_tokens = ?4 AND output_tokens = ?5
               ORDER BY id ASC"#,
        )
        .map_err(|e| format!("kpi ledger legacy rows prepare: {}", e))?;
    let rows = stmt
        .query_map(
            params![
                KpiEventKind::TokenUsage.label(),
                timestamp as i64,
                tokens.input as i64,
                tokens.uncached_input as i64,
                tokens.output as i64,
            ],
            |r| {
                Ok(LegacyRow {
                    id: r.get(0)?,
                    plan_id: r.get(1)?,
                    task_id: r.get(2)?,
                    tab_id: r.get(3)?,
                    role: r.get(4)?,
                    provider: r.get(5)?,
                    model: r.get(6)?,
                    workspace_id: r.get(7)?,
                })
            },
        )
        .map_err(|e| format!("kpi ledger legacy rows query: {}", e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi ledger legacy row: {}", e))?;
    Ok(rows)
}

/// A response already recorded under its key keeps its own attribution; only its
/// figures can grow.
fn merge_existing(tx: &Transaction<'_>, response: &RebuiltResponse) -> Result<bool, String> {
    let changed = tx
        .execute(
            r#"UPDATE kpi_events SET
                   input_tokens = MAX(COALESCE(input_tokens, 0), ?2),
                   uncached_input_tokens = MAX(COALESCE(uncached_input_tokens, 0), ?3),
                   output_tokens = MAX(COALESCE(output_tokens, 0), ?4),
                   bytes = MAX(COALESCE(input_tokens, 0), ?2) + MAX(COALESCE(output_tokens, 0), ?4)
               WHERE dedup_key = ?1"#,
            params![
                response.key,
                response.tokens.input as i64,
                response.tokens.uncached_input as i64,
                response.tokens.output as i64,
            ],
        )
        .map_err(|e| format!("kpi ledger rebuild merge: {}", e))?;
    Ok(changed > 0)
}

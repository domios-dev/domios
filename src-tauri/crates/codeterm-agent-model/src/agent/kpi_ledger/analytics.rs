//! Bounded analytics reads: one grouped pass per bucket set, reused until the
//! ledger commits a newer row.

use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use codeterm_plan::service_plan::state::analytics::{
    owner_message_role, BounceTaskRow, BucketBound, CompareTokenRow, LedgerAggregates,
    LedgerCoverage, OwnerMessageUnit, QualityMinusRow, TabCreatedAggregateRow, TabCreatedKind,
    TokenAggregateRow, UnitSplit,
};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};

use super::{
    identity_missing, quality_minus_effort_from_dedup, quality_minus_reason_from_dedup,
    unit_judgments, KpiEventKind, KpiLedger,
};

pub(super) const WORKSPACE_RECORDED_SINCE: &str = "workspace_recorded_since";
pub(super) const TABS_COUNTED_SINCE: &str = "tabs_counted_since";
const LEDGER_MARKS: [&str; 2] = [WORKSPACE_RECORDED_SINCE, TABS_COUNTED_SINCE];

const CACHE_ENTRIES: usize = 8;
/// Grouped rows one read may return; a range past it is refused, never truncated.
pub const MAX_AGGREGATE_ROWS: usize = 100_000;

#[derive(Default)]
pub(super) struct AggregateCache {
    entries: VecDeque<CacheEntry>,
    reads: u64,
}

struct CacheEntry {
    generation: u64,
    bounds: Vec<(u64, u64)>,
    aggregates: Arc<LedgerAggregates>,
}

impl KpiLedger {
    pub fn analytics_aggregates(
        &self,
        buckets: &[BucketBound],
    ) -> Result<Arc<LedgerAggregates>, String> {
        self.analytics_aggregates_within(buckets, MAX_AGGREGATE_ROWS)
    }

    /// Jev boundaries exist only at read time, so a split read bypasses the shared cache.
    pub fn analytics_aggregates_split(
        &self,
        buckets: &[BucketBound],
        splits: &[UnitSplit],
    ) -> Result<Arc<LedgerAggregates>, String> {
        if splits.is_empty() {
            return self.analytics_aggregates(buckets);
        }
        let bounds: Vec<(u64, u64)> = buckets
            .iter()
            .map(|bucket| (bucket.start, bucket.end))
            .collect();
        Ok(Arc::new(self.read_aggregates(
            &bounds,
            MAX_AGGREGATE_ROWS,
            splits,
        )?))
    }

    /// The generation is read before the query, so a row committed mid-read leaves
    /// the entry already stale and the next call reads again.
    fn analytics_aggregates_within(
        &self,
        buckets: &[BucketBound],
        row_limit: usize,
    ) -> Result<Arc<LedgerAggregates>, String> {
        let bounds: Vec<(u64, u64)> = buckets
            .iter()
            .map(|bucket| (bucket.start, bucket.end))
            .collect();
        let generation = self.generation.load(Ordering::SeqCst);
        if let Some(hit) = self.cached_aggregates(generation, &bounds) {
            return Ok(hit);
        }
        let aggregates = Arc::new(self.read_aggregates(&bounds, row_limit, &[])?);
        self.store_aggregates(generation, bounds, Arc::clone(&aggregates));
        Ok(aggregates)
    }

    fn cached_aggregates(
        &self,
        generation: u64,
        bounds: &[(u64, u64)],
    ) -> Option<Arc<LedgerAggregates>> {
        self.analytics_cache
            .lock()
            .entries
            .iter()
            .find(|entry| entry.generation == generation && entry.bounds == bounds)
            .map(|entry| Arc::clone(&entry.aggregates))
    }

    fn store_aggregates(
        &self,
        generation: u64,
        bounds: Vec<(u64, u64)>,
        aggregates: Arc<LedgerAggregates>,
    ) {
        let mut cache = self.analytics_cache.lock();
        cache.reads += 1;
        cache
            .entries
            .retain(|entry| entry.generation == generation && entry.bounds != bounds);
        cache.entries.push_front(CacheEntry {
            generation,
            bounds,
            aggregates,
        });
        cache.entries.truncate(CACHE_ENTRIES);
    }

    fn read_aggregates(
        &self,
        bounds: &[(u64, u64)],
        row_limit: usize,
        splits: &[UnitSplit],
    ) -> Result<LedgerAggregates, String> {
        self.note_read();
        let conn = self.conn.lock();
        let coverage = read_coverage(&conn)?;
        if bounds.is_empty() {
            return Ok(LedgerAggregates {
                coverage,
                ..Default::default()
            });
        }
        Ok(LedgerAggregates {
            coverage,
            tokens: read_token_rows(&conn, bounds, row_limit, splits)?,
            tabs: read_tab_rows(&conn, bounds, row_limit)?,
        })
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn analytics_reads(&self) -> u64 {
        self.analytics_cache.lock().reads
    }

    pub fn compare_token_rows(
        &self,
        start_ts: u64,
        end_ts: u64,
    ) -> Result<Vec<CompareTokenRow>, String> {
        self.note_read();
        let conn = self.conn.lock();
        read_compare_token_rows(&conn, start_ts, end_ts, MAX_AGGREGATE_ROWS)
    }

    pub fn bounce_task_rows(
        &self,
        start_ts: u64,
        end_ts: u64,
    ) -> Result<Vec<BounceTaskRow>, String> {
        self.note_read();
        let conn = self.conn.lock();
        read_bounce_task_rows(&conn, start_ts, end_ts, MAX_AGGREGATE_ROWS)
    }

    pub fn quality_minus_rows(
        &self,
        start_ts: u64,
        end_ts: u64,
    ) -> Result<Vec<QualityMinusRow>, String> {
        self.note_read();
        let conn = self.conn.lock();
        read_quality_minus_rows(&conn, start_ts, end_ts, MAX_AGGREGATE_ROWS)
    }

    pub fn owner_message_units(
        &self,
        start_ts: u64,
        end_ts: u64,
    ) -> Result<Vec<OwnerMessageUnit>, String> {
        self.note_read();
        let conn = self.conn.lock();
        read_owner_message_units(&conn, start_ts, end_ts, MAX_AGGREGATE_ROWS)
    }
}

/// Stamped once, by the migration that starts recording each figure.
pub(super) fn stamp_ledger_marks(conn: &Connection) -> rusqlite::Result<()> {
    for mark in LEDGER_MARKS {
        conn.execute(
            "INSERT OR IGNORE INTO kpi_ledger_marks (mark, since_ts)
             VALUES (?1, CAST(strftime('%s', 'now') AS INTEGER))",
            params![mark],
        )?;
    }
    Ok(())
}

fn read_coverage(conn: &Connection) -> Result<LedgerCoverage, String> {
    let (first, last) = conn
        .query_row("SELECT MIN(ts), MAX(ts) FROM kpi_events", [], |r| {
            Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?))
        })
        .map_err(|e| format!("kpi analytics coverage: {e}"))?;
    let mark = |name: &str| -> Result<Option<u64>, String> {
        conn.query_row(
            "SELECT since_ts FROM kpi_ledger_marks WHERE mark = ?1",
            params![name],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map(|since| since.map(|ts| ts as u64))
        .map_err(|e| format!("kpi analytics mark {name}: {e}"))
    };
    // A clean cutoff is the true start of recording: nothing earlier counts as recorded.
    let cutoff = mark(super::usage_fact::CLEAN_MARK)?;
    let clamp = |since: Option<u64>| match (since, cutoff) {
        (Some(since), Some(cutoff)) => Some(since.max(cutoff)),
        (since, _) => since,
    };
    Ok(LedgerCoverage {
        first_recorded_at: clamp(first.map(|ts| ts as u64)),
        last_recorded_at: last.map(|ts| ts as u64),
        workspace_recorded_since: clamp(mark(WORKSPACE_RECORDED_SINCE)?),
        tabs_counted_since: clamp(mark(TABS_COUNTED_SINCE)?),
    })
}

/// Buckets join as a literal table so each row is charged to the one bucket its own
/// timestamp falls in; the `(kind, ts)` index bounds the scan to the range.
fn grouped_query(
    bounds: &[(u64, u64)],
    kind: KpiEventKind,
    select: &str,
    group: &str,
    row_limit: usize,
) -> (String, Vec<Value>) {
    let rows = vec!["(?, ?, ?)"; bounds.len()].join(", ");
    let sql = format!(
        "WITH buckets(idx, start_ts, end_ts) AS (VALUES {rows})
         SELECT buckets.idx, {select}
         FROM buckets
         JOIN kpi_events e ON e.ts >= buckets.start_ts AND e.ts < buckets.end_ts
         WHERE e.kind = ? AND e.ts >= ? AND e.ts < ?
         GROUP BY buckets.idx, {group}
         LIMIT ?"
    );
    let mut values = Vec::with_capacity(bounds.len() * 3 + 4);
    for (index, (start, end)) in bounds.iter().enumerate() {
        values.push(Value::Integer(index as i64));
        values.push(Value::Integer(*start as i64));
        values.push(Value::Integer(*end as i64));
    }
    let range_start = bounds.iter().map(|(start, _)| *start).min().unwrap_or(0);
    let range_end = bounds.iter().map(|(_, end)| *end).max().unwrap_or(0);
    values.push(Value::Text(kind.label().to_string()));
    values.push(Value::Integer(range_start as i64));
    values.push(Value::Integer(range_end as i64));
    values.push(Value::Integer(row_limit as i64 + 1));
    (sql, values)
}

fn within_limit<T>(rows: Vec<T>, row_limit: usize) -> Result<Vec<T>, String> {
    if rows.len() > row_limit {
        return Err(format!(
            "the range holds more than {row_limit} grouped rows; narrow the range"
        ));
    }
    Ok(rows)
}

/// Every Overview volume comes from `usage_fact`: one response is one turn, charged
/// to the bucket its own end time (`ts_end_ms / 1000`) falls in.
fn read_token_rows(
    conn: &Connection,
    bounds: &[(u64, u64)],
    row_limit: usize,
    splits: &[UnitSplit],
) -> Result<Vec<TokenAggregateRow>, String> {
    let rows = vec!["(?, ?, ?)"; bounds.len()].join(", ");
    // A fact lands in the latest Jev split of its tab and agent unit that began before it.
    let (split_cte, unit) = if splits.is_empty() {
        (String::new(), "f.work_unit_id".to_string())
    } else {
        (
            format!(
                ", splits(tab_id, parent_unit, at_ms, split_key) AS (VALUES {})",
                vec!["(?, ?, ?, ?)"; splits.len()].join(", ")
            ),
            "COALESCE((SELECT s.split_key FROM splits s WHERE s.tab_id = f.tab_id
                         AND s.parent_unit = f.work_unit_id AND s.at_ms <= f.ts_end_ms
                       ORDER BY s.at_ms DESC LIMIT 1), f.work_unit_id)"
                .to_string(),
        )
    };
    let sql = format!(
        "WITH buckets(idx, start_ts, end_ts) AS (VALUES {rows}){split_cte}
         SELECT buckets.idx, f.provider, f.model, f.workspace_id, f.team_id, f.plan_id,
                f.role, f.effort, {unit}, COUNT(*),
                SUM(f.input_tokens), SUM(f.uncached_input_tokens), SUM(f.output_tokens),
                COUNT(f.quota_weekly_pct), COALESCE(SUM(f.quota_weekly_pct), 0.0),
                SUM(CASE WHEN f.quota_weekly_pct IS NOT NULL
                    THEN f.input_tokens + f.output_tokens ELSE 0 END),
                SUM(f.duration_ms), GROUP_CONCAT(f.ts_end_ms)
         FROM buckets
         JOIN usage_fact f ON f.ts_end_ms >= buckets.start_ts * 1000
                          AND f.ts_end_ms < buckets.end_ts * 1000
         WHERE f.ts_end_ms >= ? AND f.ts_end_ms < ?
         GROUP BY buckets.idx, f.provider, f.model, f.effort, f.role, f.workspace_id,
                  f.team_id, f.plan_id, {unit}
         LIMIT ?"
    );
    let mut values = Vec::with_capacity(bounds.len() * 3 + splits.len() * 4 + 3);
    for (index, (start, end)) in bounds.iter().enumerate() {
        values.push(Value::Integer(index as i64));
        values.push(Value::Integer(*start as i64));
        values.push(Value::Integer(*end as i64));
    }
    for split in splits {
        values.push(Value::Text(split.tab_id.clone()));
        values.push(Value::Text(split.parent_unit.clone()));
        values.push(Value::Integer(split.at_ms as i64));
        values.push(Value::Text(split.key.clone()));
    }
    let range_start = bounds.iter().map(|(start, _)| *start).min().unwrap_or(0);
    let range_end = bounds.iter().map(|(_, end)| *end).max().unwrap_or(0);
    values.push(Value::Integer(range_start as i64 * 1000));
    values.push(Value::Integer(range_end as i64 * 1000));
    values.push(Value::Integer(row_limit as i64 + 1));
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("kpi analytics usage prepare: {e}"))?;
    let rows = stmt
        .query_map(params_from_iter(values), |r| {
            let dimension = |index: usize, missing: &str| {
                r.get::<_, String>(index)
                    .map(|value| (value != missing).then_some(value))
            };
            Ok(TokenAggregateRow {
                bucket: r.get::<_, i64>(0)? as usize,
                provider: r.get(1)?,
                model: dimension(2, identity_missing::MODEL_NOT_REPORTED)?,
                workspace_id: Some(r.get(3)?),
                team_id: Some(r.get(4)?),
                plan_id: Some(r.get(5)?),
                role: dimension(6, identity_missing::NO_ROLE)?,
                effort: dimension(7, identity_missing::EFFORT_NOT_REPORTED)?,
                work_unit_id: Some(r.get(8)?),
                turns: r.get::<_, i64>(9)? as u64,
                input_tokens: r.get::<_, i64>(10)? as u64,
                uncached_input_tokens: r.get::<_, i64>(11)? as u64,
                output_tokens: r.get::<_, i64>(12)? as u64,
                quota_stamped_turns: r.get::<_, i64>(13)? as u64,
                quota_pct_sum: r.get(14)?,
                quota_stamped_tokens: r.get::<_, i64>(15)? as u64,
                duration_ms: r.get::<_, i64>(16)? as u64,
                fact_ts_ms: r
                    .get::<_, String>(17)?
                    .split(',')
                    .filter_map(|ts| ts.parse().ok())
                    .collect(),
            })
        })
        .map_err(|e| format!("kpi analytics usage query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi analytics usage row: {e}"))?;
    within_limit(rows, row_limit)
}

fn read_compare_token_rows(
    conn: &Connection,
    start_ts: u64,
    end_ts: u64,
    row_limit: usize,
) -> Result<Vec<CompareTokenRow>, String> {
    let sql = "SELECT e.task_id, e.tab_id, e.provider, e.model, e.role,
                      COALESCE(SUM(e.input_tokens), 0), COALESCE(SUM(e.output_tokens), 0)
               FROM kpi_events e
               WHERE e.kind = ?1 AND e.ts >= ?2 AND e.ts < ?3 AND e.task_id IS NOT NULL
               GROUP BY e.task_id, e.tab_id, e.provider, e.model, e.role
               LIMIT ?4";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("kpi compare token prepare: {e}"))?;
    let rows = stmt
        .query_map(
            params![
                KpiEventKind::TokenUsage.label(),
                start_ts as i64,
                end_ts as i64,
                row_limit as i64 + 1
            ],
            |r| {
                Ok(CompareTokenRow {
                    task_id: r.get::<_, String>(0)?,
                    tab_id: r.get(1)?,
                    provider: r.get(2)?,
                    model: r.get(3)?,
                    role: r.get(4)?,
                    input_tokens: r.get::<_, i64>(5)? as u64,
                    output_tokens: r.get::<_, i64>(6)? as u64,
                })
            },
        )
        .map_err(|e| format!("kpi compare token query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi compare token row: {e}"))?;
    within_limit(rows, row_limit)
}

fn read_bounce_task_rows(
    conn: &Connection,
    start_ts: u64,
    end_ts: u64,
    row_limit: usize,
) -> Result<Vec<BounceTaskRow>, String> {
    let sql = "SELECT e.task_id, e.role, e.provider, e.model, e.workspace_id, e.team_id,
                      e.plan_id, e.effort, e.work_unit_id, e.quota_weekly_pct, e.duration_ms
               FROM kpi_events e
               WHERE e.kind = ?1 AND e.ts >= ?2 AND e.ts < ?3 AND e.task_id IS NOT NULL
               LIMIT ?4";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("kpi bounce task prepare: {e}"))?;
    let rows = stmt
        .query_map(
            params![
                KpiEventKind::Bounce.label(),
                start_ts as i64,
                end_ts as i64,
                row_limit as i64 + 1
            ],
            |r| {
                let duration_ms: Option<i64> = r.get(10)?;
                Ok(BounceTaskRow {
                    task_id: r.get::<_, String>(0)?,
                    role: r.get(1)?,
                    provider: r.get(2)?,
                    model: r.get(3)?,
                    workspace_id: r.get(4)?,
                    team_id: r.get(5)?,
                    plan_id: r.get(6)?,
                    effort: r.get(7)?,
                    work_unit_id: r.get(8)?,
                    quota_weekly_pct: r.get(9)?,
                    duration_ms: duration_ms.map(|ms| ms as u64),
                })
            },
        )
        .map_err(|e| format!("kpi bounce task query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi bounce task row: {e}"))?;
    within_limit(rows, row_limit)
}

fn read_quality_minus_rows(
    conn: &Connection,
    start_ts: u64,
    end_ts: u64,
    row_limit: usize,
) -> Result<Vec<QualityMinusRow>, String> {
    // Columns are identity only — never select message/body text.
    let sql = "SELECT e.tab_id, e.role, e.provider, e.model, e.workspace_id, e.team_id,
                      e.plan_id, e.effort, e.work_unit_id, e.quota_weekly_pct, e.duration_ms,
                      e.dedup_key, e.ts
               FROM kpi_events e
               WHERE e.kind = ?1 AND e.ts >= ?2 AND e.ts < ?3
               LIMIT ?4";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("kpi quality minus prepare: {e}"))?;
    let rows = stmt
        .query_map(
            params![
                KpiEventKind::QualityMinus.label(),
                start_ts as i64,
                end_ts as i64,
                row_limit as i64 + 1
            ],
            |r| {
                let column_effort: Option<String> = r.get(7)?;
                let duration_ms: Option<i64> = r.get(10)?;
                let dedup: Option<String> = r.get(11)?;
                let effort = column_effort
                    .or_else(|| dedup.as_deref().and_then(quality_minus_effort_from_dedup));
                let reason = dedup
                    .as_deref()
                    .and_then(quality_minus_reason_from_dedup)
                    .unwrap_or_else(|| "correction".into());
                Ok(QualityMinusRow {
                    ts: r.get::<_, i64>(12)? as u64,
                    tab_id: r.get::<_, String>(0)?,
                    role: r.get(1)?,
                    provider: r.get(2)?,
                    model: r.get(3)?,
                    workspace_id: r.get(4)?,
                    team_id: r.get(5)?,
                    plan_id: r.get(6)?,
                    effort,
                    work_unit_id: r.get(8)?,
                    quota_weekly_pct: r.get(9)?,
                    duration_ms: duration_ms.map(|ms| ms as u64),
                    reason,
                })
            },
        )
        .map_err(|e| format!("kpi quality minus query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi quality minus row: {e}"))?;
    within_limit(rows, row_limit)
}

pub(super) fn read_owner_message_units(
    conn: &Connection,
    start_ts: u64,
    end_ts: u64,
    row_limit: usize,
) -> Result<Vec<OwnerMessageUnit>, String> {
    let sql = "SELECT e.id, e.tab_id, e.provider, e.model, e.role, e.ts,
                      e.workspace_id, e.team_id, e.plan_id, e.effort, e.work_unit_id,
                      j.unit_id IS NOT NULL, j.bounce, j.continuity, j.reason
               FROM kpi_events e
               LEFT JOIN kpi_unit_judgments j ON j.unit_id = 'owner:' || e.id
                    AND j.request_version = ?5
               WHERE e.kind = ?1 AND e.ts >= ?2 AND e.ts < ?3
                 AND (e.task_id IS NULL OR e.task_id = '')
               LIMIT ?4";
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("kpi owner message prepare: {e}"))?;
    let rows = stmt
        .query_map(
            params![
                KpiEventKind::Send.label(),
                start_ts as i64,
                end_ts as i64,
                row_limit as i64 + 1,
                unit_judgments::JUDGMENT_REQUEST_VERSION
            ],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, i64>(5)? as u64,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    unit_judgments::stored_judgment(
                        r.get::<_, bool>(11)?,
                        r.get::<_, Option<i64>>(12)?,
                        r.get::<_, Option<String>>(13)?,
                        r.get::<_, Option<String>>(14)?,
                    ),
                ))
            },
        )
        .map_err(|e| format!("kpi owner message query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi owner message row: {e}"))?;
    let units = within_limit(rows, row_limit)?
        .into_iter()
        .filter(|row| owner_message_role(row.4.as_deref()))
        .map(
            |(
                id,
                tab_id,
                provider,
                model,
                role,
                ts,
                workspace_id,
                team_id,
                plan_id,
                effort,
                work_unit_id,
                (jev_judgment, judgment_state),
            )| {
                // Main (and any row) with a missing team keeps the explicit no_team fact.
                let team_id = Some(
                    team_id
                        .filter(|id| !id.is_empty())
                        .unwrap_or_else(|| identity_missing::NO_TEAM.to_string()),
                );
                OwnerMessageUnit {
                    unit_id: format!("owner:{id}"),
                    tab_id,
                    provider,
                    model,
                    role,
                    ts,
                    workspace_id,
                    team_id,
                    plan_id,
                    effort,
                    work_unit_id,
                    jev_judgment,
                    judgment_state,
                }
            },
        )
        .collect();
    Ok(units)
}

fn read_tab_rows(
    conn: &Connection,
    bounds: &[(u64, u64)],
    row_limit: usize,
) -> Result<Vec<TabCreatedAggregateRow>, String> {
    let (sql, values) = grouped_query(
        bounds,
        KpiEventKind::TabCreated,
        "e.tab_kind, e.workspace_id, COUNT(*)",
        "e.tab_kind, e.workspace_id",
        row_limit,
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("kpi analytics tab prepare: {e}"))?;
    let rows = stmt
        .query_map(params_from_iter(values), |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| format!("kpi analytics tab query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("kpi analytics tab row: {e}"))?;
    Ok(within_limit(rows, row_limit)?
        .into_iter()
        .filter_map(|(bucket, kind, workspace_id, count)| {
            let Some(tab_kind) = kind.as_deref().and_then(TabCreatedKind::parse) else {
                log::warn!("[kpi] {count} tab_created rows with kind {kind:?} were not counted");
                return None;
            };
            Some(TabCreatedAggregateRow {
                bucket: bucket as usize,
                tab_kind,
                workspace_id,
                count: count as u64,
            })
        })
        .collect())
}

#[cfg(test)]
mod tests;

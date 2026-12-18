//! Flat per-response fact table and its single validated writer. Incomplete candidates
//! land only in `usage_reject` with a stable reason; `kpi_events` lifecycle kinds never
//! reach `usage_fact`, so its volumes are token volumes only.

use rusqlite::{params, Connection};

use super::{identity_missing, KpiEventInput, KpiEventKind, KpiLedger};

mod audit;
mod clean;
mod transcript;

pub use audit::{TranscriptCoverage, UsageAuditCheck, UsageAuditReport};
pub(super) use clean::load_clean_cutoff;
pub(super) use clean::CLEAN_MARK;
pub(super) use clean::UNSET_CLEAN_CUTOFF;
pub use clean::{CleanHistoryError, CleanHistoryOutcome};
pub use transcript::{REASON_NO_TRANSCRIPT, REASON_UNATTRIBUTED};

pub(super) const USAGE_FACT_SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS unit (
        unit_id      TEXT PRIMARY KEY,
        plan_id      TEXT NOT NULL,
        team_id      TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        first_ts_ms  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_fact (
        provider              TEXT NOT NULL,
        session_id            TEXT NOT NULL,
        response_id           TEXT NOT NULL,
        ts_start_ms           INTEGER NOT NULL,
        ts_end_ms             INTEGER NOT NULL,
        duration_ms           INTEGER NOT NULL CHECK (duration_ms > 0),
        model                 TEXT NOT NULL,
        effort                TEXT NOT NULL,
        workspace_id          TEXT NOT NULL,
        team_id               TEXT NOT NULL,
        plan_id               TEXT NOT NULL,
        work_unit_id          TEXT NOT NULL REFERENCES unit(unit_id),
        role                  TEXT NOT NULL,
        tab_id                TEXT NOT NULL,
        input_tokens          INTEGER NOT NULL,
        uncached_input_tokens INTEGER NOT NULL,
        output_tokens         INTEGER NOT NULL,
        quota_weekly_pct      REAL,
        PRIMARY KEY (provider, session_id, response_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_usage_fact_ts ON usage_fact(ts_end_ms);
    CREATE INDEX IF NOT EXISTS idx_usage_fact_unit ON usage_fact(work_unit_id);
    CREATE TABLE IF NOT EXISTS usage_reject (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        rejected_ts INTEGER NOT NULL,
        provider    TEXT NOT NULL,
        tab_id      TEXT NOT NULL,
        session_id  TEXT NOT NULL DEFAULT '',
        response_id TEXT NOT NULL DEFAULT '',
        reason      TEXT NOT NULL,
        UNIQUE (provider, tab_id, session_id, response_id, reason)
    );
"#;

/// One provider response awaiting validation. `session_id`/`response_id` are the
/// provider-side identity; the envelope fields come from the attributed token event.
#[derive(Debug, Clone, PartialEq)]
pub struct UsageCandidate {
    pub event: KpiEventInput,
    pub session_id: Option<String>,
    pub response_id: Option<String>,
    /// The response's own last stamp when known to the millisecond; otherwise the
    /// event's whole second stands in.
    pub ts_end_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UsageWrite {
    Fact,
    Rejected(&'static str),
    /// The response ended before the history clean cutoff; nothing is written.
    BeforeCleanCutoff,
}

fn present(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

struct Valid<'a> {
    session_id: &'a str,
    response_id: &'a str,
    model: &'a str,
    effort: &'a str,
    role: &'a str,
    workspace_id: &'a str,
    team_id: &'a str,
    plan_id: &'a str,
    work_unit_id: &'a str,
    duration_ms: i64,
    input: i64,
    uncached_input: i64,
    output: i64,
}

/// First missing required field, in a fixed order so a reason is stable per fixture.
fn validate(candidate: &UsageCandidate) -> Result<Valid<'_>, &'static str> {
    let event = &candidate.event;
    if event.provider.trim().is_empty() {
        return Err("provider");
    }
    if event.provider == identity_missing::PROVIDER_NOT_REPORTED {
        return Err("provider_not_reported");
    }
    let session_id = present(candidate.session_id.as_deref()).ok_or("session_id")?;
    let response_id = present(candidate.response_id.as_deref()).ok_or("response_id")?;
    let model = present(event.model.as_deref()).ok_or("model")?;
    if model == identity_missing::MODEL_NOT_REPORTED {
        return Err("model_not_reported");
    }
    let effort = present(event.effort.as_deref()).ok_or("effort")?;
    if effort == identity_missing::EFFORT_NOT_REPORTED {
        return Err("effort_not_reported");
    }
    let role = present(event.role.as_deref()).ok_or("role")?;
    if role == identity_missing::NO_ROLE {
        return Err("role_not_reported");
    }
    let workspace_id = present(event.workspace_id.as_deref()).ok_or("workspace_id")?;
    let team_id = present(event.team_id.as_deref()).ok_or("team_id")?;
    let plan_id = present(event.plan_id.as_deref()).ok_or("plan_id")?;
    let work_unit_id = present(event.work_unit_id.as_deref()).ok_or("work_unit_id")?;
    let duration_ms = event
        .duration_ms
        .filter(|ms| *ms > 0)
        .ok_or("duration_ms")?;
    let tokens = event.tokens.filter(|t| t.total() > 0).ok_or("tokens")?;
    Ok(Valid {
        session_id,
        response_id,
        model,
        effort,
        role,
        workspace_id,
        team_id,
        plan_id,
        work_unit_id,
        duration_ms: duration_ms as i64,
        input: tokens.input as i64,
        uncached_input: tokens.uncached_input as i64,
        output: tokens.output as i64,
    })
}

impl KpiLedger {
    /// The only writer of `usage_fact` and `usage_reject`. Lifecycle kinds are an error,
    /// not a reject: they are not usage candidates at all.
    pub fn record_usage_candidate(&self, candidate: &UsageCandidate) -> Result<UsageWrite, String> {
        self.write_usage_candidate(candidate, None, false)
    }

    /// Rebuild path: the transcript's re-derived figures replace the stored fact,
    /// including a shorter duration. Live re-reads keep [`Self::record_usage_candidate`],
    /// which merges, because a later partial of the same response must not shrink a
    /// larger observation that already landed.
    pub fn record_rebuilt_usage_candidate(
        &self,
        candidate: &UsageCandidate,
    ) -> Result<UsageWrite, String> {
        self.write_usage_candidate(candidate, None, true)
    }

    /// For a caller-side gate the ledger cannot see (e.g. the settle quota stamp):
    /// the candidate is rejected with that reason regardless of its fields.
    pub fn reject_usage_candidate(
        &self,
        candidate: &UsageCandidate,
        reason: &'static str,
    ) -> Result<UsageWrite, String> {
        self.write_usage_candidate(candidate, Some(reason), false)
    }

    fn write_usage_candidate(
        &self,
        candidate: &UsageCandidate,
        refused: Option<&'static str>,
        replace: bool,
    ) -> Result<UsageWrite, String> {
        if candidate.event.kind != KpiEventKind::TokenUsage {
            return Err("usage candidates must be token_usage events".into());
        }
        let ended_secs = candidate
            .ts_end_ms
            .map_or(candidate.event.timestamp, |ms| ms / 1000);
        if self.before_clean_cutoff(ended_secs) {
            return Ok(UsageWrite::BeforeCleanCutoff);
        }
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("usage fact transaction: {e}"))?;
        let outcome = match refused.map_or_else(|| validate(candidate), |r| Err(r)) {
            Ok(valid) => {
                insert_fact(&tx, &candidate.event, candidate.ts_end_ms, &valid, replace)?;
                clear_reject(&tx, &candidate.event.provider, &valid)?;
                UsageWrite::Fact
            }
            Err(reason) => {
                insert_reject(&tx, candidate, reason)?;
                UsageWrite::Rejected(reason)
            }
        };
        tx.commit().map_err(|e| format!("usage fact commit: {e}"))?;
        self.committed();
        Ok(outcome)
    }

    pub fn usage_fact_count(&self) -> Result<u64, String> {
        count(&self.conn.lock(), "SELECT COUNT(*) FROM usage_fact")
    }

    pub fn usage_reject_count(&self) -> Result<u64, String> {
        count(&self.conn.lock(), "SELECT COUNT(*) FROM usage_reject")
    }

    /// `(reason, rows)` for the audit; most frequent first.
    pub fn usage_reject_counts_by_reason(&self) -> Result<Vec<(String, u64)>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare("SELECT reason, COUNT(*) FROM usage_reject GROUP BY reason ORDER BY 2 DESC, 1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|e| e.to_string())
    }
}

fn count(conn: &Connection, sql: &str) -> Result<u64, String> {
    conn.query_row(sql, [], |r| r.get::<_, i64>(0))
        .map(|n| n as u64)
        .map_err(|e| e.to_string())
}

/// A live repeat keeps its largest figure per field, as streamed usage grows.
/// A rebuild replaces duration, timestamps, tokens and quota with the re-derived row.
fn insert_fact(
    conn: &Connection,
    event: &KpiEventInput,
    ts_end_ms: Option<u64>,
    v: &Valid<'_>,
    replace: bool,
) -> Result<(), String> {
    let ts_end_ms = ts_end_ms
        .map(|ms| ms as i64)
        .unwrap_or_else(|| (event.timestamp as i64).saturating_mul(1000));
    conn.execute(
        "INSERT OR IGNORE INTO unit (unit_id, plan_id, team_id, workspace_id, first_ts_ms)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            v.work_unit_id,
            v.plan_id,
            v.team_id,
            v.workspace_id,
            ts_end_ms
        ],
    )
    .map_err(|e| format!("usage unit insert: {e}"))?;
    conn.execute(
        "INSERT INTO usage_fact (
            provider, session_id, response_id, ts_start_ms, ts_end_ms, duration_ms, model,
            effort, workspace_id, team_id, plan_id, work_unit_id, role, tab_id,
            input_tokens, uncached_input_tokens, output_tokens, quota_weekly_pct
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT(provider, session_id, response_id) DO UPDATE SET
            duration_ms = CASE WHEN ?19 THEN excluded.duration_ms
                ELSE MAX(duration_ms, excluded.duration_ms) END,
            ts_end_ms = CASE WHEN ?19 THEN excluded.ts_end_ms
                ELSE MAX(ts_end_ms, excluded.ts_end_ms) END,
            ts_start_ms = CASE WHEN ?19 THEN excluded.ts_end_ms - excluded.duration_ms
                ELSE MAX(ts_end_ms, excluded.ts_end_ms)
                    - MAX(duration_ms, excluded.duration_ms) END,
            input_tokens = CASE WHEN ?19 THEN excluded.input_tokens
                ELSE MAX(input_tokens, excluded.input_tokens) END,
            uncached_input_tokens = CASE WHEN ?19 THEN excluded.uncached_input_tokens
                ELSE MAX(uncached_input_tokens, excluded.uncached_input_tokens) END,
            output_tokens = CASE WHEN ?19 THEN excluded.output_tokens
                ELSE MAX(output_tokens, excluded.output_tokens) END,
            model = CASE WHEN ?19 THEN excluded.model ELSE model END,
            effort = CASE WHEN ?19 THEN excluded.effort ELSE effort END,
            workspace_id = CASE WHEN ?19 THEN excluded.workspace_id ELSE workspace_id END,
            team_id = CASE WHEN ?19 THEN excluded.team_id ELSE team_id END,
            plan_id = CASE WHEN ?19 THEN excluded.plan_id ELSE plan_id END,
            work_unit_id = CASE WHEN ?19 THEN excluded.work_unit_id ELSE work_unit_id END,
            role = CASE WHEN ?19 THEN excluded.role ELSE role END,
            tab_id = CASE WHEN ?19 THEN excluded.tab_id ELSE tab_id END,
            quota_weekly_pct = excluded.quota_weekly_pct",
        params![
            event.provider,
            v.session_id,
            v.response_id,
            ts_end_ms.saturating_sub(v.duration_ms),
            ts_end_ms,
            v.duration_ms,
            v.model,
            v.effort,
            v.workspace_id,
            v.team_id,
            v.plan_id,
            v.work_unit_id,
            v.role,
            event.tab_id,
            v.input,
            v.uncached_input,
            v.output,
            event.quota_weekly_pct,
            replace,
        ],
    )
    .map_err(|e| format!("usage fact insert: {e}"))?;
    Ok(())
}

/// A response that now has a fact is no longer rejected.
fn clear_reject(conn: &Connection, provider: &str, v: &Valid<'_>) -> Result<(), String> {
    conn.execute(
        "DELETE FROM usage_reject WHERE provider = ?1 AND session_id = ?2 AND response_id = ?3",
        params![provider, v.session_id, v.response_id],
    )
    .map_err(|e| format!("usage reject clear: {e}"))?;
    Ok(())
}

fn insert_reject(
    conn: &Connection,
    candidate: &UsageCandidate,
    reason: &str,
) -> Result<(), String> {
    let event = &candidate.event;
    conn.execute(
        "INSERT OR IGNORE INTO usage_reject
            (rejected_ts, provider, tab_id, session_id, response_id, reason)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            event.timestamp as i64,
            event.provider,
            event.tab_id,
            present(candidate.session_id.as_deref()).unwrap_or(""),
            present(candidate.response_id.as_deref()).unwrap_or(""),
            reason,
        ],
    )
    .map_err(|e| format!("usage reject insert: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests;

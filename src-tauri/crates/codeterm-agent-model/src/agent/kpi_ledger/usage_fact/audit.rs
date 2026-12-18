//! Read-only gate over `usage_fact`: the exact rebuild is only trusted when every check
//! here comes back with zero violations.

use rusqlite::Connection;
use serde::Serialize;

use crate::agent::kpi_ledger::{identity_missing, KpiEventKind, KpiLedger};

/// A single provider response longer than this is a clock artifact, not a turn.
pub const MAX_TURN_DURATION_MS: i64 = 60 * 60 * 1000;
/// A unit with more responses or a wider span than this is a runaway attribution.
pub const MAX_UNIT_TURNS: i64 = 5_000;
pub const MAX_UNIT_SPAN_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// No model generates faster than this; a longer response claiming it has a wrong span.
pub const MAX_OUTPUT_TOKENS_PER_SEC: i64 = 1_000;
/// Short responses are too coarse for a speed bound.
pub const MIN_SPEED_CHECKED_OUTPUT_TOKENS: i64 = 200;
const EXAMPLES: usize = 5;
/// Losses are named per session, so the parity check lists more of them.
const SESSION_EXAMPLES: usize = 50;

const TEXT_COLUMNS: [&str; 11] = [
    "provider",
    "session_id",
    "response_id",
    "model",
    "effort",
    "workspace_id",
    "team_id",
    "plan_id",
    "work_unit_id",
    "role",
    "tab_id",
];

/// Every response one bound session source carries, as its transcript reads today.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptCoverage {
    pub provider: String,
    /// The provider session the source is bound to; names the session in the report.
    pub session_id: String,
    /// The `session_id` its facts and rejects are written under.
    pub fact_session: String,
    /// `(response_id, end epoch seconds)` of each token-reporting response.
    pub responses: Vec<(String, u64)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UsageAuditCheck {
    pub name: &'static str,
    pub violations: u64,
    pub examples: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UsageAuditReport {
    pub passed: bool,
    pub facts: u64,
    pub rejects: u64,
    pub reject_reasons: Vec<(String, u64)>,
    pub checks: Vec<UsageAuditCheck>,
    /// Bound sessions the parity check could not read, one line per cause with its
    /// session count. Named, never fatal: every other source is still checked.
    pub unchecked: Vec<String>,
}

impl KpiLedger {
    pub fn usage_audit(&self) -> Result<UsageAuditReport, String> {
        self.usage_audit_with(&[])
    }

    /// Ledger checks plus per-source parity: each transcript response ending at or after
    /// the clean cutoff must have exactly one fact or a documented reject.
    pub fn usage_audit_with(
        &self,
        transcripts: &[TranscriptCoverage],
    ) -> Result<UsageAuditReport, String> {
        let (facts, rejects, checks) = {
            let conn = self.conn.lock();
            let transcript_check =
                transcript_parity(&conn, transcripts, self.cached_clean_cutoff())?;
            let empty = TEXT_COLUMNS
                .iter()
                .map(|column| format!("TRIM({column}) = ''"))
                .collect::<Vec<_>>()
                .join(" OR ");
            let checks = vec![
                check(
                    &conn,
                    "empty_required_fields",
                    &format!(
                        "SELECT response_id FROM usage_fact WHERE {empty}
                         OR duration_ms <= 0 OR input_tokens < 0 OR uncached_input_tokens < 0
                         OR output_tokens < 0 OR input_tokens + output_tokens = 0",
                    ),
                    [],
                )?,
                check(
                    &conn,
                    "identity_sentinel_stored",
                    &format!(
                        "SELECT response_id || ' ' || provider || '/' || model || '/' || effort
                             || '/' || role FROM usage_fact
                         WHERE provider = '{}' OR model = '{}' OR effort = '{}' OR role = '{}'",
                        identity_missing::PROVIDER_NOT_REPORTED,
                        identity_missing::MODEL_NOT_REPORTED,
                        identity_missing::EFFORT_NOT_REPORTED,
                        identity_missing::NO_ROLE,
                    ),
                    [],
                )?,
                check(
                    &conn,
                    "span_differs_from_duration",
                    "SELECT response_id || ' span=' || (ts_end_ms - ts_start_ms) || 'ms duration='
                            || duration_ms || 'ms' FROM usage_fact
                     WHERE ts_end_ms - ts_start_ms != duration_ms",
                    [],
                )?,
                check(
                    &conn,
                    "turn_duration_above_threshold",
                    "SELECT response_id || ' ' || duration_ms || 'ms' FROM usage_fact
                     WHERE duration_ms > ?1",
                    [MAX_TURN_DURATION_MS],
                )?,
                check(
                    &conn,
                    "impossible_generation_speed",
                    "SELECT response_id || ' ' || output_tokens || 'tok/' || duration_ms || 'ms'
                     FROM usage_fact
                     WHERE output_tokens > ?1 AND output_tokens * 1000 > ?2 * duration_ms",
                    [MIN_SPEED_CHECKED_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS_PER_SEC],
                )?,
                check(
                    &conn,
                    "child_outside_parent_unit",
                    "SELECT f.response_id FROM usage_fact f
                     LEFT JOIN unit u ON u.unit_id = f.work_unit_id
                     WHERE u.unit_id IS NULL OR u.plan_id != f.plan_id
                        OR u.team_id != f.team_id OR u.workspace_id != f.workspace_id",
                    [],
                )?,
                check(
                    &conn,
                    "fact_differs_from_overview_input",
                    "SELECT f.response_id FROM usage_fact f
                     JOIN kpi_events e ON e.kind = ?1 AND e.dedup_key = f.response_id
                     WHERE COALESCE(e.input_tokens, 0) != f.input_tokens
                        OR COALESCE(e.uncached_input_tokens, 0) != f.uncached_input_tokens
                        OR COALESCE(e.output_tokens, 0) != f.output_tokens",
                    [KpiEventKind::TokenUsage.label()],
                )?,
                check(
                    &conn,
                    "anomalous_unit",
                    "SELECT work_unit_id || ' turns=' || COUNT(*) || ' span_ms='
                            || (MAX(ts_end_ms) - MIN(ts_start_ms))
                     FROM usage_fact GROUP BY work_unit_id
                     HAVING COUNT(*) > ?1 OR MAX(ts_end_ms) - MIN(ts_start_ms) > ?2",
                    [MAX_UNIT_TURNS, MAX_UNIT_SPAN_MS],
                )?,
                transcript_check,
            ];
            (
                super::count(&conn, "SELECT COUNT(*) FROM usage_fact")?,
                super::count(&conn, "SELECT COUNT(*) FROM usage_reject")?,
                checks,
            )
        };
        Ok(UsageAuditReport {
            passed: checks.iter().all(|check| check.violations == 0),
            facts,
            rejects,
            reject_reasons: self.usage_reject_counts_by_reason()?,
            checks,
            unchecked: Vec::new(),
        })
    }
}

/// One violation per session whose transcript holds responses with neither a fact nor
/// a reject; the example names the session and its counts.
fn transcript_parity(
    conn: &Connection,
    transcripts: &[TranscriptCoverage],
    clean_cutoff: Option<u64>,
) -> Result<UsageAuditCheck, String> {
    const NAME: &str = "transcript_responses_unaccounted";
    let failed = |e: rusqlite::Error| format!("{NAME}: {e}");
    let mut fact = conn
        .prepare(
            "SELECT 1 FROM usage_fact
             WHERE provider = ?1 AND session_id = ?2 AND response_id = ?3",
        )
        .map_err(failed)?;
    let mut reject = conn
        .prepare(
            "SELECT 1 FROM usage_reject
             WHERE provider = ?1 AND session_id IN (?2, '') AND response_id = ?3",
        )
        .map_err(failed)?;
    let mut mismatched: Vec<(u64, String)> = Vec::new();
    for source in transcripts {
        let (mut total, mut facts, mut rejects) = (0u64, 0u64, 0u64);
        for (response_id, ended_secs) in &source.responses {
            if clean_cutoff.is_some_and(|cutoff| *ended_secs < cutoff) {
                continue;
            }
            total += 1;
            let bound = rusqlite::params![source.provider, source.fact_session, response_id];
            if fact.exists(bound).map_err(failed)? {
                facts += 1;
            } else if reject.exists(bound).map_err(failed)? {
                rejects += 1;
            }
        }
        let missing = total - facts - rejects;
        if missing > 0 {
            mismatched.push((
                missing,
                format!(
                    "{}/{}: transcript={total} facts={facts} rejects={rejects} missing={missing}",
                    source.provider, source.session_id
                ),
            ));
        }
    }
    mismatched.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(UsageAuditCheck {
        name: NAME,
        violations: mismatched.len() as u64,
        examples: mismatched
            .into_iter()
            .take(SESSION_EXAMPLES)
            .map(|(_, example)| example)
            .collect(),
    })
}

fn check(
    conn: &Connection,
    name: &'static str,
    sql: &str,
    params: impl rusqlite::Params,
) -> Result<UsageAuditCheck, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| format!("{name}: {e}"))?;
    let rows = stmt
        .query_map(params, |r| r.get::<_, String>(0))
        .map_err(|e| format!("{name}: {e}"))?;
    let mut violations = 0u64;
    let mut examples = Vec::new();
    for row in rows {
        let row = row.map_err(|e| format!("{name}: {e}"))?;
        violations += 1;
        if examples.len() < EXAMPLES {
            examples.push(row);
        }
    }
    Ok(UsageAuditCheck {
        name,
        violations,
        examples,
    })
}

//! Jev judgments of owner-message units, written once by the background pass and only
//! read by analytics queries. A row exists per judged unit: the answers, or the reason
//! there are none. A unit without a row is "not judged yet".

use std::sync::atomic::Ordering;

use codeterm_plan::service_plan::state::analytics::{
    owner_message_role, JevUnitJudgment, OwnerMessageUnit, TaskContinuity,
};
use rusqlite::params;

use super::analytics::{self, MAX_AGGREGATE_ROWS};
use super::KpiLedger;

pub(super) const UNIT_JUDGMENTS_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS kpi_unit_judgments (
        unit_id TEXT PRIMARY KEY,
        bounce INTEGER,
        continuity TEXT,
        reason TEXT,
        judged_at INTEGER NOT NULL,
        request_version INTEGER NOT NULL);";

/// Version of the question set and context Jev is given. Bump it when the request
/// changes: rows from an older version count as "not judged yet" and are judged once more.
pub const JUDGMENT_REQUEST_VERSION: i64 = 4;

/// Creates the table. Rows written before versioning came from a request that carried no
/// message context, so they are not judgments: that table is dropped, not migrated.
pub(super) fn init_schema(conn: &rusqlite::Connection) -> rusqlite::Result<()> {
    conn.execute_batch(UNIT_JUDGMENTS_SCHEMA)?;
    let versioned: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM pragma_table_info('kpi_unit_judgments') WHERE name = 'request_version'",
        [],
        |r| r.get(0),
    )?;
    if !versioned {
        conn.execute_batch(&format!(
            "DROP TABLE kpi_unit_judgments; {UNIT_JUDGMENTS_SCHEMA}"
        ))?;
    }
    Ok(())
}

/// Judged-unit counts for an owner-message range; the rest are "not judged yet".
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UnitJudgmentCounts {
    pub total: u64,
    pub judged: u64,
    pub failed: u64,
}

/// Releases the single-flight flag on drop, so a panicking pass cannot wedge judging.
pub struct JudgingPass<'a>(&'a KpiLedger);

impl Drop for JudgingPass<'_> {
    fn drop(&mut self) {
        self.0.judging.store(false, Ordering::Release);
    }
}

impl KpiLedger {
    /// At most one judging pass runs; `None` while another holds it.
    pub fn begin_judging_pass(&self) -> Option<JudgingPass<'_>> {
        self.judging
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| JudgingPass(self))
    }

    /// Oldest-first owner-message units with no stored judgment, at most `limit`.
    pub fn unjudged_owner_units(&self, limit: usize) -> Result<Vec<OwnerMessageUnit>, String> {
        self.note_read();
        let conn = self.conn.lock();
        let mut units =
            analytics::read_owner_message_units(&conn, 0, u64::MAX / 2, MAX_AGGREGATE_ROWS)?;
        units.retain(|unit| unit.judgment_state.is_none());
        units.sort_by_key(|unit| (unit.ts, unit.unit_id.clone()));
        units.truncate(limit);
        Ok(units)
    }

    /// Persists the answers, or why there are none, under the current request version.
    /// A row of the same or a newer version is never overwritten.
    pub fn record_unit_judgment(
        &self,
        unit_id: &str,
        outcome: Result<JevUnitJudgment, &str>,
    ) -> Result<(), String> {
        let (bounce, continuity, reason) = match outcome {
            Ok(j) => (
                j.bounce,
                j.continuity.map(|c| match c {
                    TaskContinuity::New => "new",
                    TaskContinuity::Same => "same",
                }),
                None,
            ),
            Err(reason) => (None, None, Some(reason)),
        };
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO kpi_unit_judgments (unit_id, bounce, continuity, reason, judged_at, request_version)
             VALUES (?1, ?2, ?3, ?4, CAST(strftime('%s', 'now') AS INTEGER), ?5)
             ON CONFLICT(unit_id) DO UPDATE SET
                 bounce = excluded.bounce, continuity = excluded.continuity,
                 reason = excluded.reason, judged_at = excluded.judged_at,
                 request_version = excluded.request_version
             WHERE kpi_unit_judgments.request_version < excluded.request_version",
            params![unit_id, bounce, continuity, reason, JUDGMENT_REQUEST_VERSION],
        )
        .map(|_| ())
        .map_err(|e| format!("kpi unit judgment write: {e}"))
    }

    pub fn unit_judgment_counts(
        &self,
        start_ts: u64,
        end_ts: u64,
    ) -> Result<UnitJudgmentCounts, String> {
        self.note_read();
        let conn = self.conn.lock();
        let units =
            analytics::read_owner_message_units(&conn, start_ts, end_ts, MAX_AGGREGATE_ROWS)?;
        let mut counts = UnitJudgmentCounts::default();
        for unit in units
            .iter()
            .filter(|u| owner_message_role(u.role.as_deref()))
        {
            counts.total += 1;
            match (unit.judgment_state.as_ref(), unit.jev_judgment) {
                (None, _) => {}
                (Some(_), Some(_)) => counts.judged += 1,
                (Some(_), None) => counts.failed += 1,
            }
        }
        Ok(counts)
    }
}

/// Judgment columns joined onto an owner-message read: `(bounce, continuity, reason)`.
pub(super) fn stored_judgment(
    row_present: bool,
    bounce: Option<i64>,
    continuity: Option<String>,
    reason: Option<String>,
) -> (Option<JevUnitJudgment>, Option<String>) {
    if !row_present {
        return (None, None);
    }
    let continuity = match continuity.as_deref() {
        Some("new") => Some(TaskContinuity::New),
        Some("same") => Some(TaskContinuity::Same),
        _ => None,
    };
    let bounce = bounce.map(|b| b != 0);
    let judgment = (bounce.is_some() || continuity.is_some())
        .then_some(JevUnitJudgment { bounce, continuity });
    let state = reason.unwrap_or_else(|| "judged".to_string());
    (judgment, Some(state))
}

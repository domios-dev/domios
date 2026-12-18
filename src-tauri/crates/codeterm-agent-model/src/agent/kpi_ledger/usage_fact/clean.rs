//! Analytics history clean: a persistent, forward-only cutoff that the writers honor, so a
//! transcript rebuild can never resurrect what was cleared. Cursors and every other
//! table stay untouched.

use std::sync::atomic::Ordering;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::agent::kpi_ledger::KpiLedger;

pub(in crate::agent::kpi_ledger) const CLEAN_MARK: &str = "clean_started_at";
pub(in crate::agent::kpi_ledger) const UNSET_CLEAN_CUTOFF: u64 = u64::MAX;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CleanHistoryOutcome {
    /// Epoch seconds; nothing ending before it is ever recorded again.
    pub clean_started_at: u64,
    /// False when the cutoff already existed: the call changed nothing.
    pub cleaned_now: bool,
    pub snapshot: Option<String>,
    pub deleted_events: u64,
    pub deleted_facts: u64,
    pub deleted_rejects: u64,
    pub deleted_units: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CleanHistoryError {
    /// The requested cutoff would move backward or into the future; nothing changed.
    Refused(String),
    Failed(String),
}

pub(in crate::agent::kpi_ledger) fn load_clean_cutoff(
    conn: &Connection,
) -> Result<Option<u64>, String> {
    conn.query_row(
        "SELECT since_ts FROM kpi_ledger_marks WHERE mark = ?1",
        params![CLEAN_MARK],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|ts| ts.map(|ts| ts as u64))
    .map_err(|e| format!("kpi clean mark: {e}"))
}

impl KpiLedger {
    pub(in crate::agent::kpi_ledger) fn cached_clean_cutoff(&self) -> Option<u64> {
        let raw = self.clean_started_at.load(Ordering::Acquire);
        (raw != UNSET_CLEAN_CUTOFF).then_some(raw)
    }

    pub(in crate::agent::kpi_ledger) fn before_clean_cutoff(&self, timestamp_secs: u64) -> bool {
        self.cached_clean_cutoff()
            .is_some_and(|cutoff| timestamp_secs < cutoff)
    }

    pub fn clean_started_at(&self) -> Result<Option<u64>, String> {
        Ok(self.cached_clean_cutoff())
    }

    /// Snapshots the ledger beside its file, moves the cutoff forward, then removes rows
    /// older than it from the analytics tables. Without `since` the cutoff is `now` and a
    /// repeat call is a no-op; with `since` it must be later than the current cutoff and
    /// not in the future.
    pub fn clean_history(
        &self,
        now_secs: u64,
        since_secs: Option<u64>,
    ) -> Result<CleanHistoryOutcome, CleanHistoryError> {
        let failed = |e: String| CleanHistoryError::Failed(e);
        let mut conn = self.conn.lock();
        let current = self.cached_clean_cutoff();
        let cutoff = match (since_secs, current) {
            (None, Some(cutoff)) => {
                return Ok(CleanHistoryOutcome {
                    clean_started_at: cutoff,
                    cleaned_now: false,
                    snapshot: None,
                    deleted_events: 0,
                    deleted_facts: 0,
                    deleted_rejects: 0,
                    deleted_units: 0,
                })
            }
            (None, None) => now_secs,
            (Some(since), _) if since > now_secs => {
                return Err(CleanHistoryError::Refused(format!(
                    "cutoff {since} is in the future (now {now_secs})"
                )))
            }
            (Some(since), Some(cutoff)) if since <= cutoff => {
                return Err(CleanHistoryError::Refused(format!(
                    "cutoff {since} is not later than the current cutoff {cutoff}"
                )))
            }
            (Some(since), _) => since,
        };
        let snapshot = self
            .db_path
            .with_file_name(format!("kpi_ledger.pre-clean-{cutoff}.db"));
        conn.execute("VACUUM INTO ?1", params![snapshot.to_string_lossy()])
            .map_err(|e| failed(format!("kpi ledger snapshot: {e}")))?;
        let tx = conn
            .transaction()
            .map_err(|e| failed(format!("kpi clean transaction: {e}")))?;
        tx.execute(
            "INSERT INTO kpi_ledger_marks (mark, since_ts) VALUES (?1, ?2)
             ON CONFLICT(mark) DO UPDATE SET since_ts = excluded.since_ts",
            params![CLEAN_MARK, cutoff as i64],
        )
        .map_err(|e| failed(format!("kpi clean mark insert: {e}")))?;
        let cutoff_ms = (cutoff as i64).saturating_mul(1000);
        let run = |sql: &str, bound: &[i64]| -> Result<u64, CleanHistoryError> {
            tx.execute(sql, rusqlite::params_from_iter(bound))
                .map(|rows| rows as u64)
                .map_err(|e| failed(format!("kpi clean delete: {e}")))
        };
        let outcome = CleanHistoryOutcome {
            clean_started_at: cutoff,
            cleaned_now: true,
            snapshot: Some(snapshot.to_string_lossy().into_owned()),
            deleted_facts: run("DELETE FROM usage_fact WHERE ts_end_ms < ?1", &[cutoff_ms])?,
            deleted_rejects: run(
                "DELETE FROM usage_reject WHERE rejected_ts < ?1",
                &[cutoff as i64],
            )?,
            deleted_units: run(
                "DELETE FROM unit WHERE unit_id NOT IN (SELECT work_unit_id FROM usage_fact)",
                &[],
            )?,
            deleted_events: run("DELETE FROM kpi_events WHERE ts < ?1", &[cutoff as i64])?,
        };
        tx.commit()
            .map_err(|e| failed(format!("kpi clean commit: {e}")))?;
        self.clean_started_at.store(cutoff, Ordering::Release);
        drop(conn);
        self.committed_token_usage();
        Ok(outcome)
    }
}

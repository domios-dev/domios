//! Ledger side of the exact rebuild: the attributed row a transcript response is charged
//! to, and the rejection of recorded token rows that no transcript backs.

use std::collections::HashSet;

use rusqlite::{params, OptionalExtension};

use crate::agent::kpi_ledger::{KpiEventInput, KpiEventKind, KpiLedger, TokenCounts};

pub const REASON_NO_TRANSCRIPT: &str = "no_transcript";
pub const REASON_UNATTRIBUTED: &str = "unattributed";

impl KpiLedger {
    /// The recorded token row for one provider response, with the identity it carries.
    pub fn token_event_by_key(&self, key: &str) -> Result<Option<KpiEventInput>, String> {
        self.conn
            .lock()
            .query_row(
                "SELECT plan_id, task_id, tab_id, role, provider, model, ts, workspace_id,
                        team_id, effort, quota_weekly_pct, work_unit_id
                 FROM kpi_events WHERE kind = ?1 AND dedup_key = ?2 ORDER BY id LIMIT 1",
                params![KpiEventKind::TokenUsage.label(), key],
                |r| {
                    Ok(KpiEventInput {
                        plan_id: r.get(0)?,
                        task_id: r.get(1)?,
                        tab_id: r.get(2)?,
                        role: r.get(3)?,
                        provider: r.get(4)?,
                        model: r.get(5)?,
                        timestamp: r.get::<_, i64>(6)? as u64,
                        kind: KpiEventKind::TokenUsage,
                        bytes: 0,
                        tokens: None::<TokenCounts>,
                        dedup_key: Some(key.to_string()),
                        workspace_id: r.get(7)?,
                        tab_kind: None,
                        team_id: r.get(8)?,
                        effort: r.get(9)?,
                        quota_weekly_pct: r.get(10)?,
                        work_unit_id: r.get(11)?,
                        duration_ms: None,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("kpi ledger token row lookup: {e}"))
    }

    /// Token rows whose response no rebuilt transcript carried, that no runtime archive
    /// holds and that have no fact yet, become `no_transcript` rejects. Keyless legacy
    /// rows are named `legacy:<row id>`. Returns the rejects written this call.
    pub fn reject_token_rows_without_transcript(
        &self,
        transcript_keys: &HashSet<String>,
    ) -> Result<u64, String> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("usage reject transaction: {e}"))?;
        let rows: Vec<(i64, Option<String>, String, String, i64)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, dedup_key, provider, tab_id, ts FROM kpi_events e
                     WHERE kind = ?1
                       AND (dedup_key IS NULL OR (
                            dedup_key NOT IN (SELECT response_key FROM kpi_runtime_usage)
                        AND dedup_key NOT IN (SELECT response_id FROM usage_fact)))
                     ORDER BY id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![KpiEventKind::TokenUsage.label()], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<rusqlite::Result<_>>()
                .map_err(|e| e.to_string())?
        };
        let mut written = 0u64;
        for (id, key, provider, tab_id, ts) in rows {
            if key
                .as_ref()
                .is_some_and(|key| transcript_keys.contains(key))
            {
                continue;
            }
            let response_id = key.unwrap_or_else(|| format!("legacy:{id}"));
            written += tx
                .execute(
                    "INSERT OR IGNORE INTO usage_reject
                        (rejected_ts, provider, tab_id, session_id, response_id, reason)
                     VALUES (?1, ?2, ?3, '', ?4, ?5)",
                    params![ts, provider, tab_id, response_id, REASON_NO_TRANSCRIPT],
                )
                .map_err(|e| format!("usage reject insert: {e}"))? as u64;
        }
        tx.commit()
            .map_err(|e| format!("usage reject commit: {e}"))?;
        self.committed();
        Ok(written)
    }
}

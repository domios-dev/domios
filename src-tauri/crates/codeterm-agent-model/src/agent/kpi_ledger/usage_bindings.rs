//! Every provider session a tab was bound to, with the usage source it writes and the
//! identity its usage is charged to. Live ingest only follows a settled turn of the
//! current session, so a refused hook, a disabled recorder or a session switch left
//! responses unread; these rows let a later pass catch them up and the audit count them.

use rusqlite::{params, OptionalExtension};

use super::{identity_missing, KpiEventInput, KpiEventKind, KpiLedger};

pub(super) const USAGE_BINDINGS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS kpi_usage_session_bindings (
        source_key    TEXT PRIMARY KEY,
        provider      TEXT NOT NULL,
        session_id    TEXT NOT NULL,
        tab_id        TEXT NOT NULL,
        identity_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_kpi_usage_bindings_tab
        ON kpi_usage_session_bindings(tab_id);";

#[derive(Debug, Clone, PartialEq)]
pub struct UsageBinding {
    /// The usage source's cursor key.
    pub source_key: String,
    pub provider: String,
    /// The provider session bound to the tab; owns the source's accounting authority.
    pub session_id: String,
    pub tab_id: String,
    /// The token-event identity the tab carried when last seen live; `None` when the
    /// binding is known only from history.
    pub identity: Option<KpiEventInput>,
}

impl KpiLedger {
    /// A live binding (with identity) takes the source over; a history-only binding
    /// never replaces one already recorded.
    pub fn register_usage_binding(&self, binding: &UsageBinding) -> Result<(), String> {
        let source = super::normalize_usage_source_key(&binding.source_key);
        let identity = binding
            .identity
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| format!("usage binding identity: {e}"))?;
        let sql = if identity.is_some() {
            "INSERT INTO kpi_usage_session_bindings
                (source_key, provider, session_id, tab_id, identity_json)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(source_key) DO UPDATE SET provider = excluded.provider,
                session_id = excluded.session_id, tab_id = excluded.tab_id,
                identity_json = excluded.identity_json"
        } else {
            "INSERT OR IGNORE INTO kpi_usage_session_bindings
                (source_key, provider, session_id, tab_id, identity_json)
             VALUES (?1, ?2, ?3, ?4, ?5)"
        };
        self.conn
            .lock()
            .execute(
                sql,
                params![
                    source,
                    binding.provider,
                    binding.session_id,
                    binding.tab_id,
                    identity
                ],
            )
            .map(|_| ())
            .map_err(|e| format!("usage binding register: {e}"))
    }

    /// Every binding, or only one tab's, in a stable order.
    pub fn usage_bindings(&self, tab_id: Option<&str>) -> Result<Vec<UsageBinding>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT source_key, provider, session_id, tab_id, identity_json
                 FROM kpi_usage_session_bindings
                 WHERE ?1 IS NULL OR tab_id = ?1
                 ORDER BY tab_id, session_id, source_key",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![tab_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut bindings = Vec::new();
        for row in rows {
            let (source_key, provider, session_id, tab_id, identity) =
                row.map_err(|e| e.to_string())?;
            let identity = match identity {
                Some(json) => Some(
                    serde_json::from_str(&json)
                        .map_err(|e| format!("usage binding identity {source_key}: {e}"))?,
                ),
                None => None,
            };
            bindings.push(UsageBinding {
                source_key,
                provider,
                session_id,
                tab_id,
                identity,
            });
        }
        Ok(bindings)
    }

    /// The newest identity the tab's own rows carry with a reported model: the charge for
    /// usage of a tab that closed before a live identity was stored for its binding.
    pub fn latest_tab_identity(&self, tab_id: &str) -> Result<Option<KpiEventInput>, String> {
        self.conn
            .lock()
            .query_row(
                "SELECT plan_id, task_id, role, provider, model, ts, workspace_id, team_id,
                        effort, quota_weekly_pct, work_unit_id
                 FROM kpi_events
                 WHERE tab_id = ?1 AND model IS NOT NULL AND model != ?2
                 ORDER BY ts DESC, id DESC LIMIT 1",
                params![tab_id, identity_missing::MODEL_NOT_REPORTED],
                |r| {
                    Ok(KpiEventInput {
                        plan_id: r.get(0)?,
                        task_id: r.get(1)?,
                        tab_id: tab_id.to_string(),
                        role: r.get(2)?,
                        provider: r.get(3)?,
                        model: r.get(4)?,
                        timestamp: r.get::<_, i64>(5)? as u64,
                        kind: KpiEventKind::TokenUsage,
                        bytes: 0,
                        tokens: None,
                        dedup_key: None,
                        workspace_id: r.get(6)?,
                        tab_kind: None,
                        team_id: r.get(7)?,
                        effort: r.get(8)?,
                        quota_weekly_pct: r.get(9)?,
                        work_unit_id: r.get(10)?,
                        duration_ms: None,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("kpi tab identity lookup: {e}"))
    }
}

#[cfg(test)]
mod tests;

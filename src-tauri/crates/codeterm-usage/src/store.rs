use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

pub use crate::contract::UsageSnapshotRow;
use crate::UsageSample;

use super::suspicious::{
    bounded_raw_excerpt, rejected_debug_json, suspicious_codex_reason, AcceptedUsageSnapshot,
    UsageGuardSnapshot,
};

const SCHEMA: &str = include_str!("schema.sql");
const MAX_ROWS_PER_PROVIDER: i64 = 10_000;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(i64)]
pub enum UsageSource {
    Statusline = 1,
    Probe = 2,
    Runtime = 3,
    Profile = 4,
    Plan = 5,
    Turn = 6,
}

mod reset_times;
pub(crate) mod series;
use series::{current_details_head, head, selected_row, Metric};

// Keep up to a 90-day baseline (~30 samples/day) per provider.
// Storage is small (~80B per row).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageFailureKind {
    Timeout,
    FetchError,
    /// The provider plugin is confined and was denied a sandbox capability it
    /// needs. Distinct from FetchError: nothing upstream is wrong, the plugin
    /// simply cannot reach what it declared, and only the user can fix that.
    CapabilityDenied,
    /// The provider's plugin did not load, so nothing here can read its usage.
    PluginUnavailable,
    SourceUnavailable,
    Internal,
    ParseError,
    Skip,
    NoParser,
    DbInsert,
}

impl UsageFailureKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Timeout => "TIMEOUT",
            Self::FetchError => "FETCH_ERROR",
            Self::CapabilityDenied => "CAPABILITY_DENIED",
            Self::PluginUnavailable => "PLUGIN_UNAVAILABLE",
            Self::SourceUnavailable => "SOURCE_UNAVAILABLE",
            Self::Internal => "INTERNAL",
            Self::ParseError => "PARSE_ERROR",
            Self::Skip => "SKIP",
            Self::NoParser => "NO_PARSER",
            Self::DbInsert => "DB_INSERT",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyRollup {
    pub day: String,
    pub avg_session_pct: Option<f32>,
    pub max_session_pct: Option<f32>,
    pub max_weekly_pct: Option<f32>,
}

pub struct UsageStore {
    conn: Mutex<Connection>,
    db_path: PathBuf,
    cap: i64,
}

pub type UsageStoreHandle = Arc<UsageStore>;

impl UsageStore {
    pub fn open(data_dir: &Path) -> Result<UsageStoreHandle, String> {
        let dir = data_dir.join("usage");
        std::fs::create_dir_all(&dir).map_err(|e| format!("create usage dir: {}", e))?;
        let db_path = dir.join("usage.db");
        let conn = Connection::open(&db_path).map_err(|e| format!("open usage.db: {}", e))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("set busy_timeout: {}", e))?;
        conn.execute_batch(SCHEMA)
            .map_err(|e| format!("init usage schema: {}", e))?;
        add_missing_columns(&conn)?;
        drop_legacy_columns(&conn)?;
        series::create_indexes(&conn)?;
        Ok(Arc::new(Self {
            conn: Mutex::new(conn),
            db_path,
            cap: MAX_ROWS_PER_PROVIDER,
        }))
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<UsageStoreHandle, String> {
        Self::open_in_memory_with_cap(MAX_ROWS_PER_PROVIDER)
    }

    #[cfg(test)]
    pub fn open_in_memory_with_cap(cap: i64) -> Result<UsageStoreHandle, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("open :memory:: {}", e))?;
        conn.execute_batch(SCHEMA)
            .map_err(|e| format!("init usage schema: {}", e))?;
        series::create_indexes(&conn)?;
        Ok(Arc::new(Self {
            conn: Mutex::new(conn),
            db_path: PathBuf::from(":memory:"),
            cap,
        }))
    }

    /// Closes the database file so its directory can be removed while handles survive;
    /// later calls run against an empty in-memory database with the same schema.
    pub fn release_file(&self) -> Result<(), String> {
        let memory = Connection::open_in_memory().map_err(|e| format!("open :memory:: {}", e))?;
        memory
            .execute_batch(SCHEMA)
            .map_err(|e| format!("init usage schema: {}", e))?;
        series::create_indexes(&memory)?;
        // Dropping a connection ignores a failed close, which would keep the file open.
        let file = std::mem::replace(&mut *self.conn.lock(), memory);
        file.close()
            .map_err(|(_, error)| format!("close usage.db: {error}"))
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn with_conn<R>(&self, f: impl FnOnce(&Connection) -> R) -> R {
        let conn = self.conn.lock();
        f(&*conn)
    }

    pub fn insert_snapshot(&self, snapshot: &UsageSample) -> Result<i64, String> {
        self.insert_snapshot_from(snapshot, UsageSource::Probe)
    }

    pub fn insert_runtime_snapshot(&self, snapshot: &UsageSample) -> Result<i64, String> {
        self.insert_snapshot_from(snapshot, UsageSource::Runtime)
    }

    pub fn insert_snapshot_from(
        &self,
        snapshot: &UsageSample,
        source: UsageSource,
    ) -> Result<i64, String> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(|e| format!("begin tx: {}", e))?;
        let rejection = if source == UsageSource::Probe {
            suspicious_snapshot_reason(&tx, snapshot)?
        } else {
            None
        };
        let id = if let Some(reason) = rejection {
            insert_rejected_snapshot(&tx, snapshot, &reason, None)?
        } else {
            insert_header(&tx, snapshot, source)?
        };
        trim_to_cap(&tx, &snapshot.provider, self.cap)?;
        tx.commit().map_err(|e| format!("commit: {}", e))?;
        Ok(id)
    }

    pub fn insert_failure(
        &self,
        provider: &str,
        account_id: Option<&str>,
        raw_text: Option<&str>,
        error: &str,
        probe_command: Option<&str>,
    ) -> Result<i64, String> {
        self.insert_failure_kind(
            provider,
            account_id,
            raw_text,
            UsageFailureKind::ParseError,
            error,
            probe_command,
        )
    }

    pub fn insert_failure_kind(
        &self,
        provider: &str,
        account_id: Option<&str>,
        raw_text: Option<&str>,
        kind: UsageFailureKind,
        detail: &str,
        probe_command: Option<&str>,
    ) -> Result<i64, String> {
        self.insert_failure_from(
            (provider, account_id),
            UsageSource::Probe,
            raw_text,
            kind,
            detail,
            probe_command,
        )
    }

    pub fn insert_failure_from(
        &self,
        (provider, account_id): (&str, Option<&str>),
        source: UsageSource,
        raw_text: Option<&str>,
        kind: UsageFailureKind,
        detail: &str,
        probe_command: Option<&str>,
    ) -> Result<i64, String> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(|e| format!("begin tx: {}", e))?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let reason = format!("{}: {}", kind.as_str(), detail);
        tx.execute(
            r#"INSERT INTO usage_snapshots
               (provider, account_id, captured_at, parsed_ok, failure_reason, probe_command,
                raw_excerpt, debug_json, source)
               VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8)"#,
            params![
                provider,
                account_id,
                now_ms,
                reason,
                probe_command,
                raw_text.map(bounded_raw_excerpt),
                failure_debug_json(&reason, raw_text),
                source as i64,
            ],
        )
        .map_err(|e| format!("insert failure: {}", e))?;
        let id = tx.last_insert_rowid();
        trim_to_cap(&tx, provider, self.cap)?;
        tx.commit().map_err(|e| format!("commit: {}", e))?;
        Ok(id)
    }

    pub fn get_latest(
        &self,
        provider: &str,
        account_id: Option<&str>,
    ) -> Result<Option<UsageSnapshotRow>, String> {
        let conn = self.conn.lock();
        current_row(
            &conn,
            provider,
            account_id,
            chrono::Utc::now().timestamp_millis(),
            false,
        )
        .map(|(row, _)| row)
    }

    pub fn get_latest_probe(
        &self,
        provider: &str,
        account_id: Option<&str>,
    ) -> Result<Option<UsageSnapshotRow>, String> {
        self.conn
            .lock()
            .query_row(
                &format!(
                    "{SELECT_HEADER} WHERE provider = ?1 AND account_id IS ?2 AND source = ?3
                      AND parsed_ok = 1 ORDER BY captured_at DESC, id DESC LIMIT 1"
                ),
                params![provider, account_id, UsageSource::Probe as i64],
                row_to_header,
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    #[cfg(test)]
    fn latest_at(
        &self,
        provider: &str,
        account_id: Option<&str>,
        now: i64,
    ) -> Result<Option<UsageSnapshotRow>, String> {
        current_row(&self.conn.lock(), provider, account_id, now, true).map(|(row, _)| row)
    }

    pub fn get_latest_with_stale_reason(
        &self,
        provider: &str,
        account_id: Option<&str>,
    ) -> Result<Option<UsageSnapshotRow>, String> {
        self.current(provider, account_id, false)
    }

    pub fn get_latest_or_failure(
        &self,
        provider: &str,
        account_id: Option<&str>,
    ) -> Result<Option<UsageSnapshotRow>, String> {
        self.current(provider, account_id, true)
    }

    fn current(
        &self,
        provider: &str,
        account_id: Option<&str>,
        include_failure: bool,
    ) -> Result<Option<UsageSnapshotRow>, String> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().timestamp_millis();
        let (latest, source) = current_row(&conn, provider, account_id, now, true)?;
        let failure = latest_failure(&conn, provider, account_id, source)?;
        let Some(mut latest) = latest else {
            return Ok(failure.filter(|_| include_failure));
        };
        if let Some(failure) = failure.filter(|row| row.captured_at > latest.captured_at) {
            latest.failure_reason = failure.failure_reason;
        }
        Ok(Some(latest))
    }

    pub fn get_history(
        &self,
        provider: &str,
        since_ms: i64,
        limit: i64,
        account_id: Option<&str>,
    ) -> Result<Vec<UsageSnapshotRow>, String> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().timestamp_millis();
        history(&conn, provider, account_id, since_ms, limit, now, false)
    }

    pub fn get_provider_history(
        &self,
        provider: &str,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<UsageSnapshotRow>, String> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().timestamp_millis();
        let mut rows = Vec::new();
        for account in account_keys(&conn, provider)? {
            rows.extend(history(
                &conn,
                provider,
                account.as_deref(),
                since_ms,
                limit,
                now,
                true,
            )?);
        }
        rows.sort_unstable_by_key(|row| std::cmp::Reverse((row.captured_at, row.id)));
        rows.truncate(limit.max(0) as usize);
        Ok(rows)
    }

    /// The latest selected weekly reading at or before the fact.
    /// An absent account accepts any account of the provider.
    pub fn weekly_pct_at(
        &self,
        provider: &str,
        account_id: Option<&str>,
        at_ms: i64,
    ) -> Result<Option<f64>, String> {
        let conn = self.conn.lock();
        let accounts = if let Some(account) = account_id {
            vec![Some(account.to_owned())]
        } else {
            account_keys(&conn, provider)?
        };
        let mut latest = None;
        for account in accounts {
            let selected = head(&conn, provider, account.as_deref(), Metric::Weekly, at_ms)?;
            if let Some(row) = selected_row(&conn, selected)? {
                if latest.as_ref().is_none_or(|latest: &UsageSnapshotRow| {
                    (row.captured_at, row.id) > (latest.captured_at, latest.id)
                }) {
                    latest = Some(row);
                }
            }
        }
        Ok(latest.and_then(|row| row.weekly_pct).map(f64::from))
    }

    pub fn get_daily_rollup(
        &self,
        provider: &str,
        since_ms: i64,
        account_id: Option<&str>,
    ) -> Result<Vec<DailyRollup>, String> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().timestamp_millis();
        let session =
            head(&conn, provider, account_id, Metric::Session, now)?.map(|head| head.source);
        let weekly =
            head(&conn, provider, account_id, Metric::Weekly, now)?.map(|head| head.source);
        let session_pred = Metric::Session.predicate();
        let sql = format!(
            r#"SELECT date(captured_at/1000,'unixepoch','localtime') AS day,
                      AVG(CASE WHEN source = ?4 AND ({session_pred}) THEN session_pct END),
                      MAX(CASE WHEN source = ?4 AND ({session_pred}) THEN session_pct END),
                      MAX(CASE WHEN source = ?5 THEN weekly_pct END)
               FROM usage_snapshots
               WHERE provider = ?1 AND captured_at >= ?2 AND parsed_ok = 1 AND account_id IS ?3
                 AND ((source = ?4 AND ({session_pred})) OR (source = ?5 AND weekly_pct IS NOT NULL))
               GROUP BY day
               ORDER BY day"#,
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("prepare rollup: {}", e))?;
        let out: Vec<DailyRollup> = stmt
            .query_map(
                params![provider, since_ms, account_id, session, weekly],
                |r| {
                    Ok(DailyRollup {
                        day: r.get(0)?,
                        avg_session_pct: r.get::<_, Option<f64>>(1)?.map(|v| v as f32),
                        max_session_pct: r.get::<_, Option<f64>>(2)?.map(|v| v as f32),
                        max_weekly_pct: r.get::<_, Option<f64>>(3)?.map(|v| v as f32),
                    })
                },
            )
            .map_err(|e| format!("query rollup: {}", e))?
            .filter_map(Result::ok)
            .collect();
        Ok(out)
    }

    pub fn prune_older_than(&self, cutoff_ms: i64) -> Result<usize, String> {
        let conn = self.conn.lock();
        let n = conn
            .execute(
                "DELETE FROM usage_snapshots WHERE captured_at < ?1",
                params![cutoff_ms],
            )
            .map_err(|e| format!("prune: {}", e))?;
        Ok(n)
    }
}

const SELECT_HEADER: &str = r#"SELECT id, provider, account_id, captured_at, parsed_ok,
        session_pct, session_resets_at,
        weekly_pct, weekly_resets_at,
        spend_cents, spend_limit_cents, spend_remaining_cents, spend_resets_at,
        failure_reason, probe_command, raw_excerpt, debug_json, billing_mode, limits_reported, usage_details, source
        FROM usage_snapshots"#;

fn account_keys(conn: &Connection, provider: &str) -> Result<Vec<Option<String>>, String> {
    let mut statement = conn
        .prepare_cached("SELECT DISTINCT account_id FROM usage_snapshots WHERE provider = ?1")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([provider], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())
}

fn history(
    conn: &Connection,
    provider: &str,
    account: Option<&str>,
    since: i64,
    limit: i64,
    now: i64,
    weekly_only: bool,
) -> Result<Vec<UsageSnapshotRow>, String> {
    let weekly = head(conn, provider, account, Metric::Weekly, now)?.map(|head| head.source);
    let session = if weekly_only {
        None
    } else {
        head(conn, provider, account, Metric::Session, now)?.map(|head| head.source)
    };
    let details = if weekly_only {
        None
    } else {
        head(conn, provider, account, Metric::Details, now)?.map(|head| head.source)
    };
    let spend = if weekly_only {
        None
    } else {
        head(conn, provider, account, Metric::Spend, now)?.map(|head| head.source)
    };
    let sql = format!(
        "{SELECT_HEADER} WHERE provider = ?1 AND account_id IS ?2 AND captured_at >= ?3 AND captured_at <= ?9 AND parsed_ok = 1
         AND ((source = ?4 AND ({})) OR (source = ?5 AND weekly_pct IS NOT NULL)
           OR (source = ?6 AND usage_details IS NOT NULL) OR (source = ?7 AND ({})))
         ORDER BY captured_at DESC, id DESC LIMIT ?8",
        Metric::Session.predicate(),
        Metric::Spend.predicate(),
    );
    let mut statement = conn
        .prepare_cached(&sql)
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(
            params![provider, account, since, session, weekly, details, spend, limit, now],
            |row| {
                let source = Some(row.get::<_, i64>(20)?);
                let mut snapshot = row_to_header(row)?;
                if source != session
                    || !series::valid_session_reset(
                        snapshot.captured_at,
                        snapshot.session_resets_at,
                    )
                {
                    snapshot.session_pct = None;
                    snapshot.session_resets_at = None;
                }
                if source != weekly {
                    snapshot.weekly_pct = None;
                    snapshot.weekly_resets_at = None;
                }
                if source != details {
                    snapshot.usage_details = None;
                }
                if source != spend {
                    snapshot.spend_cents = None;
                    snapshot.spend_limit_cents = None;
                    snapshot.spend_remaining_cents = None;
                    snapshot.spend_resets_at = None;
                }
                Ok(snapshot)
            },
        )
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())
}

fn current_row(
    conn: &Connection,
    provider: &str,
    account: Option<&str>,
    now: i64,
    apply_resets: bool,
) -> Result<(Option<UsageSnapshotRow>, Option<i64>), String> {
    let weekly_head = head(conn, provider, account, Metric::Weekly, now)?;
    let session_head = head(conn, provider, account, Metric::Session, now)?.filter(|session| {
        !session.reset.is_some_and(|reset| {
            reset <= now
                && weekly_head.is_some_and(|weekly| {
                    series::reports_complete_limits(weekly.source) && weekly.at > reset
                })
        })
    });
    let details_head = current_details_head(conn, provider, account, now)?;
    let spend_head = head(conn, provider, account, Metric::Spend, now)?;
    let newest = [session_head, weekly_head, details_head, spend_head]
        .into_iter()
        .flatten()
        .max_by_key(|head| (head.at, head.id));
    let Some(mut row) = selected_row(conn, newest)? else {
        return conn
            .query_row(
                &format!(
                    "{SELECT_HEADER} WHERE provider = ?1 AND account_id IS ?2 AND captured_at <= ?3
                     AND source > 0 AND parsed_ok = 1 AND billing_mode != 'unknown'
                     ORDER BY captured_at DESC, id DESC LIMIT 1"
                ),
                params![provider, account, now],
                |row| {
                    let source = Some(row.get(20)?);
                    let mut snapshot = row_to_header(row)?;
                    if !series::valid_session_reset(
                        snapshot.captured_at,
                        snapshot.session_resets_at,
                    ) {
                        snapshot.session_pct = None;
                        snapshot.session_resets_at = None;
                        snapshot.limits_reported =
                            snapshot.weekly_pct.is_some() || snapshot.usage_details.is_some();
                    }
                    Ok((Some(snapshot), source))
                },
            )
            .optional()
            .map(|row| row.unwrap_or((None, None)))
            .map_err(|error| error.to_string());
    };
    let mut session = selected_row(conn, session_head)?;
    let mut weekly = selected_row(conn, weekly_head)?;
    if apply_resets {
        if let Some(session) = &mut session {
            reset_times::apply(conn, session, now, session_head.map(|head| head.source))?;
        }
        if let Some(weekly) = &mut weekly {
            reset_times::apply(conn, weekly, now, weekly_head.map(|head| head.source))?;
        }
    }
    row.session_pct = session.as_ref().and_then(|row| row.session_pct);
    row.session_resets_at = session.and_then(|row| row.session_resets_at);
    row.weekly_pct = weekly.as_ref().and_then(|row| row.weekly_pct);
    row.weekly_resets_at = weekly.and_then(|row| row.weekly_resets_at);
    row.limits_reported |= row.session_pct.is_some() || row.weekly_pct.is_some();
    row.usage_details = selected_row(conn, details_head)?.and_then(|details| details.usage_details);
    if let Some(spend) = selected_row(conn, spend_head)? {
        row.spend_cents = spend.spend_cents;
        row.spend_limit_cents = spend.spend_limit_cents;
        row.spend_remaining_cents = spend.spend_remaining_cents;
        row.spend_resets_at = spend.spend_resets_at;
    }
    Ok((Some(row), newest.map(|head| head.source)))
}

fn latest_failure(
    conn: &Connection,
    provider: &str,
    account: Option<&str>,
    source: Option<i64>,
) -> Result<Option<UsageSnapshotRow>, String> {
    let scope = if source.is_some() {
        "source = ?3"
    } else {
        "?3 IS NULL AND source > 0"
    };
    conn.query_row(
        &format!(
            "{SELECT_HEADER} WHERE provider = ?1 AND account_id IS ?2 AND parsed_ok = 0 AND {scope}
                 ORDER BY captured_at DESC, id DESC LIMIT 1"
        ),
        params![provider, account, source],
        row_to_header,
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn row_to_header(r: &rusqlite::Row<'_>) -> rusqlite::Result<UsageSnapshotRow> {
    Ok(UsageSnapshotRow {
        usage_details: r
            .get::<_, Option<String>>(19)?
            .and_then(|raw| serde_json::from_str(&raw).ok()),
        id: r.get(0)?,
        provider: r.get(1)?,
        account_id: r.get(2)?,
        captured_at: r.get(3)?,
        parsed_ok: r.get::<_, i64>(4)? != 0,
        session_pct: r.get::<_, Option<f64>>(5)?.map(|v| v as f32),
        session_resets_at: r.get(6)?,
        weekly_pct: r.get::<_, Option<f64>>(7)?.map(|v| v as f32),
        weekly_resets_at: r.get(8)?,
        spend_cents: r.get(9)?,
        spend_limit_cents: r.get(10)?,
        spend_remaining_cents: r.get(11)?,
        spend_resets_at: r.get(12)?,
        failure_reason: r.get(13)?,
        probe_command: r.get(14)?,
        raw_excerpt: r.get(15)?,
        debug_json: r.get(16)?,
        billing_mode: match r.get::<_, String>(17)?.as_str() {
            "subscription" => crate::contract::BillingMode::Subscription,
            "api" => crate::contract::BillingMode::Api,
            _ => crate::contract::BillingMode::Unknown,
        },
        limits_reported: r.get(18)?,
    })
}

fn trim_to_cap(tx: &rusqlite::Transaction<'_>, provider: &str, cap: i64) -> Result<(), String> {
    tx.execute(
        r#"DELETE FROM usage_snapshots
           WHERE provider = ?1
             AND id NOT IN (
               SELECT id FROM usage_snapshots
               WHERE provider = ?1
               ORDER BY captured_at DESC
               LIMIT ?2
             )"#,
        params![provider, cap],
    )
    .map_err(|e| format!("trim: {}", e))?;
    Ok(())
}

fn insert_header(
    tx: &rusqlite::Transaction<'_>,
    snap: &UsageSample,
    source: UsageSource,
) -> Result<i64, String> {
    tx.execute(
        r#"INSERT INTO usage_snapshots
           (provider, account_id, captured_at, parsed_ok,
            session_pct, session_resets_at, weekly_pct, weekly_resets_at,
            spend_cents, spend_limit_cents, spend_remaining_cents, spend_resets_at, billing_mode, limits_reported, usage_details, source)
           VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)"#,
        params![
            &snap.provider,
            &snap.account_id,
            snap.captured_at_ms,
            snap.session_pct.map(|v| v as f64),
            snap.session_resets_at_ms,
            snap.weekly_pct.map(|v| v as f64),
            snap.weekly_resets_at_ms,
            snap.spend_cents,
            snap.spend_limit_cents,
            snap.spend_remaining_cents,
            snap.spend_resets_at_ms,
            snap.billing_mode.as_str(),
            snap.limits_reported,
            snap.usage_details.as_ref().map(serde_json::Value::to_string),
            source as i64,
        ],
    )
    .map_err(|e| format!("insert snapshot: {}", e))?;
    Ok(tx.last_insert_rowid())
}

fn insert_rejected_snapshot(
    tx: &rusqlite::Transaction<'_>,
    snap: &UsageSample,
    reason: &str,
    probe_command: Option<&str>,
) -> Result<i64, String> {
    tx.execute(
        r#"INSERT INTO usage_snapshots
           (provider, account_id, captured_at, parsed_ok,
            session_pct, session_resets_at, weekly_pct, weekly_resets_at,
            spend_cents, spend_limit_cents, spend_remaining_cents, spend_resets_at,
            failure_reason, probe_command, raw_excerpt, debug_json, billing_mode, limits_reported, usage_details, source)
           VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)"#,
        params![
            &snap.provider,
            &snap.account_id,
            snap.captured_at_ms,
            snap.session_pct.map(|v| v as f64),
            snap.session_resets_at_ms,
            snap.weekly_pct.map(|v| v as f64),
            snap.weekly_resets_at_ms,
            snap.spend_cents,
            snap.spend_limit_cents,
            snap.spend_remaining_cents,
            snap.spend_resets_at_ms,
            reason,
            probe_command,
            bounded_raw_excerpt(&snap.raw_text),
            suspicious_debug_json(reason, snap),
            snap.billing_mode.as_str(),
            snap.limits_reported,
            snap.usage_details.as_ref().map(serde_json::Value::to_string),
            UsageSource::Probe as i64,
        ],
    )
    .map_err(|e| format!("insert rejected snapshot: {}", e))?;
    Ok(tx.last_insert_rowid())
}

fn suspicious_snapshot_reason(
    tx: &rusqlite::Transaction<'_>,
    snap: &UsageSample,
) -> Result<Option<String>, String> {
    if snap.provider != "codex" {
        return Ok(None);
    }
    let current = UsageGuardSnapshot {
        captured_at_ms: snap.captured_at_ms,
        session_pct: snap.session_pct,
        session_resets_at_ms: snap.session_resets_at_ms,
        weekly_pct: snap.weekly_pct,
        weekly_resets_at_ms: snap.weekly_resets_at_ms,
    };
    let previous = previous_accepted_snapshot(tx, snap)?.map(|prev| AcceptedUsageSnapshot {
        captured_at_ms: prev.captured_at,
        session_resets_at_ms: prev.session_resets_at,
        weekly_resets_at_ms: prev.weekly_resets_at,
    });
    Ok(suspicious_codex_reason(current, previous).map(str::to_string))
}

fn previous_accepted_snapshot(
    tx: &rusqlite::Transaction<'_>,
    snap: &UsageSample,
) -> Result<Option<UsageSnapshotRow>, String> {
    let sql = format!(
        "{} WHERE provider = ?1 AND account_id IS ?2 AND parsed_ok = 1 AND captured_at < ?3 AND source = ?4 ORDER BY captured_at DESC, id DESC LIMIT 1",
        SELECT_HEADER
    );
    let mut stmt = tx
        .prepare(&sql)
        .map_err(|e| format!("prepare previous accepted: {}", e))?;
    Ok(stmt
        .query_row(
            params![
                &snap.provider,
                &snap.account_id,
                snap.captured_at_ms,
                UsageSource::Probe as i64
            ],
            row_to_header,
        )
        .ok())
}

fn suspicious_debug_json(reason: &str, snap: &UsageSample) -> String {
    rejected_debug_json(
        reason,
        UsageGuardSnapshot {
            captured_at_ms: snap.captured_at_ms,
            session_pct: snap.session_pct,
            session_resets_at_ms: snap.session_resets_at_ms,
            weekly_pct: snap.weekly_pct,
            weekly_resets_at_ms: snap.weekly_resets_at_ms,
        },
        &snap.raw_text,
    )
}

fn failure_debug_json(error: &str, raw_text: Option<&str>) -> String {
    json!({
        "reason": error,
        "raw_excerpt_chars": raw_text.map(|raw| bounded_raw_excerpt(raw).chars().count()),
    })
    .to_string()
}

const LEGACY_COLUMNS: &[&str] = &[
    "weekly_sonnet_pct",
    "weekly_sonnet_resets_at",
    "session_cost_usd",
    "session_api_duration_s",
    "session_wall_duration_s",
    "session_lines_added",
    "session_lines_removed",
    "session_tokens_input",
    "session_tokens_output",
    "session_tokens_cache_read",
    "session_tokens_cache_write",
    "parse_error",
    "raw_text",
];

// (CREATE TABLE IF NOT EXISTS leaves an already-created table untouched).
const ADDED_COLUMNS: &[(&str, &str)] = &[
    ("source", "INTEGER NOT NULL DEFAULT 0"),
    ("usage_details", "TEXT"),
    ("billing_mode", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("limits_reported", "INTEGER NOT NULL DEFAULT 0"),
    ("spend_cents", "REAL"),
    ("spend_limit_cents", "REAL"),
    ("spend_remaining_cents", "REAL"),
    ("spend_resets_at", "INTEGER"),
    ("failure_reason", "TEXT"),
    ("probe_command", "TEXT"),
    ("raw_excerpt", "TEXT"),
    ("debug_json", "TEXT"),
];

fn add_missing_columns(conn: &Connection) -> Result<(), String> {
    let existing = table_columns(conn)?;
    for (col, ty) in ADDED_COLUMNS {
        if !existing.contains(*col) {
            conn.execute(
                &format!("ALTER TABLE usage_snapshots ADD COLUMN {} {}", col, ty),
                [],
            )
            .map_err(|e| format!("add {}: {}", col, e))?;
        }
    }
    Ok(())
}

fn table_columns(conn: &Connection) -> Result<std::collections::HashSet<String>, String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(usage_snapshots)")
        .map_err(|e| format!("pragma: {}", e))?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| format!("pragma rows: {}", e))?;
    Ok(cols.flatten().collect())
}

fn drop_legacy_columns(conn: &Connection) -> Result<(), String> {
    let existing = table_columns(conn)?;
    for col in LEGACY_COLUMNS {
        if existing.contains(*col) {
            let sql = format!("ALTER TABLE usage_snapshots DROP COLUMN {}", col);
            conn.execute(&sql, [])
                .map_err(|e| format!("drop {}: {}", col, e))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

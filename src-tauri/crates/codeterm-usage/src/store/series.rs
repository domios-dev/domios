use rusqlite::{params, Connection, OptionalExtension};

use super::{row_to_header, UsageSnapshotRow, UsageSource, SELECT_HEADER};

const SOURCES: [UsageSource; 6] = [
    UsageSource::Plan,
    UsageSource::Profile,
    UsageSource::Turn,
    UsageSource::Runtime,
    UsageSource::Probe,
    UsageSource::Statusline,
];

#[derive(Clone, Copy)]
pub(crate) enum Metric {
    Session,
    Weekly,
    Spend,
    Details,
}

impl Metric {
    pub(super) fn predicate(self) -> &'static str {
        match self {
            Self::Session => "session_pct IS NOT NULL",
            Self::Weekly => "weekly_pct IS NOT NULL",
            Self::Spend => "spend_cents IS NOT NULL OR spend_limit_cents IS NOT NULL OR spend_remaining_cents IS NOT NULL",
            Self::Details => "usage_details IS NOT NULL",
        }
    }

    fn reset(self) -> &'static str {
        match self {
            Self::Session => "session_resets_at",
            Self::Weekly => "weekly_resets_at",
            Self::Details | Self::Spend => "NULL",
        }
    }

    fn value_column(self) -> Option<&'static str> {
        match self {
            Self::Session => Some("session_pct"),
            Self::Weekly => Some("weekly_pct"),
            Self::Details | Self::Spend => None,
        }
    }
}

fn reports_complete_limits(source: UsageSource) -> bool {
    matches!(
        source,
        UsageSource::Plan | UsageSource::Runtime | UsageSource::Probe
    )
}

fn source_reports_complete_limits(source: i64) -> bool {
    source == UsageSource::Plan as i64
        || source == UsageSource::Runtime as i64
        || source == UsageSource::Probe as i64
}

#[derive(Clone, Copy)]
pub(crate) struct Head {
    pub id: i64,
    pub source: i64,
    pub(crate) at: i64,
    pub(crate) reset: Option<i64>,
}

enum SourceLimitHead {
    Present(Head),
    Cleared(i64, i64),
    Absent,
}

pub(super) struct ResetCursor<'a> {
    pub provider: &'a str,
    pub account: Option<&'a str>,
    pub source: i64,
    pub at: i64,
    pub id: i64,
}

pub(super) fn latest_reset_before(
    conn: &Connection,
    cursor: ResetCursor<'_>,
    metric: Metric,
    require_value: bool,
) -> Result<Option<i64>, String> {
    let Some(value_col) = metric.value_column() else {
        return Ok(None);
    };
    let reset_col = metric.reset();
    let cleared = if source_reports_complete_limits(cursor.source) {
        let clear_sql = format!(
            "SELECT captured_at, id FROM usage_snapshots
             WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND parsed_ok = 1
               AND (captured_at < ?4 OR (captured_at = ?4 AND id < ?5))
               AND (session_pct IS NOT NULL OR weekly_pct IS NOT NULL)
               AND {value_col} IS NULL
             ORDER BY captured_at DESC, id DESC LIMIT 1"
        );
        conn.prepare_cached(&clear_sql)
            .map_err(|error| error.to_string())?
            .query_row(
                params![
                    cursor.provider,
                    cursor.account,
                    cursor.source,
                    cursor.at,
                    cursor.id
                ],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?
    } else {
        None
    };
    let value_clause = if require_value {
        format!("AND ({}) ", metric.predicate())
    } else {
        String::new()
    };
    match cleared {
        Some((clear_at, clear_id)) => {
            let sql = format!(
                "SELECT {reset_col} FROM usage_snapshots
                 WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND parsed_ok = 1
                   {value_clause}AND captured_at <= ?4 AND {reset_col} IS NOT NULL
                   AND (captured_at > ?5 OR (captured_at = ?5 AND id > ?6))
                 ORDER BY captured_at DESC, id DESC LIMIT 1"
            );
            conn.prepare_cached(&sql)
                .map_err(|error| error.to_string())?
                .query_row(
                    params![
                        cursor.provider,
                        cursor.account,
                        cursor.source,
                        cursor.at,
                        clear_at,
                        clear_id
                    ],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())
        }
        None => {
            let sql = format!(
                "SELECT {reset_col} FROM usage_snapshots
                 WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND parsed_ok = 1
                   {value_clause}AND captured_at <= ?4 AND {reset_col} IS NOT NULL
                 ORDER BY captured_at DESC, id DESC LIMIT 1"
            );
            conn.prepare_cached(&sql)
                .map_err(|error| error.to_string())?
                .query_row(
                    params![cursor.provider, cursor.account, cursor.source, cursor.at],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())
        }
    }
}

fn complete_limit_head(
    conn: &Connection,
    provider: &str,
    account: Option<&str>,
    source: UsageSource,
    metric: Metric,
    now: i64,
) -> Result<SourceLimitHead, String> {
    let Some(value_col) = metric.value_column() else {
        return Ok(SourceLimitHead::Absent);
    };
    let sql = format!(
        "SELECT id, captured_at, {value_col} IS NOT NULL, {} FROM usage_snapshots
         WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND captured_at <= ?4
           AND parsed_ok = 1 AND (session_pct IS NOT NULL OR weekly_pct IS NOT NULL)
         ORDER BY captured_at DESC, id DESC LIMIT 1",
        metric.reset(),
    );
    let found = conn
        .prepare_cached(&sql)
        .map_err(|error| error.to_string())?
        .query_row(params![provider, account, source as i64, now], |row| {
            Ok((
                Head {
                    id: row.get(0)?,
                    source: source as i64,
                    at: row.get(1)?,
                    reset: row.get(3)?,
                },
                row.get::<_, i64>(2)? != 0,
            ))
        })
        .optional()
        .map_err(|error| error.to_string())?;
    match found {
        Some((mut row, true)) => {
            if row.reset.is_none() {
                row.reset = latest_reset_before(
                    conn,
                    ResetCursor {
                        provider,
                        account,
                        source: row.source,
                        at: row.at,
                        id: row.id,
                    },
                    metric,
                    true,
                )?
                .filter(|reset| *reset > row.at);
            }
            Ok(SourceLimitHead::Present(row))
        }
        Some((row, false)) => Ok(SourceLimitHead::Cleared(row.at, row.id)),
        None => Ok(SourceLimitHead::Absent),
    }
}

pub(crate) fn head(
    conn: &Connection,
    provider: &str,
    account: Option<&str>,
    metric: Metric,
    now: i64,
) -> Result<Option<Head>, String> {
    let sql = format!(
        "SELECT id, captured_at, {} FROM usage_snapshots
         WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND captured_at <= ?4
           AND parsed_ok = 1 AND ({})
         ORDER BY captured_at DESC, id DESC LIMIT 1",
        metric.reset(),
        metric.predicate(),
    );
    let mut statement = conn
        .prepare_cached(&sql)
        .map_err(|error| error.to_string())?;
    let is_limit_metric = metric.value_column().is_some();
    let mut heads = Vec::with_capacity(SOURCES.len());
    let mut cleared: Option<(i64, i64)> = None;
    for source in SOURCES {
        if is_limit_metric && reports_complete_limits(source) {
            match complete_limit_head(conn, provider, account, source, metric, now)? {
                SourceLimitHead::Present(row) => heads.push(row),
                SourceLimitHead::Cleared(at, id) => {
                    if cleared.is_none_or(|prev| (at, id) > prev) {
                        cleared = Some((at, id));
                    }
                }
                SourceLimitHead::Absent => {}
            }
            continue;
        }
        let row = statement
            .query_row(params![provider, account, source as i64, now], |row| {
                Ok(Head {
                    id: row.get(0)?,
                    source: source as i64,
                    at: row.get(1)?,
                    reset: row.get(2)?,
                })
            })
            .optional()
            .map_err(|error| error.to_string())?;
        if let Some(mut row) = row {
            if row.reset.is_none() && matches!(metric, Metric::Session | Metric::Weekly) {
                row.reset = latest_reset_before(
                    conn,
                    ResetCursor {
                        provider,
                        account,
                        source: row.source,
                        at: row.at,
                        id: row.id,
                    },
                    metric,
                    true,
                )?
                .filter(|reset| *reset > row.at);
            }
            heads.push(row);
        }
    }
    if let Some(cleared) = cleared {
        heads.retain(|head| (head.at, head.id) > cleared);
    }
    // A timed observation owns its metric through that quota window.
    let timed = heads
        .iter()
        .find(|head| head.reset.is_some_and(|reset| reset > now));
    let live_plan = timed.and_then(|reference| {
        let reset = reference.reset?;
        if !matches!(metric, Metric::Weekly) {
            return None;
        }
        heads.iter().find(|head| {
            head.source == UsageSource::Plan as i64
                && head.reset.is_none()
                && head.at >= reset - 7 * 86_400_000
        })
    });
    Ok(live_plan
        .or(timed)
        .copied()
        .or_else(|| heads.into_iter().max_by_key(|head| (head.at, head.id))))
}

fn carries_details_across_partial_events(source: UsageSource) -> bool {
    matches!(source, UsageSource::Runtime | UsageSource::Turn)
}

// Complete-snapshot sources clear stale usage_details on a newer accepted row without details;
// partial-event streams (Runtime, Turn) emit windows separately and retain their last details row.
pub(super) fn current_details_head(
    conn: &Connection,
    provider: &str,
    account: Option<&str>,
    now: i64,
) -> Result<Option<Head>, String> {
    let mut latest_row = conn
        .prepare_cached(
            "SELECT id, captured_at, usage_details IS NOT NULL FROM usage_snapshots
             WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND captured_at <= ?4
               AND parsed_ok = 1
             ORDER BY captured_at DESC, id DESC LIMIT 1",
        )
        .map_err(|error| error.to_string())?;
    let mut partial_details = conn
        .prepare_cached(
            "SELECT id, captured_at FROM usage_snapshots
             WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND captured_at <= ?4
               AND parsed_ok = 1 AND usage_details IS NOT NULL
             ORDER BY captured_at DESC, id DESC LIMIT 1",
        )
        .map_err(|error| error.to_string())?;
    let mut heads = Vec::with_capacity(SOURCES.len());
    for source in SOURCES {
        let head = if carries_details_across_partial_events(source) {
            partial_details
                .query_row(params![provider, account, source as i64, now], |row| {
                    Ok(Head {
                        id: row.get(0)?,
                        source: source as i64,
                        at: row.get(1)?,
                        reset: None,
                    })
                })
                .optional()
                .map_err(|error| error.to_string())?
        } else {
            latest_row
                .query_row(params![provider, account, source as i64, now], |row| {
                    Ok((
                        Head {
                            id: row.get(0)?,
                            source: source as i64,
                            at: row.get(1)?,
                            reset: None,
                        },
                        row.get::<_, i64>(2)? != 0,
                    ))
                })
                .optional()
                .map_err(|error| error.to_string())?
                .and_then(|(head, has_details)| has_details.then_some(head))
        };
        if let Some(head) = head {
            heads.push(head);
        }
    }
    Ok(heads.into_iter().max_by_key(|head| (head.at, head.id)))
}

pub(super) fn selected_row(
    conn: &Connection,
    selected: Option<Head>,
) -> Result<Option<UsageSnapshotRow>, String> {
    let Some(selected) = selected else {
        return Ok(None);
    };
    conn.query_row(
        &format!("{SELECT_HEADER} WHERE id = ?1"),
        [selected.id],
        row_to_header,
    )
    .optional()
    .map_err(|error| error.to_string())
}

pub(super) fn create_indexes(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS idx_usage_series_ts
         ON usage_snapshots(provider, account_id, source, parsed_ok, captured_at DESC, id DESC);
         CREATE INDEX IF NOT EXISTS idx_usage_series_weekly
         ON usage_snapshots(provider, account_id, source, captured_at DESC, id DESC)
         WHERE parsed_ok = 1 AND weekly_pct IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_usage_series_session
         ON usage_snapshots(provider, account_id, source, captured_at DESC, id DESC)
         WHERE parsed_ok = 1 AND session_pct IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_usage_series_limits
         ON usage_snapshots(provider, account_id, source, captured_at DESC, id DESC)
         WHERE parsed_ok = 1 AND (session_pct IS NOT NULL OR weekly_pct IS NOT NULL);
         CREATE INDEX IF NOT EXISTS idx_usage_series_details
         ON usage_snapshots(provider, account_id, source, captured_at DESC, id DESC)
         WHERE parsed_ok = 1 AND usage_details IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_usage_series_spend
         ON usage_snapshots(provider, account_id, source, captured_at DESC, id DESC)
         WHERE parsed_ok = 1 AND ({});",
        Metric::Spend.predicate()
    ))
    .map_err(|error| format!("index usage series: {error}"))
}

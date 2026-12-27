use super::{series, UsageSnapshotRow};
use rusqlite::{params, Connection, OptionalExtension};

pub(super) fn apply(
    conn: &Connection,
    row: &mut UsageSnapshotRow,
    now: i64,
    source: Option<i64>,
) -> Result<(), String> {
    for (column, guard, value, percent) in [
        (
            "session_resets_at",
            series::SESSION_RESET_VALID_SQL,
            &mut row.session_resets_at,
            &mut row.session_pct,
        ),
        (
            "weekly_resets_at",
            "1 = 1",
            &mut row.weekly_resets_at,
            &mut row.weekly_pct,
        ),
    ] {
        let sql = format!(
            "SELECT {column} FROM usage_snapshots
             WHERE provider = ?1 AND account_id IS ?2 AND parsed_ok = 1
               AND captured_at <= ?3 AND source = ?4 AND {column} IS NOT NULL AND {guard}
             ORDER BY captured_at DESC, id DESC LIMIT 1"
        );
        let reset = conn
            .query_row(
                &sql,
                params![row.provider, row.account_id, row.captured_at, source],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        // Same rule as the open client: a cycle that ended after this reading starts again at zero.
        if reset.is_some_and(|reset| row.captured_at < reset && reset <= now) {
            *percent = percent.map(|_| 0.0);
        }
        *value = reset.filter(|reset| *reset > now);
    }
    Ok(())
}

#[cfg(test)]
mod tests;

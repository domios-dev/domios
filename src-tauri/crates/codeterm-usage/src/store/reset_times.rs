use super::{series, UsageSnapshotRow};
use rusqlite::Connection;

pub(super) fn apply(
    conn: &Connection,
    row: &mut UsageSnapshotRow,
    now: i64,
    source: Option<i64>,
) -> Result<(), String> {
    let Some(source) = source else {
        return Ok(());
    };
    for (metric, value, percent) in [
        (
            series::Metric::Session,
            &mut row.session_resets_at,
            &mut row.session_pct,
        ),
        (
            series::Metric::Weekly,
            &mut row.weekly_resets_at,
            &mut row.weekly_pct,
        ),
    ] {
        if percent.is_none() {
            *value = None;
            continue;
        }
        let reset = series::latest_reset_before(
            conn,
            series::ResetCursor {
                provider: &row.provider,
                account: row.account_id.as_deref(),
                source,
                at: row.captured_at,
                id: row.id,
            },
            metric,
            false,
        )?;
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

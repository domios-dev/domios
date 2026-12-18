//! Latest parsed weekly quota at or before a fact's time.

/// One stored reading the stamp lookup can see. Failures and unparsed rows stay out.
#[derive(Debug, Clone, Copy)]
pub struct QuotaReading<'a> {
    pub captured_at_ms: i64,
    pub provider: &'a str,
    pub account_id: Option<&'a str>,
    pub parsed_ok: bool,
    pub weekly_pct: Option<f64>,
}

/// Latest parsed `weekly_pct` for `provider` captured at or before `at_ms`.
/// `account_id: Some` matches that account; `None` accepts any account.
/// A later snapshot, a failed parse, or a missing percent leaves the fact unstamped.
pub fn latest_weekly_pct(
    rows: &[QuotaReading<'_>],
    provider: &str,
    account_id: Option<&str>,
    at_ms: i64,
) -> Option<f64> {
    rows.iter()
        .filter(|row| {
            row.parsed_ok
                && row.provider == provider
                && row.captured_at_ms <= at_ms
                && row.weekly_pct.is_some()
                && account_id.is_none_or(|account| row.account_id == Some(account))
        })
        .max_by_key(|row| row.captured_at_ms)
        .and_then(|row| row.weekly_pct)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading<'a>(
        at: i64,
        provider: &'a str,
        account: Option<&'a str>,
        parsed: bool,
        weekly: Option<f64>,
    ) -> QuotaReading<'a> {
        QuotaReading {
            captured_at_ms: at,
            provider,
            account_id: account,
            parsed_ok: parsed,
            weekly_pct: weekly,
        }
    }

    #[test]
    fn latest_parsed_snapshot_at_or_before_the_fact() {
        let rows = [
            reading(1_000, "fixture-a", Some("a"), true, Some(10.0)),
            reading(2_000, "fixture-a", Some("a"), true, Some(20.0)),
            reading(3_000, "fixture-a", Some("a"), true, Some(30.0)),
            reading(2_500, "fixture-a", Some("a"), false, Some(99.0)),
            reading(2_400, "fixture-a", Some("a"), true, None),
            reading(2_200, "fixture-b", Some("a"), true, Some(5.0)),
            reading(1_800, "fixture-a", Some("b"), true, Some(7.0)),
        ];
        assert_eq!(
            latest_weekly_pct(&rows, "fixture-a", Some("a"), 2_500),
            Some(20.0)
        );
        assert_eq!(
            latest_weekly_pct(&rows, "fixture-a", Some("a"), 1_000),
            Some(10.0)
        );
        assert_eq!(latest_weekly_pct(&rows, "fixture-a", Some("a"), 999), None);
        assert_eq!(
            latest_weekly_pct(&rows, "fixture-a", None, 1_900),
            Some(7.0),
            "an unknown account uses the latest reading for the provider"
        );
        assert_eq!(
            latest_weekly_pct(&rows, "fixture-a", Some("missing"), 9_000),
            None
        );
    }
}

//! One quota stamp: the latest parsed snapshot at or before the fact's own time.
//! A recorded percent is replaced, including with `None` when no snapshot qualifies.

use codeterm_usage::UsageStore;

use crate::agent::kpi_ledger::KpiEventInput;

/// Fact `timestamp` is unix seconds. `end_ms` is the transcript end when the span is known.
pub fn fact_time_ms(timestamp_secs: u64, end_ms: Option<u64>) -> i64 {
    match end_ms {
        Some(end_ms) => end_ms as i64,
        None => (timestamp_secs as i64).saturating_mul(1000),
    }
}

/// Snapshot lookup for `event.provider` at `at_ms`. No store leaves the event untouched.
/// A store with no qualifying snapshot clears a recorded percent.
pub fn stamp_fact(store: Option<&UsageStore>, event: &mut KpiEventInput, at_ms: i64) {
    let Some(store) = store else {
        return;
    };
    if let Ok(pct) = store.weekly_pct_at(&event.provider, None, at_ms) {
        event.quota_weekly_pct = pct;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::kpi_ledger::{KpiEventInput, KpiEventKind};
    use codeterm_usage::{contract::BillingMode, UsageSample};

    fn event(recorded: Option<f64>) -> KpiEventInput {
        KpiEventInput {
            plan_id: None,
            task_id: None,
            tab_id: "tab".into(),
            role: None,
            provider: "fixture-provider".into(),
            model: None,
            timestamp: 1,
            kind: KpiEventKind::TokenUsage,
            bytes: 0,
            tokens: None,
            dedup_key: None,
            workspace_id: None,
            tab_kind: None,
            team_id: None,
            effort: None,
            quota_weekly_pct: recorded,
            work_unit_id: None,
            duration_ms: None,
        }
    }

    fn snapshot(at_ms: i64, weekly_pct: f32) -> UsageSample {
        UsageSample {
            usage_details: None,
            provider: "fixture-provider".into(),
            billing_mode: BillingMode::default(),
            limits_reported: true,
            account_id: None,
            captured_at_ms: at_ms,
            session_pct: None,
            session_resets_at_ms: None,
            weekly_pct: Some(weekly_pct),
            weekly_resets_at_ms: None,
            spend_cents: None,
            spend_limit_cents: None,
            spend_remaining_cents: None,
            spend_resets_at_ms: None,
            raw_text: "fixture quota".into(),
        }
    }

    #[test]
    fn stamp_fact_uses_the_snapshot_at_or_before_the_fact() {
        let dir = tempfile::tempdir().unwrap();
        let store = UsageStore::open(dir.path()).unwrap();
        let t1 = 1_000;
        let t2 = 5_000;
        store.insert_snapshot(&snapshot(t1, 29.0)).unwrap();
        store.insert_snapshot(&snapshot(t2, 12.0)).unwrap();
        let store = store.as_ref();

        let mut between = event(Some(12.0));
        stamp_fact(Some(store), &mut between, t1 + 1);
        assert_eq!(between.quota_weekly_pct, Some(29.0));

        let mut before = event(Some(4.0));
        stamp_fact(Some(store), &mut before, t1 - 1);
        assert_eq!(before.quota_weekly_pct, None);

        let mut at_latest = event(Some(29.0));
        stamp_fact(Some(store), &mut at_latest, t2);
        assert_eq!(at_latest.quota_weekly_pct, Some(12.0));
    }
}

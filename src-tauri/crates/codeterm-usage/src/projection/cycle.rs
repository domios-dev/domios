use super::{calendar::DayWindow, DayActual};

const RESET_TOLERANCE_MS: u64 = 60_000;
const MIDNIGHT_BRIDGE_MS: i64 = 2 * 60 * 60 * 1_000;

pub(super) struct WeeklySample {
    pub at: i64,
    pub pct: f64,
    pub reset: Option<i64>,
}

pub(super) fn cycle_samples(
    samples: &[WeeklySample],
    start: i64,
    end: i64,
) -> impl Iterator<Item = &WeeklySample> {
    let mut observed_reset = None;
    samples.iter().filter(move |sample| {
        if sample.at < start || sample.at >= end || !sample.pct.is_finite() {
            return false;
        }
        observed_reset = sample.reset.or(observed_reset);
        sample.reset.is_none_or(|reset| same_reset(reset, end))
            && observed_reset.is_none_or(|reset| same_reset(reset, end) || sample.at >= reset)
    })
}

pub(super) fn same_reset(a: i64, b: i64) -> bool {
    a.abs_diff(b) <= RESET_TOLERANCE_MS
}

pub(super) fn stable_reset(mut newest_first: impl Iterator<Item = i64>) -> Option<i64> {
    let newest = newest_first.next()?;
    Some(
        newest_first
            .take_while(|reset| same_reset(*reset, newest))
            .last()
            .unwrap_or(newest),
    )
}

#[derive(Default)]
pub struct WeeklyEnvelope {
    peak: Option<f64>,
    reset: Option<i64>,
}

impl WeeklyEnvelope {
    pub fn peak(&self) -> Option<f64> {
        self.peak
    }

    pub fn observe(&mut self, at: i64, pct: f64, reset: Option<i64>) -> Option<f64> {
        if !pct.is_finite() {
            return None;
        }
        let value = pct.clamp(0.0, 100.0);
        let reset_changed = match (self.reset, reset) {
            (Some(old), Some(new)) => !same_reset(old, new),
            (Some(old), None) => at >= old,
            _ => false,
        };
        if reset_changed {
            self.peak = Some(0.0);
            self.reset = reset;
        } else if self.reset.is_none() {
            self.reset = reset;
        }
        let before = self.peak.unwrap_or(value);
        let next = before.max(value);
        self.peak = Some(next);
        Some(next - before)
    }
}

pub(super) fn cycle_actuals(
    samples: &[WeeklySample],
    days: &[DayWindow],
    cycle_start: i64,
    cycle_end: i64,
) -> (Option<f64>, Vec<DayActual>) {
    let mut samples = cycle_samples(samples, cycle_start, cycle_end).peekable();
    let mut envelope = WeeklyEnvelope::default();
    let mut previous_at = None;
    let actuals = days
        .iter()
        .map(|day| {
            let mut pct = None;
            while let Some(sample) = samples.next_if(|sample| sample.at < day.end_ms) {
                let rise = envelope
                    .observe(sample.at, sample.pct, Some(cycle_end))
                    .unwrap_or(0.0);
                let attributable = pct.is_some()
                    || previous_at.is_some_and(|at| sample.at - at <= MIDNIGHT_BRIDGE_MS);
                pct = Some(pct.unwrap_or(0.0) + if attributable { rise } else { 0.0 });
                previous_at = Some(sample.at);
            }
            DayActual {
                day_start_ms: day.start_ms,
                pct,
            }
        })
        .collect();
    (envelope.peak(), actuals)
}

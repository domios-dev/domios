//! Projection of usage to end-of-today and end-of-cycle.
//!
//! Logic ported from `references/usage-projection/usage_projection_sim.py`
//! (validated against synthetic profiles + a SQL integration test there).
//!
//! Strategy in one paragraph:
//! Use the selected source's historical weekday and weekend hourly profiles,
//! the active cycle's observed spend, and the recent pace to project quota use.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, Datelike, Local, TimeZone, Timelike};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::store::{
    series::{head, Head, Metric},
    UsageStoreHandle,
};

mod calendar;
mod cycle;
use calendar::Calendar;
pub use cycle::WeeklyEnvelope;
use cycle::{cycle_actuals, cycle_samples, same_reset, WeeklySample};

const DAY_MS: i64 = 86_400_000;
const RECENT_WINDOW_MS: i64 = 30 * 60 * 1000;
const BASELINE_LOOKBACK_DAYS: i64 = 90;
/// Sample-pair gap threshold. Pairs further apart than this likely span a
/// period the poller wasn't running (laptop closed, working on another
/// device) — the cumulative jump can't be cleanly attributed to a single
/// hour, so we skip the pair from per-hour shape aggregation.
const SHAPE_PAIR_GAP_MS: i64 = 4 * 60 * 60 * 1000;
/// Pairs whose delta exceeds this likely represent off-device work that
/// happened in batches. Don't blame one hour for it.
const SHAPE_PAIR_DELTA_MAX: f64 = 25.0;
/// How long a baseline is kept in the in-memory cache. New rows from today
/// don't shift the rolling baseline (we exclude today), so refreshing once
/// per local-day is enough; we also re-check after this many seconds to
/// avoid serving stale data across DST shifts / clock changes.
const BASELINE_CACHE_TTL_S: i64 = 6 * 60 * 60;

// Default daily profile: office hours 9:00–20:00 with peak mid-day and zero at 20:00.
// Shape is normalized later; absolute levels are intentionally conservative near midnight.
const DEFAULT_HOURLY_WEEKDAY: [f64; 24] = [
    0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, // 7  8    9    10   11   12   13
    0.0, 0.6, 1.3, 1.5, 1.5, 1.0, 0.8, // 14   15   16   17   18  19
    1.3, 1.4, 1.3, 1.0, 0.7, 0.3, // 20 21 22 23
    0.0, 0.0, 0.0, 0.0,
];
// Weekend: shorter window, peak around lunch, done by 18.
const DEFAULT_HOURLY_WEEKEND: [f64; 24] = [
    0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.3, 0.6, 0.8, 0.8, 0.6, 0.4, 0.3, 0.2, 0.1, 0.0,
    0.0, 0.0, 0.0, 0.0, 0.0,
];

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct WeeklyProjection {
    pub cycle_start_ms: i64,
    pub cycle_end_ms: i64,
    pub current_pct: f64,
    pub end_of_today_pct: f64,
    pub end_of_cycle_pct: f64,
    pub avg_weekday_spend: f64,
    pub avg_weekend_spend: f64,
    /// Per day-of-week projected spend (0=Sun..6=Sat). Lets the UI paint each
    /// future day's bar with its own scale instead of one weekday average.
    pub dow_estimates: [f64; 7],
    pub rate_per_min_recent: f64,
    pub rest_of_today_est: f64,
    pub today_so_far: f64,
    pub confidence: Confidence,
    /// Per-day actuals for the active cycle, oldest→newest. None = no data.
    pub day_actuals: Vec<DayActual>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct DayActual {
    pub day_start_ms: i64,
    pub pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct SessionProjection {
    pub projected_pct: f64,
    pub rate_per_min: f64,
    pub will_exceed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct ProjectionResponse {
    pub session: Option<SessionProjection>,
    pub weekly: Option<WeeklyProjection>,
}

#[derive(Debug, Clone)]
struct Baseline {
    /// Normalized share of daily spend per hour (sums to 1.0). Plan-independent
    /// — captures rhythm of work, not absolute %.
    wd_hour_share: [f64; 24],
    we_hour_share: [f64; 24],
    /// Historical average daily total in absolute %. Used as a fallback prior
    /// when today's data is too sparse to extrapolate.
    wd_total_avg: f64,
    we_total_avg: f64,
    /// Per day-of-week historical average total (0=Sun..6=Sat). Captures
    /// Monday-heavy / Friday-light patterns the bucket average flattens out.
    dow_total: [f64; 7],
    /// Sample-day count per DOW — if 0, fall back to wd/we average.
    dow_n: [u32; 7],
    /// weekend_total / weekday_total — how much quieter weekends are.
    /// Plan-independent (cancels out the tier limit).
    #[allow(dead_code)] // computed signal; projection consumption pending
    we_to_wd_ratio: f64,
    confidence: Confidence,
    computed_day: i32,
    computed_at_ms: i64,
}

#[derive(Hash, PartialEq, Eq, Clone)]
struct CacheKey {
    provider: String,
    account_id: Option<String>,
    source: Option<i64>,
}

static BASELINE_CACHE: OnceLock<Mutex<HashMap<CacheKey, Baseline>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<CacheKey, Baseline>> {
    BASELINE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn local_yyyymmdd(ms: i64) -> i32 {
    yyyymmdd(local_from_ms(ms).date_naive())
}

fn yyyymmdd(dt: chrono::NaiveDate) -> i32 {
    dt.year() * 10_000 + (dt.month() as i32) * 100 + (dt.day() as i32)
}

/// Force-drop any cached baseline. Called after a successful probe insert so
/// the next projection request picks up fresh data — cheap, and avoids
/// staleness without polling.
pub fn invalidate_cache(provider: &str, account_id: Option<&str>) {
    if let Ok(mut guard) = cache().lock() {
        guard.retain(|key, _| key.provider != provider || key.account_id.as_deref() != account_id);
    }
}

pub fn compute(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    now_ms: i64,
) -> Result<ProjectionResponse, String> {
    let (session_source, weekly_source) = store.with_conn(|conn| -> Result<_, String> {
        Ok((
            head(conn, provider, account_id, Metric::Session, now_ms)?,
            head(conn, provider, account_id, Metric::Weekly, now_ms)?.map(|head| head.source),
        ))
    })?;
    let session = compute_session(store, provider, account_id, session_source, now_ms)?;
    let weekly = compute_weekly(store, provider, account_id, weekly_source, now_ms)?;
    Ok(ProjectionResponse { session, weekly })
}

fn compute_session(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    selected: Option<Head>,
    now_ms: i64,
) -> Result<Option<SessionProjection>, String> {
    let Some((selected, resets_at)) =
        selected.and_then(|head| head.reset.map(|reset| (head, reset)))
    else {
        return Ok(None);
    };
    if resets_at <= now_ms {
        return Ok(None);
    }
    store.with_conn(|conn| {
        let current_pct = conn
            .query_row(
                "SELECT session_pct FROM usage_snapshots WHERE id = ?1",
                [selected.id],
                |row| row.get::<_, f64>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let Some(current_pct) = current_pct else {
            return Ok(None);
        };
        let mut window_stmt = conn
            .prepare(
                r#"SELECT captured_at, session_pct
                     FROM usage_snapshots
                     WHERE provider = ?1
                       AND parsed_ok = 1
                       AND account_id IS ?2
                       AND captured_at <= ?3
                       AND source = ?5
                       AND (ABS(session_resets_at - ?4) <= 60000 OR (
                         session_resets_at IS NULL AND captured_at >= (
                           SELECT MIN(captured_at) FROM usage_snapshots
                           WHERE provider = ?1 AND account_id IS ?2 AND source = ?5 AND parsed_ok = 1
                             AND session_pct IS NOT NULL AND ABS(session_resets_at - ?4) <= 60000
                         )
                       ))
                       AND session_pct IS NOT NULL
                     ORDER BY captured_at ASC"#,
            )
            .map_err(|e| format!("prepare session window: {}", e))?;
        let rows: Vec<(i64, f64)> = window_stmt
            .query_map(
                params![provider, account_id, now_ms, resets_at, selected.source],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?)),
            )
            .map_err(|e| format!("query session window: {}", e))?
            .filter_map(Result::ok)
            .collect();
        if rows.len() < 2 {
            return Ok(None);
        }
        let first = rows.first().copied().unwrap();
        let last = rows.last().copied().unwrap();
        let dt_ms = last.0 - first.0;
        if dt_ms < 60_000 {
            return Ok(None);
        }
        let d_pct = (last.1 - first.1).max(0.0);
        let rate_per_ms = d_pct / dt_ms as f64;
        if rate_per_ms <= 0.0 {
            return Ok(None);
        }
        let remaining_ms = (resets_at - now_ms).max(0) as f64;
        let projected = (current_pct + rate_per_ms * remaining_ms).min(200.0);
        Ok(Some(SessionProjection {
            projected_pct: projected,
            rate_per_min: rate_per_ms * 60_000.0,
            will_exceed: projected >= 100.0,
        }))
    })
}

fn compute_weekly(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    source: Option<i64>,
    now_ms: i64,
) -> Result<Option<WeeklyProjection>, String> {
    let calendar = Calendar(Local);
    let Some(ActiveWeek {
        start: cycle_start,
        end: cycle_end_ms,
        samples,
    }) = active_weekly_samples(store, provider, account_id, source, now_ms, &calendar)?
    else {
        return Ok(None);
    };
    let windows = calendar.windows(cycle_start, cycle_end_ms)?;
    let (current_pct, day_actuals) = cycle_actuals(&samples, &windows, cycle_start, cycle_end_ms);
    let Some(current_pct) = current_pct else {
        return Ok(None);
    };
    let baseline = baseline_for(store, provider, account_id, source, now_ms)?;
    let today_start = calendar.start_of_day(now_ms)?;
    let today_so_far = day_actuals
        .iter()
        .find(|day| day.day_start_ms == today_start)
        .and_then(|day| day.pct)
        .unwrap_or(0.0);
    let rate_per_min = recent_envelope_rate(&samples, cycle_start, cycle_end_ms, now_ms);

    let now_local = local_from_ms(now_ms);
    let today_dow = now_local.weekday().num_days_from_sunday();
    let today_is_we = today_dow == 0 || today_dow == 6;
    let shape: [f64; 24] = if today_is_we {
        baseline.we_hour_share
    } else {
        baseline.wd_hour_share
    };
    // Prefer per-DOW total when we have enough samples for today's DOW, else fall back to the weekend/weekday bucket average.
    let hist_today_total = if baseline.dow_n[today_dow as usize] >= 3 {
        baseline.dow_total[today_dow as usize]
    } else if today_is_we {
        baseline.we_total_avg
    } else {
        baseline.wd_total_avg
    };

    // How much of today's daily shape has already elapsed.
    let cur_hour = now_local.hour() as usize;
    let minute_frac = (now_local.minute() as f64 / 60.0).clamp(0.0, 1.0);
    let mut share_used: f64 = (0..cur_hour).map(|h| shape[h]).sum();
    share_used += shape[cur_hour] * minute_frac;
    share_used = share_used.clamp(0.0, 1.0);

    // Blend observed pace with historical prior, then floor at today's current total.
    // Increase weight of live shape as the day matures.
    let est_today_total: f64 = if share_used >= 0.05 && today_so_far > 0.0 {
        let extrapolated = today_so_far / share_used;
        let hist_weight = (1.0 - share_used).clamp(0.2, 0.8);
        let extr_weight = 1.0 - hist_weight;
        let blended = if hist_today_total > 0.0 {
            extr_weight * extrapolated + hist_weight * hist_today_total
        } else {
            extrapolated
        };
        blended.max(today_so_far)
    } else {
        hist_today_total.max(today_so_far)
    };

    let rest_of_today = (est_today_total - today_so_far).max(0.0);
    let end_of_today = current_pct + rest_of_today;

    // today's observed total compares to what's typical for today's DOW — if today is running 1.2× usual Monday, project 1.2× usual Tuesday too.
    let today_dow_hist = if baseline.dow_n[today_dow as usize] >= 3 {
        baseline.dow_total[today_dow as usize]
    } else if today_is_we {
        baseline.we_total_avg
    } else {
        baseline.wd_total_avg
    };
    let scale = if today_dow_hist > 0.0 {
        (est_today_total / today_dow_hist).clamp(0.3, 3.0)
    } else {
        1.0
    };

    let dow_estimate = |dow: usize| -> f64 {
        let hist = if baseline.dow_n[dow] >= 3 {
            baseline.dow_total[dow]
        } else if dow == 0 || dow == 6 {
            baseline.we_total_avg
        } else {
            baseline.wd_total_avg
        };
        // 50% scaled-by-today-pace + 50% pure historical = soft revert to mean.
        0.5 * (hist * scale) + 0.5 * hist
    };

    let est_wd_total = (1..=5).map(|d| dow_estimate(d)).sum::<f64>() / 5.0;
    let est_we_total = (dow_estimate(0) + dow_estimate(6)) / 2.0;
    let dow_estimates: [f64; 7] = std::array::from_fn(dow_estimate);
    let end_of_cycle =
        end_of_today + calendar.future_spend(now_ms, cycle_end_ms, &dow_estimates)?;

    Ok(Some(WeeklyProjection {
        cycle_start_ms: cycle_start,
        cycle_end_ms,
        current_pct,
        end_of_today_pct: end_of_today.min(200.0),
        end_of_cycle_pct: end_of_cycle.min(200.0),
        avg_weekday_spend: est_wd_total,
        avg_weekend_spend: est_we_total,
        dow_estimates,
        rate_per_min_recent: rate_per_min,
        rest_of_today_est: rest_of_today,
        today_so_far,
        confidence: baseline.confidence.clone(),
        day_actuals,
    }))
}

struct ActiveWeek {
    start: i64,
    end: i64,
    samples: Vec<WeeklySample>,
}

fn active_weekly_samples<Tz: TimeZone>(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    source: Option<i64>,
    now_ms: i64,
    calendar: &Calendar<Tz>,
) -> Result<Option<ActiveWeek>, String> {
    store.with_conn(|conn| {
        let samples = weekly_samples(
            conn,
            provider,
            account_id,
            source,
            now_ms - 8 * DAY_MS,
            now_ms,
        )?;
        let Some(latest) = samples.last() else {
            return Ok(None);
        };
        let reset = cycle::stable_reset(
            samples
                .iter()
                .filter(|sample| sample.pct.is_finite())
                .rev()
                .filter_map(|sample| sample.reset),
        );
        let (start, end) = match reset {
            Some(reset) if reset > now_ms => (reset - 7 * DAY_MS, reset),
            Some(reset) if latest.at < reset => return Ok(None),
            Some(reset) => {
                let start = reset + (now_ms - reset).div_euclid(7 * DAY_MS) * (7 * DAY_MS);
                (start, start + 7 * DAY_MS)
            }
            None => {
                let weekday = calendar.at(now_ms)?.weekday().num_days_from_monday() as i64;
                (
                    calendar.shift_start(now_ms, -weekday)?,
                    calendar.shift_start(now_ms, 7 - weekday)?,
                )
            }
        };
        Ok(Some(ActiveWeek {
            start,
            end,
            samples,
        }))
    })
}

fn weekly_samples(
    conn: &rusqlite::Connection,
    provider: &str,
    account_id: Option<&str>,
    source: Option<i64>,
    start: i64,
    through: i64,
) -> Result<Vec<WeeklySample>, String> {
    let mut statement = conn
        .prepare(
            "SELECT captured_at, weekly_pct, weekly_resets_at FROM usage_snapshots
             WHERE provider = ?1 AND account_id IS ?2 AND source = ?3 AND parsed_ok = 1
               AND captured_at >= ?4 AND captured_at <= ?5 AND weekly_pct IS NOT NULL
             ORDER BY captured_at, id",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(
            params![provider, account_id, source, start, through],
            |row| {
                Ok(WeeklySample {
                    at: row.get(0)?,
                    pct: row.get(1)?,
                    reset: row.get(2)?,
                })
            },
        )
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())
}

fn recent_envelope_rate(
    samples: &[WeeklySample],
    cycle_start: i64,
    cycle_end: i64,
    now: i64,
) -> f64 {
    let mut peak: Option<f64> = None;
    let mut recent = None;
    let mut last = None;
    for sample in cycle_samples(samples, cycle_start, cycle_end) {
        let pct = sample.pct.clamp(0.0, 100.0);
        let before = *peak.get_or_insert(pct);
        if sample.at >= now - RECENT_WINDOW_MS {
            recent.get_or_insert((sample.at, before.max(pct)));
            last = Some(sample.at);
        }
        peak = Some(before.max(pct));
    }
    match (recent, last, peak) {
        (Some((first_at, first_peak)), Some(last_at), Some(peak)) if last_at > first_at => {
            (peak - first_peak) / ((last_at - first_at) as f64 / 60_000.0)
        }
        _ => 0.0,
    }
}

fn baseline_for(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    source: Option<i64>,
    now_ms: i64,
) -> Result<Baseline, String> {
    let key = CacheKey {
        provider: provider.to_string(),
        account_id: account_id.map(str::to_string),
        source,
    };
    let today_yyyymmdd = local_yyyymmdd(now_ms);
    if let Ok(guard) = cache().lock() {
        if let Some(cached) = guard.get(&key) {
            let age_s = (now_ms - cached.computed_at_ms) / 1000;
            if cached.computed_day == today_yyyymmdd && age_s < BASELINE_CACHE_TTL_S {
                return Ok(cached.clone());
            }
        }
    }
    let fresh = compute_baseline(store, provider, account_id, source, now_ms)?;
    if let Ok(mut guard) = cache().lock() {
        guard.insert(key, fresh.clone());
    }
    Ok(fresh)
}

fn compute_baseline(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    source: Option<i64>,
    now_ms: i64,
) -> Result<Baseline, String> {
    compute_baseline_with_calendar(
        store,
        provider,
        account_id,
        source,
        now_ms,
        &Calendar(Local),
    )
}

fn compute_baseline_with_calendar<Tz: TimeZone>(
    store: &UsageStoreHandle,
    provider: &str,
    account_id: Option<&str>,
    source: Option<i64>,
    now_ms: i64,
    calendar: &Calendar<Tz>,
) -> Result<Baseline, String> {
    let today_start_ms = calendar.start_of_day(now_ms)?;
    let lookback_start_ms = calendar.shift_start(now_ms, -BASELINE_LOOKBACK_DAYS)?;

    {
        let samples = store.with_conn(|conn| {
            weekly_samples(
                conn,
                provider,
                account_id,
                source,
                lookback_start_ms,
                today_start_ms - 1,
            )
        })?;

        // Bucket samples per local day; assign each delta to the later sample's local hour.
        // This works on sparse histories — even one sample per hour produces signal.
        let mut day_buckets: HashMap<String, (bool, [f64; 24], Vec<(i64, f64, Option<i64>)>)> =
            HashMap::new();
        for sample in samples.into_iter().filter(|sample| sample.pct.is_finite()) {
            let local = calendar.at(sample.at)?;
            let day = local.date_naive().to_string();
            let dow = local.weekday().num_days_from_sunday();
            let is_we = dow == 0 || dow == 6;
            let entry = day_buckets
                .entry(day)
                .or_insert((is_we, [0.0; 24], Vec::new()));
            entry.0 = is_we;
            entry
                .2
                .push((sample.at, sample.pct.clamp(0.0, 100.0), sample.reset));
        }

        // shape keeps the intra-day hour distribution signal stable.
        let mut day_hours: HashMap<String, (bool, [f64; 24], f64)> = HashMap::new();
        let mut day_dows: HashMap<String, usize> = HashMap::new();
        for (day, (is_we, _empty_hours, mut samples)) in day_buckets {
            samples.sort_by_key(|s| s.0);
            if let Some(first) = samples.first() {
                let dow = calendar.at(first.0)?.weekday().num_days_from_sunday() as usize;
                day_dows.insert(day.clone(), dow);
            }
            let mut hours = [0.0_f64; 24];
            let mut day_total = 0.0_f64;
            let mut peak = samples.first().map_or(0.0, |sample| sample.1);
            for w in samples.windows(2) {
                let (ts_a, _, reset_a) = w[0];
                let (ts_b, pct_b, reset_b) = w[1];
                if let (Some(a), Some(b)) = (reset_a, reset_b) {
                    if !same_reset(a, b) {
                        peak = pct_b;
                        continue;
                    }
                }
                let delta = (pct_b - peak).max(0.0);
                peak = peak.max(pct_b);
                // ALWAYS counts toward day total (capture genuine activity).
                day_total += delta;
                // hours[] without losing the magnitude from day_total.
                let gap_ms = ts_b - ts_a;
                if gap_ms > SHAPE_PAIR_GAP_MS || delta > SHAPE_PAIR_DELTA_MAX {
                    continue;
                }
                let h = calendar.at(ts_b)?.hour().clamp(0, 23) as usize;
                hours[h] += delta;
            }
            day_hours.insert(day, (is_we, hours, day_total));
        }

        // robust against vacation weeks / odd outliers that would bias a mean.
        let mut wd_share_sum = [0.0_f64; 24];
        let mut we_share_sum = [0.0_f64; 24];
        let mut wd_share_n = 0u32;
        let mut we_share_n = 0u32;
        let mut wd_totals: Vec<f64> = Vec::new();
        let mut we_totals: Vec<f64> = Vec::new();
        let mut dow_totals: [Vec<f64>; 7] = Default::default();
        let mut wd_n = 0u32;
        let mut we_n = 0u32;
        for (day, (is_we, hours, day_total)) in &day_hours {
            if *day_total <= 0.0 {
                continue;
            }
            let dow_idx: usize = day_dows.get(day).copied().unwrap_or(0);
            dow_totals[dow_idx].push(*day_total);
            if *is_we {
                we_totals.push(*day_total);
                we_n += 1;
            } else {
                wd_totals.push(*day_total);
                wd_n += 1;
            }
            // Shape contribution: only if this day had unfiltered pair signal.
            let hour_total: f64 = hours.iter().sum();
            if hour_total <= 0.0 {
                continue;
            }
            if *is_we {
                for h in 0..24 {
                    we_share_sum[h] += hours[h] / hour_total;
                }
                we_share_n += 1;
            } else {
                for h in 0..24 {
                    wd_share_sum[h] += hours[h] / hour_total;
                }
                wd_share_n += 1;
            }
        }

        fn median(mut xs: Vec<f64>) -> f64 {
            if xs.is_empty() {
                return 0.0;
            }
            xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let n = xs.len();
            if n % 2 == 1 {
                xs[n / 2]
            } else {
                (xs[n / 2 - 1] + xs[n / 2]) / 2.0
            }
        }
        let wd_total_sum = median(wd_totals);
        let we_total_sum = median(we_totals);

        let total_days = wd_n + we_n;
        let confidence = match total_days {
            0..=2 => Confidence::Low,
            3..=6 => Confidence::Medium,
            _ => Confidence::High,
        };

        let default_wd_sum: f64 = DEFAULT_HOURLY_WEEKDAY.iter().sum();
        let default_we_sum: f64 = DEFAULT_HOURLY_WEEKEND.iter().sum();
        let default_wd_share: [f64; 24] = std::array::from_fn(|h| {
            if default_wd_sum > 0.0 {
                DEFAULT_HOURLY_WEEKDAY[h] / default_wd_sum
            } else {
                0.0
            }
        });
        let default_we_share: [f64; 24] = std::array::from_fn(|h| {
            if default_we_sum > 0.0 {
                DEFAULT_HOURLY_WEEKEND[h] / default_we_sum
            } else {
                0.0
            }
        });

        let wd_hour_share: [f64; 24] = if wd_share_n >= 2 {
            std::array::from_fn(|h| wd_share_sum[h] / wd_share_n as f64)
        } else {
            default_wd_share
        };
        let we_hour_share: [f64; 24] = if we_share_n >= 2 {
            std::array::from_fn(|h| we_share_sum[h] / we_share_n as f64)
        } else {
            default_we_share
        };
        // wd_total_sum / we_total_sum are MEDIANS (renamed signature for clarity).
        let wd_total_avg = if wd_n > 0 {
            wd_total_sum
        } else {
            default_wd_sum
        };
        let we_total_avg = if we_n > 0 {
            we_total_sum
        } else {
            default_we_sum
        };
        let we_to_wd_ratio = if wd_total_avg > 0.0 {
            (we_total_avg / wd_total_avg).clamp(0.02, 2.0)
        } else {
            0.2
        };

        let mut dow_total = [0.0_f64; 7];
        let mut dow_n_out = [0u32; 7];
        for d in 0..7 {
            let n = dow_totals[d].len() as u32;
            dow_n_out[d] = n;
            dow_total[d] = if n > 0 {
                median(std::mem::take(&mut dow_totals[d]))
            } else {
                if d == 0 || d == 6 {
                    we_total_avg
                } else {
                    wd_total_avg
                }
            };
        }

        Ok(Baseline {
            wd_hour_share,
            we_hour_share,
            wd_total_avg,
            we_total_avg,
            dow_total,
            dow_n: dow_n_out,
            we_to_wd_ratio,
            confidence,
            computed_day: yyyymmdd(calendar.at(now_ms)?.date_naive()),
            computed_at_ms: now_ms,
        })
    }
}

fn local_from_ms(ms: i64) -> DateTime<Local> {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(|| Local.timestamp_opt(0, 0).unwrap())
}

#[cfg(test)]
fn local_start_of_day_ms(ms: i64) -> i64 {
    Calendar(Local).start_of_day(ms).unwrap()
}

#[cfg(test)]
mod tests;

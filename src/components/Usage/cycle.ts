import type { UsageSnapshot } from "../../types/usage";

export type CycleRange = "week" | "month" | "year";

export interface Bucket {
  label: string;
  /** Actual delta spent this day (cumulative_end - cumulative_start). Null until we have data. */
  pct: number | null;
  /** Planned budget for this day. Set for today + future days, null for past. */
  target: number | null;
  /** True for future-only bars (dashed outline, no fill). */
  projected: boolean;
  /** True for the in-progress day — filled bar + dashed outline overlay. */
  current: boolean;
  start: number;
  end: number;
  isWeekend?: boolean;
  isFuture?: boolean;
}

const DAY = 24 * 60 * 60 * 1000;

/** Providers stamp each snapshot's reset time with seconds of jitter, so resets this close are one cycle. */
export const RESET_MATCH_TOLERANCE_MS = 60_000;

export function sameReset(a: number, b: number): boolean {
  return Math.abs(a - b) <= RESET_MATCH_TOLERANCE_MS;
}

/** Index of the first bucket whose cumulative end-of-day total crosses 100%.
 * Past day actuals + today/future targets. Returns -1 when the projection
 * stays under 100% through the whole cycle. */
export function findOverspendIndex(buckets: Bucket[], usedPct?: number | null): number {
  return cumByBucket(buckets, usedPct).findIndex((cum) => cum > 100);
}

/** Cumulative end-of-day total per bucket. `usedPct` is the provider's own reading: spend this
 * computer did not see day by day (another machine, app closed) still counts against the limit. */
export function cumByBucket(buckets: Bucket[], usedPct?: number | null): number[] {
  const seen = buckets.reduce((sum, b) => sum + (b.isFuture ? 0 : (b.pct ?? 0)), 0);
  let cum = Math.max(0, (usedPct ?? 0) - seen);
  return buckets.map((b) => {
    const day =
      b.isFuture || b.current
        ? (b.target ?? b.pct ?? 0)
        : (b.pct ?? 0);
    cum += day;
    return cum;
  });
}

function localStartOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function isWeekend(ms: number): boolean {
  const day = new Date(ms).getDay();
  return day === 0 || day === 6;
}

export interface DayActualInput {
  day_start_ms: number;
  pct: number | null;
}

export interface BucketProjection {
  avgWeekdaySpend: number;
  avgWeekendSpend: number;
  dowEstimates?: number[];
  restOfTodayEst: number;
  dayActuals?: DayActualInput[];
}

export function buildWeekBuckets(
  rows: UsageSnapshot[],
  cycleStart: number,
  cycleEnd: number,
  projection: BucketProjection | null,
  now = Date.now(),
): Bucket[] {
  const todayStart = localStartOfDay(now);
  const days = weekDayWindows(cycleStart, cycleEnd);
  const actualByDay = new Map(
    (projection?.dayActuals ?? weeklyActuals(rows, days, cycleStart, cycleEnd, now).dayActuals)
      .map((day) => [day.day_start_ms, day.pct]),
  );

  const buckets: Bucket[] = [];
  for (const { start: d, end: dayEnd } of days) {
    const label = new Date(d).toLocaleDateString(undefined, { weekday: "short" });
    const isToday = d === todayStart;
    const isFuture = d > todayStart;
    const pct = isFuture ? null : (actualByDay.get(d) ?? null);
    buckets.push({
      label,
      pct,
      target: null,
      projected: false,
      current: isToday,
      start: d,
      end: dayEnd,
      isWeekend: isWeekend(d),
      isFuture,
    });
  }

  if (!projection && !buckets.some((bucket) => bucket.pct != null)) return buckets;

  const dayBaseline = (b: Bucket): number => {
    if (!projection) return 0;
    if (projection.dowEstimates && projection.dowEstimates.length === 7) {
      const dow = new Date(b.start).getDay();
      return projection.dowEstimates[dow];
    }
    return b.isWeekend ? projection.avgWeekendSpend : projection.avgWeekdaySpend;
  };

  const todayBucket = buckets.find((b) => b.current);
  if (todayBucket) {
    if (projection) {
      const todaySoFar = todayBucket.pct ?? 0;
      todayBucket.target = todaySoFar + Math.max(0, projection.restOfTodayEst);
    } else {
      const pastCum = buckets
        .filter((b) => !b.current && !b.isFuture)
        .reduce((sum, b) => sum + (b.pct ?? 0), 0);
      const remainingDays = buckets.filter((b) => b.current || b.isFuture).length;
      const remainingAtMidnight = Math.max(0, 100 - pastCum);
      todayBucket.target = remainingDays > 0 ? remainingAtMidnight / remainingDays : null;
    }
  }

  const futureBuckets = buckets.filter((b) => b.isFuture);
  if (projection) {
    for (const b of futureBuckets) {
      const v = dayBaseline(b);
      b.pct = v;
      b.target = v;
      b.projected = true;
    }
  } else {
    const allKnownCum = buckets
      .filter((b) => !b.isFuture)
      .reduce((sum, b) => sum + (b.pct ?? 0), 0);
    const futureBudget =
      futureBuckets.length > 0 ? Math.max(0, 100 - allKnownCum) / futureBuckets.length : 0;
    for (const b of futureBuckets) {
      b.pct = futureBudget;
      b.target = futureBudget;
      b.projected = true;
    }
  }

  return buckets;
}

export interface WeekDayWindow {
  start: number;
  end: number;
}

export function weekDayWindows(cycleStart: number, cycleEnd: number): WeekDayWindow[] {
  const days: WeekDayWindow[] = [];
  for (let start = localStartOfDay(cycleStart); start < cycleEnd;) {
    const next = new Date(start);
    next.setDate(next.getDate() + 1);
    next.setHours(0, 0, 0, 0);
    const end = Math.min(next.getTime(), cycleEnd);
    days.push({ start, end });
    start = end;
  }
  return days;
}

export function hasQuotaSample(row: UsageSnapshot): boolean {
  return row.parsed_ok && (Number.isFinite(row.session_pct) || Number.isFinite(row.weekly_pct));
}

type WeeklySample = Pick<UsageSnapshot, "captured_at" | "parsed_ok" | "weekly_pct" | "weekly_resets_at">;

export function weeklyActuals(
  rows: WeeklySample[],
  days: WeekDayWindow[],
  cycleStart: number,
  cycleEnd: number,
  now: number,
): { currentPct: number | null; dayActuals: DayActualInput[] } {
  const samples = rows
    .filter((row) => row.parsed_ok && Number.isFinite(row.weekly_pct)
      && row.captured_at >= cycleStart && row.captured_at < cycleEnd && row.captured_at <= now)
    .sort((a, b) => a.captured_at - b.captured_at);
  const midnightBridge = 2 * 60 * 60 * 1000;
  let peak: number | null = null;
  let previousAt: number | null = null;
  let index = 0;
  let observedReset: number | null = null;
  const dayActuals = days.map((day) => {
    let pct: number | null = null;
    while (index < samples.length && samples[index].captured_at < day.end) {
      const row = samples[index++];
      observedReset = row.weekly_resets_at ?? observedReset;
      if ((row.weekly_resets_at != null && !sameReset(row.weekly_resets_at, cycleEnd))
        || (observedReset != null && !sameReset(observedReset, cycleEnd) && row.captured_at < observedReset)) {
        continue;
      }
      const value = Math.max(0, Math.min(100, row.weekly_pct!));
      const before = peak ?? value;
      const next = Math.max(before, value);
      const attributable: boolean = pct != null || (previousAt != null && row.captured_at - previousAt <= midnightBridge);
      pct = (pct ?? 0) + (attributable ? next - before : 0);
      peak = next;
      previousAt = row.captured_at;
    }
    return { day_start_ms: day.start, pct };
  });
  return { currentPct: peak, dayActuals };
}

export function buildMonthBuckets(rows: UsageSnapshot[], now: number): Bucket[] {
  const monthStart = new Date(now);
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const buckets: Bucket[] = [];
  let weekStart = monthStart.getTime();
  while (true) {
    const weekEnd = weekStart + 7 * DAY;
    const inRange = rows.filter(
      (r) => r.parsed_ok && r.captured_at >= weekStart && r.captured_at < weekEnd && r.weekly_pct != null,
    );
    const peak = inRange.length > 0 ? Math.max(...inRange.map((r) => r.weekly_pct!)) : null;
    const label = `W${Math.floor((weekStart - monthStart.getTime()) / (7 * DAY)) + 1}`;
    buckets.push({
      label,
      pct: peak,
      target: null,
      projected: false,
      current: false,
      start: weekStart,
      end: weekEnd,
      isFuture: weekStart > now,
    });
    weekStart = weekEnd;
    if (weekStart > now + 7 * DAY) break;
    if (buckets.length >= 6) break;
  }
  return buckets;
}

export function buildYearBuckets(rows: UsageSnapshot[], now: number): Bucket[] {
  const year = new Date(now).getFullYear();
  const buckets: Bucket[] = [];
  for (let m = 0; m < 12; m++) {
    const monthStart = new Date(year, m, 1).getTime();
    const monthEnd = new Date(year, m + 1, 1).getTime();
    const inRange = rows.filter(
      (r) => r.parsed_ok && r.captured_at >= monthStart && r.captured_at < monthEnd && r.weekly_pct != null,
    );
    const peak = inRange.length > 0 ? Math.max(...inRange.map((r) => r.weekly_pct!)) : null;
    const label = new Date(year, m, 1).toLocaleDateString(undefined, { month: "short" });
    buckets.push({
      label,
      pct: peak,
      target: null,
      projected: false,
      current: false,
      start: monthStart,
      end: monthEnd,
      isFuture: monthStart > now,
    });
  }
  return buckets;
}

/** Soonest future reset timestamp across session/weekly/spend, or null when
 * every timer is absent or already past. Drives the auto-refresh wake-up. */
export function nextResetAt(snap: UsageSnapshot, nowMs: number): number | null {
  const future = [snap.session_resets_at, snap.weekly_resets_at, snap.spend_resets_at].filter(
    (r): r is number => r != null && r > nowMs,
  );
  return future.length > 0 ? Math.min(...future) : null;
}

/** Optimistically reset any metric whose timer has elapsed: a passed cycle
 * boundary means the new cycle starts at zero. Returns a fresh object (no
 * mutation) or the same reference when nothing expired. The real values land
 * via the next probe; this only avoids showing a stale full bar at rollover. */
export function zeroExpiredResets(snap: UsageSnapshot, nowMs: number): UsageSnapshot {
  const passed = (r: number | null): boolean => r != null && r <= nowMs;
  if (!passed(snap.session_resets_at) && !passed(snap.weekly_resets_at) && !passed(snap.spend_resets_at)) {
    return snap;
  }
  const next = { ...snap };
  if (passed(snap.session_resets_at)) {
    next.session_pct = snap.session_pct == null ? null : 0;
    next.session_resets_at = null;
  }
  if (passed(snap.weekly_resets_at)) {
    next.weekly_pct = snap.weekly_pct == null ? null : 0;
    next.weekly_resets_at = null;
  }
  if (passed(snap.spend_resets_at)) {
    next.spend_cents = snap.spend_cents == null ? null : 0;
    next.spend_resets_at = null;
  }
  return next;
}

export function activeWeeklyCycle(rows: UsageSnapshot[], now = Date.now()): { start: number; end: number } {
  const resets = rows
    .filter((row) => row.parsed_ok && Number.isFinite(row.weekly_pct)
      && row.weekly_resets_at != null && row.captured_at <= now && row.captured_at >= now - 8 * DAY)
    .sort((a, b) => b.captured_at - a.captured_at || b.id - a.id)
    .map((row) => row.weekly_resets_at!);
  const newestReset = resets[0];
  let latestReset = newestReset;
  for (const reset of resets) {
    if (!sameReset(reset, newestReset)) break;
    latestReset = reset;
  }
  const week = 7 * DAY;
  if (latestReset != null) {
    const start = latestReset > now
      ? latestReset - week
      : latestReset + Math.floor((now - latestReset) / week) * week;
    return { start, end: start + week };
  }
  const start = new Date(localStartOfDay(now));
  start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  end.setHours(0, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

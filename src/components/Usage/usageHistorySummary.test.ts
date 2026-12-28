import { expect, it } from "vitest";
import { computeUsageHistorySummary, weeklySampleAverageLabel } from "./usageHistorySummary";
import { weeklyActuals } from "./cycle";

it("distinguishes an average of sampled readings across resets from the active cycle peak", () => {
  const day = 86_400_000;
  const rows = [
    { captured_at: 5 * day, parsed_ok: true, session_pct: null, weekly_pct: 49, weekly_resets_at: 6 * day },
    { captured_at: 6 * day + 100, parsed_ok: true, session_pct: null, weekly_pct: 17, weekly_resets_at: 13 * day },
  ];
  const summary = computeUsageHistorySummary(rows);
  expect(summary.avgWeekly).toBe(33);
  expect(summary.weeklySamples).toBe(2);
  expect(weeklySampleAverageLabel(summary.weeklySamples)).toBe("Average of 2 weekly readings");
  const active = weeklyActuals(rows, [{ start: 6 * day, end: 7 * day }], 6 * day, 13 * day, 6 * day + 1000);
  expect(active.currentPct).toBe(17);
});

it("counts only finite weekly readings and keeps missing readings out of the denominator", () => {
  const rows = [
    { captured_at: 1, session_pct: 10, weekly_pct: 20 },
    { captured_at: 2, session_pct: null, weekly_pct: null },
    { captured_at: 3, session_pct: NaN, weekly_pct: Infinity },
  ];
  expect(computeUsageHistorySummary(rows)).toMatchObject({ avgWeekly: 20, weeklySamples: 1, avgSession: 10 });
  expect(computeUsageHistorySummary([]).avgWeekly).toBeNull();
});

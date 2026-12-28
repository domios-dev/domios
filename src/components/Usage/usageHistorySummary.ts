import type { UsageSnapshot } from "../../types/usage";

type HistoryReading = Pick<UsageSnapshot, "captured_at" | "session_pct" | "weekly_pct">;

export function computeUsageHistorySummary(rows: readonly HistoryReading[]) {
  let sessionSum = 0;
  let sessionCount = 0;
  let weeklySum = 0;
  let weeklySamples = 0;
  let latestAt: number | null = null;
  for (const row of rows) {
    if (typeof row.session_pct === "number" && Number.isFinite(row.session_pct)) {
      sessionSum += row.session_pct;
      sessionCount++;
    }
    if (typeof row.weekly_pct === "number" && Number.isFinite(row.weekly_pct)) {
      weeklySum += row.weekly_pct;
      weeklySamples++;
    }
    latestAt = Math.max(latestAt ?? row.captured_at, row.captured_at);
  }
  return { avgSession: sessionCount > 0 ? sessionSum / sessionCount : null,
    avgWeekly: weeklySamples > 0 ? weeklySum / weeklySamples : null, weeklySamples, latestAt, samples: rows.length };
}

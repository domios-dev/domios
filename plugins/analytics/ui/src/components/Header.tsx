import type { AnalyticsSnapshot } from "@codeterm/plugin-sdk";
import { Segmented } from "../../../../../src/components/shared/Segmented";
import { DASHBOARD_MODE_OPTIONS, type DashboardMode } from "../model/compare";
import { formatClock, formatStamp } from "../model/format";

export function Header({
  snapshot,
  filterCount,
  mode,
  onMode,
}: {
  snapshot: AnalyticsSnapshot | null;
  filterCount: number;
  mode: DashboardMode;
  onMode: (mode: DashboardMode) => void;
}) {
  const since = snapshot?.recording.first_recorded_at ?? null;
  return (
    <header className="analytics-head">
      <div className="analytics-head-main">
        <h1 id="analytics-title" className="analytics-title">
          Analytics
        </h1>
        <p className="analytics-scope" data-testid="analytics-scope">
          <span className="ct-small-pill analytics-pill-accent">This machine</span>
          <span>
            {mode === "compare"
              ? "Fair per-task cell compare"
              : filterCount > 0
                ? `${filterCount} ${filterCount === 1 ? "filter" : "filters"} applied`
                : "Every workspace, team and plan"}
          </span>
          {since !== null && <span>Recorded since {formatStamp(since)}</span>}
          <span>Other machines on your mesh aren't included</span>
        </p>
      </div>
      <div className="analytics-head-side">
        <Segmented
          value={mode}
          options={DASHBOARD_MODE_OPTIONS}
          onChange={onMode}
          aria-label="Analytics mode"
          data-testid="analytics-mode"
          height={26}
          className="analytics-seg"
        />
        {snapshot && (
          <span className="mc-board-caption" data-testid="analytics-as-of">
            as of {formatClock(snapshot.as_of * 1000)}
          </span>
        )}
      </div>
    </header>
  );
}

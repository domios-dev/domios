import type { AnalyticsSnapshot } from "@codeterm/plugin-sdk";
import { t, tp } from "@codeterm/chat-core";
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
  const modeOptions = DASHBOARD_MODE_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }));
  return (
    <header className="analytics-head">
      <div className="analytics-head-main">
        <h1 id="analytics-title" className="analytics-title">
          {t("Analytics")}
        </h1>
        <p className="analytics-scope" data-testid="analytics-scope">
          <span className="ct-small-pill analytics-pill-accent">{t("This machine")}</span>
          <span>
            {mode === "compare"
              ? t("Fair per-task cell compare")
              : filterCount > 0
                ? tp("{count} filter applied", "{count} filters applied", filterCount)
                : t("Every workspace, team and plan")}
          </span>
          {since !== null && <span>{t("Recorded since {time}", { time: formatStamp(since) })}</span>}
          <span>{t("Other machines on your mesh aren't included")}</span>
        </p>
      </div>
      <div className="analytics-head-side">
        <Segmented
          value={mode}
          options={modeOptions}
          onChange={onMode}
          aria-label={t("Analytics mode")}
          data-testid="analytics-mode"
          height={26}
          className="analytics-seg"
        />
        {snapshot && (
          <span className="mc-board-caption" data-testid="analytics-as-of">
            {t("as of {time}", { time: formatClock(snapshot.as_of * 1000) })}
          </span>
        )}
      </div>
    </header>
  );
}

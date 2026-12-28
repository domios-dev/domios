import "./history.css";
import { computeUsageHistorySummary } from "./usageHistorySummary";
import { useEffect, useMemo, useRef, useState } from "react";
import { useChatBlockActivity } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { getLocale, msg, t, tp } from "../../i18n";
import { createPortal } from "react-dom";
import { invoke } from "../../lib/bridge";
import { BusySpinner } from "../shared/BusyState";
import { RefreshCw, X, TriangleAlert } from "lucide-react";
import { useUsageHistory, useUsageProjection } from "../../hooks/useUsageSnapshot";
import { formatRelative } from "./format";
import { UsageChart, type Range } from "./UsageChart";
import { UsageTable } from "./UsageTable";
import {
  activeWeeklyCycle,
  buildMonthBuckets,
  buildWeekBuckets,
  buildYearBuckets,
  hasQuotaSample,
  findOverspendIndex,
} from "./cycle";
import { getAgentDescriptor } from "../../lib/agentDescriptorCache";
import { scopedUsageArgs, useUsageMachine } from "../../hooks/usageMachine";

interface UsageHistoryModalProps {
  provider: string;
  accountId: string | null;
  onClose: () => void;
}

const RANGE_MS: Record<Range, number> = {
  week: 8 * 24 * 60 * 60 * 1000,
  month: 32 * 24 * 60 * 60 * 1000,
  year: 366 * 24 * 60 * 60 * 1000,
};

const EXHAUSTION_COPY = [
  msg("At this pace the limit may run out on Sunday"),
  msg("At this pace the limit may run out on Monday"),
  msg("At this pace the limit may run out on Tuesday"),
  msg("At this pace the limit may run out on Wednesday"),
  msg("At this pace the limit may run out on Thursday"),
  msg("At this pace the limit may run out on Friday"),
  msg("At this pace the limit may run out on Saturday"),
];

const REFRESH_TIMEOUT_MS = 12_000;

export function UsageHistoryModal({ provider, accountId, onClose }: UsageHistoryModalProps) {
  const active = useChatBlockActivity();
  const peerId = useUsageMachine();
  const [range, setRange] = useState<Range>("week");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [sampleLimit, setSampleLimit] = useState(20);
  const refreshStartRef = useRef<number>(0);
  const since = useMemo(() => Date.now() - RANGE_MS[range], [range]);
  const { rows: history, refetch: readHistory, error: historyError } = useUsageHistory({
    provider, accountId, sinceMs: since, limit: sampleLimit,
  });
  const { rows: chartRows, refetch: readChartHistory } = useUsageHistory({
    provider, accountId, sinceMs: since, limit: range === "month" ? 2000 : 5000, enabled: range !== "week",
  });
  const rows = useMemo(() => history.filter(hasQuotaSample), [history]);
  const { projection, refetch: readProjection, error: projectionError } = useUsageProjection({ provider, accountId });

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, onClose]);

  useEffect(() => {
    if (!refreshing) return;
    const latest = rows[0]?.captured_at ?? 0;
    if (latest > refreshStartRef.current) {
      setRefreshing(false);
      return;
    }
    const t = setTimeout(() => setRefreshing(false), REFRESH_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [rows, refreshing]);

  const handleRefresh = async () => {
    if (refreshing) return;
    refreshStartRef.current = Date.now();
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      if (peerId) await Promise.all([readHistory(), readProjection(), readChartHistory()]);
      else await invoke("usage_refresh", { provider, accountId: accountId ?? undefined, ...scopedUsageArgs(peerId) });
    } catch {
      setRefreshFailed(true);
      setRefreshing(false);
    } finally {
      if (peerId) setRefreshing(false);
    }
  };

  const now = Date.now();
  const weeklyProjection = projection?.weekly;
  const cycle = weeklyProjection
    ? { start: weeklyProjection.cycle_start_ms, end: weeklyProjection.cycle_end_ms }
    : activeWeeklyCycle([], now);
  const currentPct = weeklyProjection?.current_pct ?? null;
  const bucketProj = weeklyProjection
    ? {
        avgWeekdaySpend: weeklyProjection.avg_weekday_spend,
        avgWeekendSpend: weeklyProjection.avg_weekend_spend,
        dowEstimates: weeklyProjection.dow_estimates,
        restOfTodayEst: weeklyProjection.rest_of_today_est,
        dayActuals: weeklyProjection.day_actuals,
      }
    : null;
  const buckets = range === "week"
    ? buildWeekBuckets([], cycle.start, cycle.end, bucketProj, now)
    : range === "month" ? buildMonthBuckets(chartRows, now) : buildYearBuckets(chartRows, now);

  const rangeLabel = useMemo(() => {
    if (range === "week") {
      return `${formatRangeDate(cycle.start)} → ${formatRangeDate(cycle.end)}`;
    }
    if (range === "month") {
      const d = new Date();
      return d.toLocaleDateString(getLocale(), { month: "long", year: "numeric" });
    }
    return `${new Date().getFullYear()}`;
  }, [cycle.start, cycle.end, range]);

  const summary = useMemo(() => computeUsageHistorySummary(rows), [rows]);
  const showProjection = range === "week" && currentPct != null;
  const exhaustion = showProjection ? buckets[findOverspendIndex(buckets, currentPct)] : undefined;
  const reset = weeklyProjection?.cycle_end_ms;

  if (!active) return null;

  const overlay = (
    <div className="ct-usage ct-usage-modal-overlay" onClick={onClose}>
      <div className="ct-usage-modal ct-usage-history" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div><h1>{t("{provider} usage", { provider: getAgentDescriptor(provider)?.display_name ?? provider })}</h1><p>{t("Usage limit history")}</p></div>
          <button type="button" className="close-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <section className="ct-usage-card">
          <div className="card-head">
            <RangeTabs range={range} onChange={(next) => { setRange(next); setSampleLimit(20); }} />
            <div className="head-actions">
              <button
                type="button"
                className="refresh-btn"
                onClick={handleRefresh}
                disabled={refreshing}
                aria-busy={refreshing}
              >
                <BusySpinner icon={RefreshCw} size={12} spinning={refreshing} />
                {refreshing ? t("Refreshing…") : t("Refresh")}
              </button>
            </div>
          </div>

          <div className="ct-history-summary">
            <div><div className="ct-history-current"><strong>{currentPct == null ? "—" : `${Math.round(currentPct)}%`}</strong><span>{currentPct == null ? t("No data") : t("used this cycle")}</span></div>{weeklyProjection && <div className="ct-history-meta">{formatRangeDate(cycle.start)} — {formatRangeDate(cycle.end)}</div>}</div>
            <div className="ct-history-summary-note">{reset && <div>{t("Resets {time}", { time: new Date(reset).toLocaleString(getLocale(), { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" }) })}</div>}<div className="ct-history-meta">{t("Updated {when}", { when: summary.latestAt ? formatRelative(now, summary.latestAt) : "—" })}</div></div>
          </div>

          <UsageChart
            title={range === "week" ? t("Share of weekly limit, % per day") : range === "month" ? t("weekly peak %") : t("monthly peak %")}
            color="var(--u-weekly)"
            buckets={buckets}
            showProjection={showProjection}
            usedPct={range === "week" ? currentPct : null}
            rangeLabel={rangeLabel}
            resetsAt={range === "week" ? reset : null}
            showResetLabel={false}
          />
          {exhaustion && <p className="ct-history-warning"><TriangleAlert size={14} aria-hidden />{t(EXHAUSTION_COPY[new Date(exhaustion.start).getDay()])}</p>}
          {(refreshFailed || historyError || projectionError) && <p role="status" className="ct-history-warning ct-history-error">{t("Could not refresh data. Showing the latest readings.")} <button type="button" onClick={handleRefresh}>{t("Retry")}</button></p>}
        </section>

        <section className="ct-usage-card">
          <div className="card-head">
            <div className="card-title">
              <span>{t("Recent readings")}</span>
            </div>
            <span className="ct-history-meta">
              {tp("{count} sample", "{count} samples", summary.samples)}
            </span>
          </div>
          <UsageTable
            rows={rows}
            onLoadMore={history.length === sampleLimit && sampleLimit < 5000
              ? () => setSampleLimit((limit) => Math.min(limit + 20, 5000))
              : undefined}
            pageSize={sampleLimit}
          />

        </section>
      </div>
    </div>
  );

  return createPortal(overlay, document.body);
}

function formatRangeDate(ms: number): string {
  return new Date(ms).toLocaleDateString(getLocale(), { month: "short", day: "numeric" });
}

const RANGE_LABELS: Record<Range, string> = {
  week: msg("week"),
  month: msg("month"),
  year: msg("year"),
};

function RangeTabs({ range, onChange }: { range: Range; onChange: (r: Range) => void }) {
  return (
    <div className="ct-usage-tabs" role="tablist">
      {(["week", "month", "year"] as Range[]).map((r) => (
        <button
          key={r}
          type="button"
          role="tab"
          aria-selected={range === r}
          className={range === r ? "active" : ""}
          onClick={() => onChange(r)}
        >
          {t(RANGE_LABELS[r])}
        </button>
      ))}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useChatBlockActivity } from "../../../packages/chat-ui/src/blocks/liveBinding";
import { getLocale, msg, t, tp } from "../../i18n";
import { createPortal } from "react-dom";
import { invoke } from "../../lib/bridge";
import { BusySpinner } from "../shared/BusyState";
import { RefreshCw, X, LineChart, Table as TableIcon } from "lucide-react";
import { classify, type UsageSnapshot } from "../../types/usage";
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

const REFRESH_TIMEOUT_MS = 12_000;

export function UsageHistoryModal({ provider, accountId, onClose }: UsageHistoryModalProps) {
  const active = useChatBlockActivity();
  const peerId = useUsageMachine();
  const [range, setRange] = useState<Range>("week");
  const [refreshing, setRefreshing] = useState(false);
  const [sampleLimit, setSampleLimit] = useState(20);
  const refreshStartRef = useRef<number>(0);
  const since = useMemo(() => Date.now() - RANGE_MS[range], [range]);
  const { rows: history, refetch: readHistory } = useUsageHistory({
    provider, accountId, sinceMs: since, limit: sampleLimit,
  });
  const { rows: chartRows, refetch: readChartHistory } = useUsageHistory({
    provider, accountId, sinceMs: since, limit: range === "month" ? 2000 : 5000, enabled: range !== "week",
  });
  const rows = useMemo(() => history.filter(hasQuotaSample), [history]);
  const { projection, refetch: readProjection } = useUsageProjection({ provider, accountId });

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
    try {
      if (peerId) await Promise.all([readHistory(), readProjection(), readChartHistory()]);
      else await invoke("usage_refresh", { provider, accountId: accountId ?? undefined, ...scopedUsageArgs(peerId) });
    } catch (e) {
      console.warn("usage_refresh failed", e);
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

  const summary = useMemo(() => computeSummary(rows), [rows]);
  const showProjection = range === "week" && currentPct != null;

  if (!active) return null;

  const overlay = (
    <div className="ct-usage ct-usage-modal-overlay" onClick={onClose}>
      <div className="ct-usage-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h1>{t("{provider} usage", { provider: getAgentDescriptor(provider)?.display_name ?? provider })}</h1>
          <button type="button" className="close-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <section className="ct-usage-card">
          <div className="card-head">
            <div className="card-title">
              <LineChart />
              <span>Usage over time</span>
            </div>
            <div className="head-actions">
              <RangeTabs range={range} onChange={(next) => { setRange(next); setSampleLimit(20); }} />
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

          <div className="ct-usage-summary">
            {summary.avgSession != null && (
              <Stat label={t("avg session in samples")} value={summary.avgSession} state={classify(summary.avgSession)} />
            )}
            <Stat label={t("avg weekly in samples")} value={summary.avgWeekly} state={classify(summary.avgWeekly)} />
            <Stat label={t("weekly cycle high-water mark")} value={currentPct} state={classify(currentPct)} />
          </div>

          <UsageChart
            title={range === "week" ? t("% per day") : range === "month" ? t("weekly peak %") : t("monthly peak %")}
            color="var(--u-weekly)"
            buckets={buckets}
            showProjection={showProjection}
            usedPct={range === "week" ? currentPct : null}
            rangeLabel={rangeLabel}
            resetsAt={range === "week" ? weeklyProjection?.cycle_end_ms ?? null : null}
          />
        </section>

        <section className="ct-usage-card">
          <div className="card-head">
            <div className="card-title">
              <TableIcon />
              <span>Recent samples</span>
            </div>
            <span style={{ fontFamily: "var(--u-font-mono)", fontSize: 10, color: "var(--ct-muted-fg)", letterSpacing: "0.06em" }}>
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
          <div className="ct-usage-foot-note">
            {t("last refresh {when}", { when: summary.latestAt ? formatRelative(Date.now(), summary.latestAt) : "—" })}
          </div>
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

interface StatProps {
  label: string;
  value: number | null;
  state: "neutral" | "warn" | "danger";
  sub?: string;
}
function Stat({ label, value, state, sub }: StatProps) {
  return (
    <div className={`ct-usage-stat ${state}`}>
      <div className="k">{label}</div>
      <div className="v">
        {value == null ? "—" : Math.round(value)}
        <span className="unit">%</span>
      </div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );
}

function computeSummary(rows: UsageSnapshot[]) {
  let sessionSum = 0;
  let sessionCount = 0;
  let weeklySum = 0;
  let weeklyCount = 0;
  let latestAt: number | null = null;
  for (const row of rows) {
    if (row.session_pct != null) {
      sessionSum += row.session_pct;
      sessionCount++;
    }
    if (row.weekly_pct != null) {
      weeklySum += row.weekly_pct;
      weeklyCount++;
    }
    latestAt = Math.max(latestAt ?? row.captured_at, row.captured_at);
  }
  return {
    avgSession: sessionCount > 0 ? sessionSum / sessionCount : null,
    avgWeekly: weeklyCount > 0 ? weeklySum / weeklyCount : null,
    latestAt,
    samples: rows.length,
  };
}

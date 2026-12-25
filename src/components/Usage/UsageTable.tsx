import { useMemo, useState } from "react";
import { t, msg } from "../../i18n";
import { hasQuotaSample } from "./cycle";
import { classify, type UsageSnapshot } from "../../types/usage";
import { formatRelative } from "./format";

interface UsageTableProps {
  rows: UsageSnapshot[];
  pageSize?: number;
  onLoadMore?: () => void;
}

export function UsageTable({ rows, pageSize = 5, onLoadMore }: UsageTableProps) {
  const sorted = useMemo(
    () => rows.filter(hasQuotaSample).sort((a, b) => b.captured_at - a.captured_at),
    [rows],
  );
  const [visible, setVisible] = useState(pageSize);
  const recent = sorted.slice(0, Math.max(pageSize, visible));
  const showSession = sorted.some((row) => row.session_pct != null);
  const hasMore = recent.length < sorted.length;
  const now = Date.now();
  return (
    <div className="ct-usage-table-wrap">
      <table>
        <thead>
          <tr>
            <th style={{ width: "20%" }}>When</th>
            {showSession && <th style={{ width: "28%" }}>Session</th>}
            <th style={{ width: "22%" }}>Weekly reading</th>
            <th style={{ width: "16%", textAlign: "right" }}>Status</th>
          </tr>
        </thead>
        <tbody>
          {recent.length === 0 && (
            <tr>
              <td colSpan={showSession ? 4 : 3} style={{ textAlign: "center", color: "var(--ct-muted)" }}>no samples</td>
            </tr>
          )}
          {recent.map((r) => (
            <TableRow key={r.id} row={r} now={now} showSession={showSession} />
          ))}
        </tbody>
      </table>
      {(hasMore || onLoadMore) && (
        <div className="ct-usage-loadmore">
          <button
            type="button"
            onClick={onLoadMore ?? (() => setVisible((v) => v + pageSize))}
          >
            {hasMore ? t("Load more ({count} remaining)", { count: sorted.length - recent.length }) : t("Load more")}
          </button>
        </div>
      )}
    </div>
  );
}

function TableRow({ row, now, showSession }: { row: UsageSnapshot; now: number; showSession: boolean }) {
  return (
    <tr>
      <td className="ts">{formatRelative(now, row.captured_at)}</td>
      {showSession && <NumCell pct={row.session_pct} state={classify(row.session_pct)} />}
      <NumCell pct={row.weekly_pct} state={classify(row.weekly_pct)} />
      <td style={{ textAlign: "right" }}>
        <span className="ct-usage-pill ok"><span className="d" /><span>ok</span></span>
      </td>
    </tr>
  );
}

/// `failure_reason` is always written as `KIND: detail` (usage/store.rs), so the
/// real kind is already on the row. The pill used to render "timeout" for every
/// failure, which reported a parse or fetch error as a probe that never answered.
const FAILURE_LABELS: Record<string, string> = {
  TIMEOUT: msg("timeout"),
  FETCH_ERROR: msg("fetch failed"),
  CAPABILITY_DENIED: msg("plugin confined"),
  PLUGIN_UNAVAILABLE: msg("plugin not loaded"),
  SOURCE_UNAVAILABLE: msg("no source"),
  INTERNAL: msg("internal"),
  PARSE_ERROR: msg("unreadable"),
  SKIP: msg("skipped"),
  NO_PARSER: msg("no parser"),
  DB_INSERT: msg("store failed"),
};

export const CAPABILITY_DENIED_KIND = "CAPABILITY_DENIED";
export const PLUGIN_UNAVAILABLE_KIND = "PLUGIN_UNAVAILABLE";
export const SOURCE_UNAVAILABLE_KIND = "SOURCE_UNAVAILABLE";

export function usageFailureKind(row: UsageSnapshot): string {
  return (row.failure_reason || "").split(":", 1)[0].trim();
}

export function usageFailureDetail(row: UsageSnapshot): string {
  const reason = row.failure_reason || "";
  const separator = reason.indexOf(":");
  return separator < 0 ? "" : reason.slice(separator + 1).trim();
}

export function usageFailureLabel(row: UsageSnapshot): string {
  return t(FAILURE_LABELS[usageFailureKind(row)] ?? "failed");
}

function NumCell({ pct, state }: { pct: number | null; state: "neutral" | "warn" | "danger" }) {
  if (!Number.isFinite(pct) || pct == null) {
    return <td className="num" style={{ color: "var(--ct-muted)" }}>—</td>;
  }
  const color = state === "warn" ? "var(--u-warn)" : state === "danger" ? "var(--u-danger)" : undefined;
  return (
    <td className="num">
      <span className="mini">
        <i className={state === "neutral" ? "" : state} style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      </span>
      <span style={color ? { color } : undefined}>{Math.round(pct)}%</span>
    </td>
  );
}

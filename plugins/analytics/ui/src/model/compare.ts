import type { CompareOutcome, CompareSnapshot as PluginCompareSnapshot } from "../../../src/plugin";
import { msg, t } from "@codeterm/chat-core";
import type { LocalRange } from "./range";

export type FairnessMode = "same_task_id" | "same_task_class";

export type DashboardMode = "overview" | "compare";

export const DASHBOARD_MODE_OPTIONS: Array<{ value: DashboardMode; label: string }> = [
  { value: "overview", label: msg("Overview") },
  { value: "compare", label: msg("Compare") },
];

export const FAIRNESS_OPTIONS: Array<{ value: FairnessMode; label: string }> = [
  { value: "same_task_id", label: msg("Same task id") },
  { value: "same_task_class", label: msg("Same task class") },
];

/** Host compare defaults: every role, no provider filter, fairness=same_task_id. */
export interface CompareFilterState {
  providers: string[];
  roles: Array<string | null>;
  fairness: FairnessMode;
  taskClassTag: string;
  taskClassSection: string;
}

export const COMPARE_DEFAULT_FILTERS: CompareFilterState = {
  providers: [],
  roles: [],
  fairness: "same_task_id",
  taskClassTag: "",
  taskClassSection: "",
};

export type MoneyEmptyReason = "subscription_billing" | "unknown_billing" | "rate_path_missing";

export type MoneyMetric = { state: "empty"; reason: MoneyEmptyReason };

export type QuotaShareMetric =
  | { state: "value"; pct: number }
  | { state: "empty"; reason: "weekly_pct_missing" | "window_tokens_zero" };

export interface CompareCellKey {
  provider: string;
  model: string | null;
  effort: string | null;
  effort_reason?: string;
}

export interface MetricStats {
  median: number;
  p75: number;
  n: number;
}

export interface TaskCellMetrics {
  rounds: number;
  tokens_in: number;
  tokens_out: number;
  minutes: number;
  quota_share: QuotaShareMetric;
  money: MoneyMetric;
}

export interface TaskCellRow {
  cell: CompareCellKey;
  metrics: TaskCellMetrics;
}

export interface TaskCard {
  task_id: string;
  rows: TaskCellRow[];
}

export interface CellSummary {
  cell: CompareCellKey;
  n: number;
  ranked: boolean;
  rank?: number;
  rounds: MetricStats;
  tokens_in: MetricStats;
  tokens_out: MetricStats;
  minutes: MetricStats;
  quota_share: MetricStats | null;
  money: MoneyMetric;
}

export interface CompareSnapshot {
  fairness: FairnessMode;
  task_class?: { tag: string } | { section: string };
  task_cards: TaskCard[];
  cell_summaries: CellSummary[];
}

export type CompareView =
  | { kind: "loading" }
  | { kind: "host_unavailable" }
  | { kind: "refused"; message: string }
  | { kind: "empty"; snapshot: CompareSnapshot }
  | { kind: "data"; snapshot: CompareSnapshot };

export interface CompareQuery {
  range: { from: string; to: string; tz: string };
  fairness: FairnessMode;
  task_class?: { tag: string } | { section: string };
  filters: {
    providers: string[];
    roles: Array<string | null>;
  };
  scope: { kind: "machine"; includes_mesh_peers: false };
}

export function buildCompareQuery(range: LocalRange, tz: string, filters: CompareFilterState): CompareQuery {
  const query: CompareQuery = {
    range: { from: range.from, to: range.to, tz },
    fairness: filters.fairness,
    filters: {
      providers: [...filters.providers],
      roles: [...filters.roles],
    },
    scope: { kind: "machine", includes_mesh_peers: false },
  };
  if (filters.fairness === "same_task_class") {
    const tag = filters.taskClassTag.trim();
    const section = filters.taskClassSection.trim();
    if (tag) query.task_class = { tag };
    else if (section) query.task_class = { section };
  }
  return query;
}

export function compareNeedsClass(filters: CompareFilterState): boolean {
  if (filters.fairness !== "same_task_class") return false;
  return filters.taskClassTag.trim() === "" && filters.taskClassSection.trim() === "";
}

/** Presentation only: empty subscription/unknown money stays blank; never invent $0. */
export function formatCompareMoney(money: MoneyMetric | null | undefined): string {
  if (!money || money.state === "empty") return "—";
  return "—";
}

export function formatQuotaShare(metric: QuotaShareMetric | null | undefined): string {
  if (!metric || metric.state !== "value" || !Number.isFinite(metric.pct)) return "—";
  return `${metric.pct.toFixed(1)}%`;
}

export function formatMinutes(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toFixed(1);
}

export function formatStat(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatCellLabel(cell: CompareCellKey): string {
  const model = cell.model ?? "—";
  const effort = cell.effort ?? "—";
  return `${cell.provider}/${model}/${effort}`;
}

/** Host ranked flag only; never invent a rank for n<3. */
export function formatRankLabel(summary: Pick<CellSummary, "ranked" | "rank" | "n">): string {
  if (!summary.ranked || summary.n < 3) return t("Unranked");
  if (typeof summary.rank === "number") return `#${summary.rank}`;
  return t("Ranked");
}

export function isCompareSnapshot(value: PluginCompareSnapshot | CompareSnapshot): value is CompareSnapshot {
  return Array.isArray(value.task_cards) && Array.isArray(value.cell_summaries);
}

export function asCompareSnapshot(snapshot: PluginCompareSnapshot): CompareSnapshot {
  return snapshot as unknown as CompareSnapshot;
}

export function compareView(outcome: CompareOutcome | null): CompareView {
  if (!outcome) return { kind: "loading" };
  if (outcome.kind === "unavailable") return { kind: "host_unavailable" };
  if (outcome.kind === "refused") return { kind: "refused", message: outcome.message };
  const snapshot = asCompareSnapshot(outcome.snapshot);
  if (snapshot.cell_summaries.length === 0) return { kind: "empty", snapshot };
  return { kind: "data", snapshot };
}

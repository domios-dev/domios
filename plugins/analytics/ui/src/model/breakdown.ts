import type { AnalyticsGroup, AnalyticsSnapshot, AnalyticsTotals } from "@codeterm/plugin-sdk";
import { getLocale, msg, t, tp } from "@codeterm/chat-core";
import type { SpendChartTone } from "../../../../../src/components/Canvas/missionControl/spendChart";
import { formatCount } from "./format";
import { keyId, keyLabel, toneFor } from "./keys";
import { isUnknownEffort, type CohortLabel, type VerdictExplanation } from "../../../src/cohort/cohort";
import { cohortLabelText, labelValueRows, valueLabelRank } from "./value";

/** Host Overview per-task fold; absent when the ledger has no task-grain rows. */
export interface TaskMetrics {
  tasks: number;
  ranked: boolean;
  rounds_total: number;
  median_rounds_per_task: number;
  median_tokens_in_per_task: number;
  median_tokens_out_per_task: number;
  quota_total: number | null;
  median_quota_per_task: number | null;
  /** Stamped turns / turns. 0 means quota is unknown; below 1 is a partial stamp. */
  quota_coverage: number;
  minutes_total: number;
  mean_minutes_per_task: number;
  mean_turns_per_task: number | null;
  /** Units with no review bounce and no self-minus; Accuracy is derived from this and `tasks`. */
  first_pass_ok: number;
}

/** First-pass accuracy percent; 100% when there are no tasks, never a dash. */
export function accuracyPct(metrics: Pick<TaskMetrics, "tasks" | "first_pass_ok">): number {
  return metrics.tasks > 0 ? (Math.min(metrics.tasks, Math.max(0, metrics.first_pass_ok)) / metrics.tasks) * 100 : 100;
}

export interface BreakdownRow {
  id: string;
  /** Group dimension of this row (provider, model, workspace, ...). */
  dimension: string;
  label: string;
  unnamed: boolean;
  /** Effort leaf the host could not name; excluded from value comparison. */
  effortUnknown: boolean;
  tone: SpendChartTone | null;
  totals: AnalyticsTotals;
  sharePct: number;
  taskMetrics: TaskMetrics | null;
  /** Value label: a leaf's own, or a parent's pooled one; null for rows without task metrics. */
  valueLabel: CohortLabel | null;
  valueReason: string | null;
  valueExplanation: VerdictExplanation | null;
  children: BreakdownRow[];
}

export type BreakdownParent = BreakdownRow;

export type BreakdownTableMode = "totals" | "normalized";

export interface Breakdown {
  rows: BreakdownParent[];
  totalTurns: number;
  /** Turns whose key names nothing: no model reported, no workspace recorded, no plan or team. */
  unnamedTurns: number;
}

/** Top-level rows the table shows before its Show all control. */
export const BREAKDOWN_PREVIEW = 8;

export const TABLE_MODE_OPTIONS: Array<{ value: BreakdownTableMode; label: string }> = [
  { value: "totals", label: msg("Totals") },
  { value: "normalized", label: msg("Per task") },
];

/** Time column heading (was avg time / avg). Same label in both modes. */
export function timeHeading(_mode: BreakdownTableMode): string {
  return t("Time");
}

function share(value: number, total: number): number {
  return total > 0 ? (value / total) * 100 : 0;
}

function asTaskMetrics(group: AnalyticsGroup): TaskMetrics | null {
  const raw = (group as AnalyticsGroup & { task_metrics?: TaskMetrics | null }).task_metrics;
  if (!raw || typeof raw.tasks !== "number") return null;
  return {
    tasks: raw.tasks,
    ranked: Boolean(raw.ranked) && raw.tasks >= 3,
    rounds_total: raw.rounds_total,
    median_rounds_per_task: raw.median_rounds_per_task,
    median_tokens_in_per_task: raw.median_tokens_in_per_task,
    median_tokens_out_per_task: raw.median_tokens_out_per_task,
    quota_total: raw.quota_total ?? null,
    median_quota_per_task: raw.median_quota_per_task ?? null,
    quota_coverage: Number.isFinite(raw.quota_coverage) ? raw.quota_coverage : raw.median_quota_per_task == null ? 0 : 1,
    minutes_total: raw.minutes_total,
    mean_minutes_per_task: raw.mean_minutes_per_task,
    mean_turns_per_task: raw.mean_turns_per_task ?? null,
    first_pass_ok: Number.isFinite(raw.first_pass_ok) ? raw.first_pass_ok : raw.tasks,
  };
}

function leavesOf(group: AnalyticsGroup): AnalyticsGroup[] {
  if (!group.children?.length) return [group];
  return group.children.flatMap(leavesOf);
}

function row(group: AnalyticsGroup, total: number, tone: SpendChartTone | null): BreakdownRow {
  return {
    id: keyId(group.key),
    dimension: group.key.dimension,
    label: keyLabel(group.key, group.label),
    unnamed: group.key.id === null,
    effortUnknown: isUnknownEffort(group.key),
    tone,
    totals: group.totals,
    sharePct: share(group.totals.new_input, total),
    taskMetrics: asTaskMetrics(group),
    valueLabel: null,
    valueReason: null,
    valueExplanation: null,
    children: (group.children ?? []).map((child) => row(child, total, null)),
  };
}

function groupsForMode(snapshot: AnalyticsSnapshot, mode: BreakdownTableMode): AnalyticsGroup[] {
  if (mode === "normalized" && (snapshot.tokens.normalized_groups?.length ?? 0) > 0) {
    return snapshot.tokens.normalized_groups as unknown as AnalyticsGroup[];
  }
  return snapshot.tokens.groups;
}

export type BreakdownColumnKey =
  | "n"
  | "rounds"
  | "tokensIn"
  | "tokensOut"
  | "quota"
  | "time"
  | "accuracy"
  | "value";

export type BreakdownSortKey = "name" | BreakdownColumnKey;
export type BreakdownSortDir = "asc" | "desc";

export interface BreakdownSort {
  key: BreakdownSortKey;
  dir: BreakdownSortDir;
}

/** Default: siblings by name ascending; header clicks toggle from here. */
export const DEFAULT_BREAKDOWN_SORT: BreakdownSort = { key: "name", dir: "asc" };

function compareSortable(a: string | number, b: string | number): number {
  if (typeof a === "string" && typeof b === "string") {
    return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  }
  const an = typeof a === "number" && Number.isFinite(a) ? a : Number.NEGATIVE_INFINITY;
  const bn = typeof b === "number" && Number.isFinite(b) ? b : Number.NEGATIVE_INFINITY;
  return an === bn ? 0 : an < bn ? -1 : 1;
}

/** Rounds, quota and time for one row: host sums in Totals, per-task figures otherwise. */
export function modeMetricValues(
  metrics: TaskMetrics,
  mode: BreakdownTableMode,
): { rounds: number; quota: number | null; minutes: number } {
  return mode === "totals"
    ? { rounds: metrics.rounds_total, quota: metrics.quota_total, minutes: metrics.minutes_total }
    : { rounds: metrics.median_rounds_per_task, quota: metrics.median_quota_per_task, minutes: metrics.mean_minutes_per_task };
}

/** Numeric/string key used when sorting one column among siblings. */
export function breakdownSortValue(
  row: BreakdownRow,
  key: BreakdownSortKey,
  mode: BreakdownTableMode,
): string | number {
  const metrics = row.taskMetrics;
  switch (key) {
    case "name":
      return row.label;
    case "n":
      return metrics ? metrics.tasks : row.totals.turns;
    case "rounds":
      if (!metrics) return Number.NEGATIVE_INFINITY;
      return modeMetricValues(metrics, mode).rounds;
    case "tokensIn":
      return row.totals.new_input + row.totals.read_from_cache;
    case "tokensOut":
      return row.totals.generated;
    case "quota": {
      const quota = metrics ? modeMetricValues(metrics, mode).quota : null;
      return quota == null || !Number.isFinite(quota) ? Number.NEGATIVE_INFINITY : quota;
    }
    case "time": {
      const minutes = metrics ? modeMetricValues(metrics, mode).minutes : Number.NaN;
      return Number.isFinite(minutes) ? minutes : Number.NEGATIVE_INFINITY;
    }
    case "accuracy":
      return metrics ? accuracyPct(metrics) : Number.NEGATIVE_INFINITY;
    case "value":
      return valueLabelRank(row.valueLabel);
  }
}

/** Sort each sibling list recursively; keeps parent/child tree structure. */
export function sortBreakdownTree(
  rows: BreakdownRow[],
  sort: BreakdownSort,
  mode: BreakdownTableMode,
): BreakdownRow[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  const ordered = rows
    .map((entry) => ({
      ...entry,
      children: sortBreakdownTree(entry.children, sort, mode),
    }))
    .sort((left, right) => {
      const primary =
        sign *
        compareSortable(
          breakdownSortValue(left, sort.key, mode),
          breakdownSortValue(right, sort.key, mode),
        );
      if (primary !== 0) return primary;
      return left.label.localeCompare(right.label, undefined, { sensitivity: "base", numeric: true });
    });
  return ordered;
}

/** First click on a column chooses asc for name and desc for metrics; same column toggles. */
export function toggleBreakdownSort(current: BreakdownSort, key: BreakdownSortKey): BreakdownSort {
  if (current.key === key) {
    return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  return { key, dir: key === "name" ? "asc" : "desc" };
}

export function breakdown(
  snapshot: AnalyticsSnapshot,
  tones: ReadonlyMap<string, SpendChartTone>,
  mode: BreakdownTableMode = "totals",
  sort: BreakdownSort = DEFAULT_BREAKDOWN_SORT,
  roles: readonly (string | null)[] = [],
): Breakdown {
  const groups = groupsForMode(snapshot, mode);
  const total = snapshot.tokens.totals?.new_input ?? 0;
  let unnamedTurns = 0;
  const rows = groups.map<BreakdownParent>((group) => {
    unnamedTurns += leavesOf(group)
      .filter((leaf) => leaf.key.id === null)
      .reduce((sum, leaf) => sum + leaf.totals.turns, 0);
    return row(group, total, toneFor(tones, group.key));
  });
  labelValueRows(rows, roles);
  return {
    rows: sortBreakdownTree(rows, sort, mode),
    totalTurns: snapshot.tokens.totals?.turns ?? 0,
    unnamedTurns,
  };
}

/** Accuracy is always a percent when metrics exist; missing → 100%, never a dash. */
export function formatAccuracy(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "100%";
  return `${value.toFixed(0)}%`;
}

export function formatPerTask(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const fractionDigits = Number.isInteger(value) ? 0 : digits;
  const locale = getLocale() === "en" ? "en-US" : getLocale();
  return value.toLocaleString(locale, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
}

/** Per-task active time from minutes in human units: 3s, 4.5m, 1.2h; never a bare 0. */
export function formatTaskTime(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes)) return "—";
  const seconds = Math.round(Math.max(0, minutes) * 60);
  if (seconds < 60) return t("{value}s", { value: seconds });
  const mins = seconds / 60;
  if (mins < 59.95) return t("{value}m", { value: formatPerTask(Math.round(mins * 10) / 10) });
  return t("{value}h", { value: formatPerTask(Math.round((mins / 60) * 10) / 10) });
}

export function formatQuotaPerTask(value: number | null | undefined, coverage?: number | null): string {
  if (coverage === 0 || value == null || !Number.isFinite(value)) return "—";
  const locale = getLocale() === "en" ? "en-US" : getLocale();
  const text = `${value.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  return coverage != null && coverage < 1 ? `≈${text}` : text;
}

/** Hover text for a quota cell: the share, and how much of the row was stamped. */
export function quotaCellTitle(display: string, coverage: number | null | undefined, mode: BreakdownTableMode): string {
  const basis = mode === "totals" ? t("sum") : t("median per task");
  if (coverage == null || coverage <= 0 || display === "—") return t("No stamped quota in this row.");
  if (coverage < 1) {
    const pct = Math.round(coverage * 1000) / 10;
    return t("{display} ({basis}) from stamped turns only; {pct}% of turns have a stamp.", { display, basis, pct });
  }
  return t("{display} ({basis}).", { display, basis });
}

/** Column meaning (English). Header `title` only — row cells use row-specific copy. */
export const BREAKDOWN_COLUMN_HELP: Record<BreakdownColumnKey, string> = {
  n: msg("Work units in this row: tasks when task-linked, otherwise turns."),
  rounds: msg("Agent rounds for this row. Totals = sum over its tasks; Per task = median per task."),
  tokensIn: msg("Input tokens (new + cache read). Totals = sum; Per task = median per task."),
  tokensOut: msg("Generated output tokens. Totals = sum; Per task = median per task."),
  quota: msg("Share of the provider weekly quota (percent). Totals = sum over its tasks; Per task = median per task."),
  time: msg("Active time (seconds, minutes or hours). Totals = sum over its tasks; Per task = mean per task."),
  accuracy: msg(
    "Accuracy = first-pass rate: tasks with no review bounce and no executor self-minus, over all tasks.",
  ),
  value: msg(
    "Label from first-pass reliability first (Wilson interval), then cost and time, compared only inside one slice. Cells with too few tasks are not ranked.",
  ),
};

/** Row hover for Value: the rule that produced the label. */
export function valueCellTitle(row: BreakdownRow): string {
  if (!row.taskMetrics) return t("No task metrics, so there is no label.");
  return row.valueReason ?? t("No label: parent rows are not labelled; open a model/effort row.");
}

/** Accessible name for the Value chip. */
export function valueLabelAriaLabel(label: CohortLabel | null): string {
  return label ? t("Value {label}", { label: cohortLabelText(label) }) : t("Value not labelled");
}

/** Row hover for one figure: why this cell is down — never the header generic help. */
export function breakdownCellTitle(
  key: BreakdownColumnKey,
  row: BreakdownRow,
  mode: BreakdownTableMode,
  display: string,
): string {
  if (key === "value") return valueCellTitle(row);
  const metrics = row.taskMetrics;
  switch (key) {
    case "n":
      if (!metrics) return t("{display} turn(s) (no task fold).", { display });
      return metrics.tasks < 3
        ? tp("{display} task (unranked, n<3).", "{display} tasks (unranked, n<3).", metrics.tasks, { display })
        : tp("{display} task.", "{display} tasks.", metrics.tasks, { display });
    case "rounds":
      if (!metrics) return t("No task metrics.");
      return mode === "totals"
        ? t("{display} total rounds.", { display })
        : t("{display} rounds/task.", { display });
    case "tokensIn":
      return mode === "totals" ? t("{display} (sum).", { display }) : t("{display} (per task).", { display });
    case "tokensOut":
      return mode === "totals" ? t("{display} (sum).", { display }) : t("{display} (per task).", { display });
    case "quota":
      return metrics ? quotaCellTitle(display, metrics.quota_coverage, mode) : t("No task metrics.");
    case "time":
      if (!metrics) return t("No task metrics.");
      return mode === "totals"
        ? t("{display} active time total.", { display })
        : t("{display} active time per task.", { display });
    case "accuracy": {
      if (!metrics) return t("No task metrics.");
      const miss = Math.max(0, 100 - accuracyPct(metrics));
      return t("{display}; miss count rate {miss}%.", { display, miss: miss.toFixed(0) });
    }
    default:
      return display;
  }
}

/** Volume columns: totals mode prints integer sums; Per task prints fractional means from the divided tree. */
export function formatVolume(value: number, mode: BreakdownTableMode): string {
  if (!Number.isFinite(value) || value === 0) return "—";
  if (mode === "normalized") return formatPerTask(value, 1);
  return formatCount(Math.round(value));
}

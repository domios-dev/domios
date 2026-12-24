import type { AnalyticsGroup, AnalyticsGroupBy, AnalyticsGroupKey } from "@codeterm/plugin-sdk";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowanceAccounts, filtersBeyondProvider, silentProviders } from "./allowance";
import {
  BREAKDOWN_COLUMN_HELP,
  breakdown,
  breakdownCellTitle,
  breakdownSortValue,
  type BreakdownRow,
  DEFAULT_BREAKDOWN_SORT,
  formatAccuracy,
  formatQuotaPerTask,
  quotaCellTitle,
  formatTaskTime,
  formatVolume,
  modeMetricValues,
  timeHeading,
  toggleBreakdownSort,
  valueCellTitle,
} from "./breakdown";
import { bucketReading, chartData } from "./chart";
import { DAY, RECORDING_BEGAN, snapshotFor, START, totals } from "./fixtures.testdata";
import { formatClock } from "./format";
import { groupLabels, keyId, keyLabel, toneMap } from "./keys";
import { modelOptions, onlyUnrecorded, providerOptions, recordOptions } from "./options";
import {
  activeFilterCount,
  buildQuery,
  DEFAULT_GROUP_BY,
  GROUP_BY_OPTIONS,
  NO_FILTERS,
  sameModel,
  toggled,
} from "./query";
import { rangeFor } from "./range";
import { valueSliceNote } from "./value";
import { dashboardView } from "./view";

const GROUP_BY_DIMENSION: Record<AnalyticsGroupBy, AnalyticsGroupKey["dimension"]> = {
  provider_model: "provider",
  role: "role",
  workspace: "workspace",
  team: "team",
  plan: "plan",
  task_kind: "task_kind",
};

const metricsFor = (tasks: number, ok: number) => ({
  tasks,
  ranked: true,
  rounds_total: tasks,
  median_rounds_per_task: 1,
  median_tokens_in_per_task: 1000,
  median_tokens_out_per_task: 100,
  quota_total: tasks,
  median_quota_per_task: 1,
  quota_coverage: 1,
  first_pass_ok: ok,
  minutes_total: tasks * 4,
  mean_minutes_per_task: 4,
  mean_turns_per_task: 1,
});

/** Two top rows, each with two models of two efforts; parents carry the summed metrics the host sends. */
function sameTree(dimension: AnalyticsGroupKey["dimension"]): AnalyticsGroup[] {
  const effort = (id: string, tasks: number, ok: number): AnalyticsGroup => ({ key: { dimension: "effort", id }, label: id, totals: totals(10), task_metrics: metricsFor(tasks, ok) });
  const model = (id: string, efforts: AnalyticsGroup[]): AnalyticsGroup => {
    const tasks = efforts.reduce((sum, e) => sum + (e as unknown as { task_metrics: { tasks: number } }).task_metrics.tasks, 0);
    return { key: { dimension: "model", id }, label: id, totals: totals(20), task_metrics: metricsFor(tasks, tasks), children: efforts };
  };
  const top = (id: string, models: AnalyticsGroup[]): AnalyticsGroup => {
    const tasks = models.reduce((sum, m) => sum + (m as unknown as { task_metrics: { tasks: number } }).task_metrics.tasks, 0);
    return { key: { dimension, id }, label: id, totals: totals(40), task_metrics: metricsFor(tasks, tasks), children: models };
  };
  return [
    top("one", [model("big", [effort("low", 40, 34), effort("high", 12, 12)]), model("small", [effort("low", 9, 4), effort("high", 3, 3)])]),
    top("two", [model("big", [effort("low", 25, 24), effort("high", 6, 6)]), model("small", [effort("low", 15, 9), effort("high", 8, 7)])]),
  ];
}

const NOW_MS = (START + 2 * DAY + 3_600) * 1000;

describe("range and query", () => {
  it("uses day buckets up to 31 days and weeks beyond", () => {
    const now = new Date(2026, 8, 15, 11, 24);
    expect(rangeFor("today", now)).toEqual({ from: "2026-09-15", to: "2026-09-15", bucket: "day" });
    expect(rangeFor("7d", now)).toEqual({ from: "2026-09-09", to: "2026-09-15", bucket: "day" });
    expect(rangeFor("30d", now).bucket).toBe("day");
    expect(rangeFor("90d", now)).toEqual({ from: "2026-06-18", to: "2026-09-15", bucket: "week" });
  });

  it("sends only chosen filters, keeps a null key selectable and pins machine scope", () => {
    const filters = {
      ...NO_FILTERS,
      plans: [null, "pl_a"],
      models: [{ provider: "beta", model: null }],
      roles: ["worker"],
    };
    const query = buildQuery({ from: "2026-09-09", to: "2026-09-15", bucket: "day" }, "Europe/Riga", "plan", filters);
    expect(query).toEqual({
      range: { from: "2026-09-09", to: "2026-09-15", tz: "Europe/Riga" },
      bucket: "day",
      filters: { plans: [null, "pl_a"], models: [{ provider: "beta", model: null }], roles: ["worker"] },
      group_by: "plan",
      scope: { kind: "machine" },
    });
    expect(activeFilterCount(filters)).toBe(4);
    expect(toggled(filters.models, { provider: "beta", model: null }, sameModel)).toEqual([]);
  });
});

describe("keys and tones", () => {
  it("names null and deleted keys by their reason and never invents a name", () => {
    expect(keyLabel({ dimension: "model", id: null, provider: "beta", reason: "model_not_reported" }, null)).toBe("Model not reported");
    expect(keyLabel({ dimension: "plan", id: "pl_gone", reason: "plan_deleted" }, null)).toBe("Deleted plan · pl_gone");
    expect(keyLabel({ dimension: "team", id: "team-1" }, null)).toBe("team-1");
    expect(keyLabel({ dimension: "workspace", id: "ws-a" }, "Workspace A")).toBe("Workspace A");
  });

});

describe("chart", () => {
  const snapshot = snapshotFor("provider_model");
  const catalog = snapshot.tokens.groups;

  it("draws unrecorded buckets without a figure and stacks provider roots", () => {
    const data = chartData(snapshot, "new_input", toneMap(catalog), groupLabels(catalog), NOW_MS, false);
    expect(data.days.map((day) => day.coverage)).toEqual(["not_recorded", "partial", "recorded"]);
    expect(data.days[0]).toMatchObject({ total: 0, segments: [], note: "not recorded" });
    expect(data.days[1]!.note).toBe(`from ${formatClock(RECORDING_BEGAN * 1000)}`);
    expect(data.days[1]!.segments.map((segment) => [segment.label, segment.value])).toEqual([
      ["Alpha", 200],
      ["Beta", 100],
    ]);
    expect(data.days[2]).toMatchObject({ total: 0, today: true });
    expect(data.days[2].note).toBeUndefined();
  });

  it("keeps a key's tone when a filter removes the heavier key", () => {
    const filtered = snapshotFor("provider_model");
    filtered.tokens.series[1]!.groups = filtered.tokens.series[1]!.groups.filter((group) => group.key.id === "beta");
    const data = chartData(filtered, "turns", toneMap(catalog), groupLabels(catalog), NOW_MS, true);
    expect(data.days[1]!.segments).toEqual([{ key: keyId({ dimension: "provider", id: "beta" }), label: "Beta", tone: 1, value: 1 }]);
  });

  it("reads a selected unrecorded bucket as having no figure", () => {
    const data = chartData(snapshot, "new_input", toneMap(catalog), groupLabels(catalog), NOW_MS, false);
    expect(bucketReading(data, snapshot, START * 1000, "new_input")).toMatchObject({ coverage: "not_recorded", value: null, turns: null });
    expect(bucketReading(data, snapshot, (START + DAY) * 1000, "new_input")).toMatchObject({ value: 300, turns: 3 });
  });

  it("stacks a role-grouped series by root keys into several tones", () => {
    const roleSnap = snapshotFor("role");
    expect(roleSnap.tokens.series[1]!.groups.map((group) => group.key.id)).toEqual(
      roleSnap.tokens.groups.map((group) => group.key.id),
    );
    const data = chartData(roleSnap, "new_input", toneMap(roleSnap.tokens.groups), groupLabels(roleSnap.tokens.groups), NOW_MS, false);
    expect(data.days[1]!.segments.map((segment) => [segment.label, segment.tone, segment.value])).toEqual([
      ["Orchestrator", 0, 180],
      ["Main", 1, 80],
      ["Worker", 2, 30],
      ["Planner", 3, 10],
    ]);
    expect(data.legend.map((entry) => entry.label)).toEqual([
      "Orchestrator",
      "Main",
      "Worker",
      "Planner",
      "not recorded, no figure exists",
    ]);
    const segSum = data.days[1]!.segments.reduce((sum, segment) => sum + segment.value, 0);
    expect(segSum).toBe(data.days[1]!.total);
  });
});

describe("breakdown", () => {
  it("shares new input across rows and counts turns whose model was not reported", () => {
    const snapshot = snapshotFor("provider_model");
    const result = breakdown(snapshot, toneMap(snapshot.tokens.groups));
    expect(result.rows.map((row) => [row.label, Math.round(row.sharePct)])).toEqual([
      ["Alpha", 67],
      ["Beta", 33],
    ]);
    expect(result.rows[1]!.children.map((child) => [child.label, child.unnamed])).toEqual([["Model not reported", true]]);
    // Effort-not-reported leaf (1) + model-not-reported leaf (1).
    expect(result).toMatchObject({ totalTurns: 3, unnamedTurns: 2 });
  });

  it("Totals shows host sums and Per task shows per-task figures for rounds, quota and time", () => {
    const snapshot = snapshotFor("provider_model");
    const metrics = breakdown(snapshot, toneMap(snapshot.tokens.groups)).rows[0]!.taskMetrics!;
    expect(modeMetricValues(metrics, "totals")).toEqual({ rounds: 8, quota: 6, minutes: 18 });
    expect(modeMetricValues(metrics, "normalized")).toEqual({ rounds: 2, quota: 1.5, minutes: 4.5 });
    const row = breakdown(snapshot, toneMap(snapshot.tokens.groups)).rows[0]!;
    expect(breakdownSortValue(row, "time", "totals")).toBe(18);
    expect(breakdownSortValue(row, "time", "normalized")).toBe(4.5);
    expect(breakdownSortValue(row, "quota", "totals")).toBe(6);
    expect(breakdownSortValue(row, "rounds", "normalized")).toBe(2);
  });

  it("surfaces Overview task metrics with first-pass counts", () => {
    const snapshot = snapshotFor("provider_model");
    const result = breakdown(snapshot, toneMap(snapshot.tokens.groups));
    expect(result.rows[0]!.taskMetrics).toMatchObject({
      tasks: 4,
      first_pass_ok: 3,
      median_rounds_per_task: 2,
      mean_minutes_per_task: 4.5,
    });
    // Name-sorted: Effort not reported before high.
    expect(result.rows[0]!.children[0]!.children[0]!.taskMetrics).toMatchObject({
      tasks: 1,
      ranked: false,
      first_pass_ok: 0,
    });
  });

  it("exposes the same hierarchy for totals and normalized tables", () => {
    const snapshot = snapshotFor("provider_model");
    const totals = breakdown(snapshot, toneMap(snapshot.tokens.groups), "totals");
    const normalized = breakdown(snapshot, toneMap(snapshot.tokens.groups), "normalized");
    expect(totals.rows[0]!.totals.new_input).toBe(200);
    expect(normalized.rows[0]!.totals.new_input).toBe(50);
    expect(normalized.rows[0]!.taskMetrics?.tasks).toBe(28);
    expect(normalized.rows[0]!.totals.turns).toBeCloseTo(73 / 28, 9);
  });

  it("keeps fractional per-task volume means", () => {
    expect(formatVolume(73 / 28, "normalized")).toBe((73 / 28).toFixed(1));
    expect(formatVolume(2 / 6, "normalized")).toBe((2 / 6).toFixed(1));
    expect(formatVolume(200, "totals")).not.toBe("—");
  });

  it("titles the former avg-time column as Time in both modes", () => {
    expect(timeHeading("totals")).toBe("Time");
    expect(timeHeading("normalized")).toBe("Time");
  });

  it("formats Accuracy as percent; empty defaults to 100%, never dash", () => {
    expect(formatAccuracy(0)).toBe("0%");
    expect(formatAccuracy(75)).toBe("75%");
    expect(formatAccuracy(100)).toBe("100%");
    expect(formatAccuracy(null)).toBe("100%");
    expect(formatAccuracy(undefined)).toBe("100%");
    expect(formatQuotaPerTask(null, 0)).toBe("—");
    expect(formatQuotaPerTask(8.8, 0)).toBe("—");
    expect(formatQuotaPerTask(8.8, 1)).toBe("8.8%");
    expect(formatQuotaPerTask(8.8, 0.47)).toBe("≈8.8%");
    expect(formatQuotaPerTask(8.8)).toBe("8.8%");
    expect(quotaCellTitle("≈8.8%", 0.47, "totals")).toMatch(/47%/);
    expect(quotaCellTitle("—", 0, "totals")).toMatch(/No stamped/);
  });

  const GROUP_BYS = Object.keys(GROUP_BY_DIMENSION) as AnalyticsGroupBy[];

  it.each(GROUP_BYS)("gives every row with task metrics a verdict and explanation, and pools children by sum, under group_by %s", (groupBy) => {
    const base = snapshotFor("provider_model");
    const snapshot = { ...base, group_by: groupBy, tokens: { ...base.tokens, groups: sameTree(GROUP_BY_DIMENSION[groupBy]) } };
    const result = breakdown(snapshot, toneMap(snapshot.tokens.groups), "totals", DEFAULT_BREAKDOWN_SORT, ["worker"]);
    const visit = (row: BreakdownRow, depth: number): number => {
      expect(row.dimension).toBe(depth === 0 ? GROUP_BY_DIMENSION[groupBy] : ["", "model", "effort"][depth]);
      expect(row.valueLabel).not.toBeNull();
      expect(row.valueReason).toBeTruthy();
      expect(row.valueExplanation).not.toBeNull();
      expect(Boolean(row.valueExplanation!.aggregate)).toBe(row.children.length > 0);
      if (row.children.length > 0) {
        expect(row.valueExplanation!.data.n).toBe(row.taskMetrics!.tasks);
      }
      row.children.forEach((child) => visit(child, depth + 1));
      return depth;
    };
    expect(result.rows.length).toBeGreaterThan(1);
    result.rows.forEach((row) => visit(row, 0));
    expect(result.rows[0]!.valueExplanation!.scope.comparedWith.length).toBeGreaterThan(0);
  });

  it("labels every group-by without a role filter and says when the slice mixes roles", () => {
    const snapshot = snapshotFor("provider_model");
    const tones = toneMap(snapshot.tokens.groups);
    const unpinned = breakdown(snapshot, tones, "totals", DEFAULT_BREAKDOWN_SORT, []);
    const high = unpinned.rows[0]!.children[0]!.children[1]!;
    expect(high.valueLabel).toBe("optimal");
    expect(high.valueExplanation!.scope.note).toMatch(/mixes roles/);
    expect(valueSliceNote(["worker", null])).not.toMatch(/filter a role/);
    const pinned = breakdown(snapshot, tones, "totals", DEFAULT_BREAKDOWN_SORT, ["worker"]);
    expect(pinned.rows[0]!.children[0]!.children[1]!.valueExplanation!.scope.note).toBeUndefined();
  });

  it("defaults sibling order by name and toggles header sort without flattening", () => {
    const snap = snapshotFor("provider_model");
    const tones = toneMap(snap.tokens.groups);
    const byName = breakdown(snap, tones, "totals");
    expect(byName.rows[0]!.children[0]!.children.map((child) => child.label)).toEqual([
      "Effort not reported",
      "high",
    ]);
    const byValueDesc = breakdown(snap, tones, "totals", { key: "value", dir: "desc" }, ["worker"]);
    expect(byValueDesc.rows[0]!.children[0]!.children.map((child) => child.label)).toEqual([
      "high",
      "Effort not reported",
    ]);
    expect(byValueDesc.rows[0]!.label).toBe("Alpha");
    expect(byValueDesc.rows[0]!.children[0]!.label).toBe("a-large");
    expect(toggleBreakdownSort(DEFAULT_BREAKDOWN_SORT, "name")).toEqual({ key: "name", dir: "desc" });
    expect(toggleBreakdownSort(DEFAULT_BREAKDOWN_SORT, "n")).toEqual({ key: "n", dir: "desc" });
    expect(toggleBreakdownSort({ key: "n", dir: "desc" }, "n")).toEqual({ key: "n", dir: "asc" });
  });

  it("keeps English Accuracy header help and row-specific Value/Accuracy titles", () => {
    expect(BREAKDOWN_COLUMN_HELP.accuracy).toMatch(/first-pass/);
    const totals = breakdown(
      snapshotFor("provider_model"),
      toneMap(snapshotFor("provider_model").tokens.groups),
      "totals",
      DEFAULT_BREAKDOWN_SORT,
      ["worker"],
    );
    const clean = totals.rows[0]!.children[0]!.children[1]!;
    expect(valueCellTitle(clean)).toBe(clean.valueReason);
    expect(valueCellTitle(clean)).not.toContain(BREAKDOWN_COLUMN_HELP.value);
    expect(breakdownCellTitle("accuracy", clean, "totals", "100%")).toMatch(/miss count rate/);
    expect(breakdownCellTitle("accuracy", clean, "totals", "100%")).not.toContain(BREAKDOWN_COLUMN_HELP.accuracy);
    expect(breakdownCellTitle("n", clean, "totals", "3")).toMatch(/task/);
    expect(breakdownCellTitle("n", clean, "totals", "3")).not.toContain(BREAKDOWN_COLUMN_HELP.n);
  });

  it("drops the Effort chip, defaults to model, and keeps deeper effort indent", () => {
    expect(DEFAULT_GROUP_BY).toBe("provider_model");
    expect(GROUP_BY_OPTIONS.map((option) => option.value)).toEqual([
      "provider_model",
      "role",
      "workspace",
      "team",
      "plan",
      "task_kind",
    ]);
    expect(GROUP_BY_OPTIONS.find((option) => option.value === "provider_model")?.label).toBe("Model");
    expect(GROUP_BY_OPTIONS.map((option) => option.label)).toEqual([
      "Model",
      "Role",
      "Workspace",
      "Team",
      "Plan",
      "Task kind",
    ]);
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../analytics.css"), "utf8");
    expect(css).toMatch(/data-depth="1"[^}]*padding-left:\s*1\.25rem/);
    expect(css).toMatch(/data-depth="2"[^}]*padding-left:\s*3rem/);
  });
});

describe("dashboard state", () => {
  it("keeps every missing case distinct from a measured zero", () => {
    const recorded = snapshotFor("workspace");
    expect(dashboardView(null, false)).toEqual({ kind: "loading" });
    expect(dashboardView({ kind: "unavailable" }, false)).toEqual({ kind: "host_unavailable" });
    expect(dashboardView({ kind: "refused", message: "no" }, true)).toEqual({ kind: "refused", message: "no" });
    const unreadable = snapshotFor("workspace", { recording: { ...recorded.recording, state: "unavailable", reason: "database is locked" } });
    expect(dashboardView({ kind: "snapshot", snapshot: unreadable }, false)).toMatchObject({ kind: "ledger_unavailable", reason: "database is locked" });
    const off = snapshotFor("workspace", { recording: { ...recorded.recording, state: "disabled", enable_setting: "kpi.enabled" } });
    expect(dashboardView({ kind: "snapshot", snapshot: off }, false)).toMatchObject({ kind: "data", recordingOff: true });
    const empty = snapshotFor("workspace", { recording: { ...recorded.recording, first_recorded_at: null } });
    expect(dashboardView({ kind: "snapshot", snapshot: empty }, false)).toMatchObject({ kind: "nothing_recorded" });
    const noMatch = snapshotFor("workspace", { tokens: { ...recorded.tokens, totals: totals(0) } });
    expect(dashboardView({ kind: "snapshot", snapshot: noMatch }, true)).toMatchObject({ kind: "no_match" });
    expect(dashboardView({ kind: "snapshot", snapshot: recorded }, false)).toMatchObject({ kind: "data", recordingOff: false });
  });
});

describe("allowance and filter choices", () => {
  const catalog = { provider_model: snapshotFor("provider_model"), workspace: snapshotFor("workspace"), plan: snapshotFor("plan") };
  const labels = new Map([["alpha", "Alpha"], ["beta", "Beta"]]);

  it("reads only the windows an account reported and names accounts that reported none", () => {
    const [account] = allowanceAccounts(catalog.provider_model.allowance, labels);
    expect(account!.windows.map((window) => [window.label, window.pct, window.state])).toEqual([
      ["Alpha session", 70, "warn"],
      ["Alpha weekly", 34, "neutral"],
    ]);
    expect(silentProviders(["alpha", "beta"], catalog.provider_model.allowance, labels)).toEqual(["Beta"]);
    expect(filtersBeyondProvider({ ...NO_FILTERS, providers: ["alpha"] })).toBe(false);
    expect(filtersBeyondProvider({ ...NO_FILTERS, workspaces: [null] })).toBe(true);
  });

  it("offers providers by id, models under their provider and record keys including null", () => {
    expect(providerOptions(catalog).map((option) => option.value)).toEqual(["alpha", "beta"]);
    expect(modelOptions(catalog).map((option) => [option.value, option.detail])).toEqual([
      [{ provider: "alpha", model: "a-large" }, "Alpha"],
      [{ provider: "beta", model: null }, "Beta"],
    ]);
    expect(recordOptions(catalog.plan).map((option) => [option.value, option.label])).toEqual([
      [null, "No plan"],
      ["pl_gone", "Deleted plan · pl_gone"],
    ]);
    const unrecorded = recordOptions(
      snapshotFor("workspace", {
        tokens: {
          ...catalog.workspace.tokens,
          groups: [{ key: { dimension: "workspace", id: null, reason: "workspace_not_recorded" }, label: null, totals: totals(1) }],
        },
      }),
    );
    expect(onlyUnrecorded(unrecorded)).toBe(true);
    expect(onlyUnrecorded(recordOptions(catalog.workspace))).toBe(false);
  });
});

describe("per-task formatting", () => {
  it("formats per-task time in human units", () => {
    expect(formatTaskTime(0)).toBe("0s");
    expect(formatTaskTime(0.05)).toBe("3s");
    expect(formatTaskTime(4.5)).toBe("4.5m");
    expect(formatTaskTime(12)).toBe("12m");
    expect(formatTaskTime(72)).toBe("1.2h");
    expect(formatTaskTime(null)).toBe("—");
  });
});

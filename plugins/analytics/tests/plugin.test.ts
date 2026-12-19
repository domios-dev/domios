import { ioTestExport } from "../../provider-shared/tests/hostIo";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ViewCallContext } from "@codeterm/plugin-sdk";
import rawPlugin, { adviceOutcome, runCompare, runQuery } from "../src/plugin";
const plugin = ioTestExport(rawPlugin);
import { snapshotFor } from "../ui/src/model/fixtures.testdata";
import { cellFromMetrics, labelCohort } from "../src/cohort/cohort";
import { RULES } from "../src/cohort/rules";
import { MAX_QUERIES } from "../src/cohort/verb";

const VIEW_CONTEXT: ViewCallContext = {
  plugin: "analytics", origin: "document", surface: null, instance: null, tab: null,
  owner: null, workspace: null, team: null, actor: {kind: "local"}, frame: "a".repeat(32),
};

const QUERY = { range: { from: "2026-09-09", to: "2026-09-15", tz: "UTC" }, bucket: "day", group_by: "workspace" };
const COMPARE = {
  range: { from: "2026-09-09", to: "2026-09-15", tz: "UTC" },
  fairness: "same_task_id",
  scope: { kind: "machine", includes_mesh_peers: false },
};

function analytics(answer: unknown) {
  return { query: vi.fn(() => answer) };
}

afterEach(() => {
  delete (globalThis as { host?: unknown }).host;
});

describe("analytics plugin viewCall", () => {
  it("passes the host snapshot through unchanged", () => {
    const snapshot = snapshotFor("workspace");
    const host = analytics(snapshot);
    expect(runQuery(QUERY, host)).toEqual({ kind: "snapshot", snapshot });
    expect(host.query).toHaveBeenCalledWith(QUERY);
  });

  it("reports no answer when the host is absent or answers null, never an empty snapshot", () => {
    expect(runQuery(QUERY, undefined)).toEqual({ kind: "unavailable" });
    expect(runQuery(QUERY, analytics(null))).toEqual({ kind: "unavailable" });
    expect(runQuery(QUERY, analytics({ unexpected: true }))).toEqual({ kind: "unavailable" });
  });

  it("carries a refusal's message, including a missing permission", () => {
    expect(runQuery(QUERY, analytics({ error: "foreign_scope", message: "plan pl_x is not held by this machine" }))).toEqual({
      kind: "refused",
      message: "plan pl_x is not held by this machine",
    });
    expect(runQuery(QUERY, analytics({ error: "host.analytics: analytics permission required" }))).toEqual({
      kind: "refused",
      message: "host.analytics: analytics permission required",
    });
  });

  it("refuses a malformed query without asking the host", () => {
    const host = analytics(null);
    expect(runQuery("range=7d", host)).toEqual({ kind: "refused", message: "query must be an object" });
    expect(host.query).not.toHaveBeenCalled();
  });

  it("routes the bridge's query method to the injected host and refuses other methods", () => {
    const snapshot = snapshotFor("provider_model");
    (globalThis as { host?: unknown }).host = { analytics: analytics(snapshot) };
    const viewCall = plugin.viewCall!;
    expect(viewCall("query", { query: QUERY }, VIEW_CONTEXT)).toEqual({ kind: "snapshot", snapshot });
    expect(viewCall("readLedger", { query: QUERY }, VIEW_CONTEXT)).toEqual({ kind: "refused", message: "unknown method: readLedger" });
  });

  it("routes compare through analyticsCompare and keeps n/unranked markers intact", () => {
    const compare = {
      fairness: "same_task_id",
      task_cards: [{ task_id: "task_a", rows: [] }],
      cell_summaries: [{ cell: { provider: "grok", model: "grok-4.5", effort: "high" }, n: 1, ranked: false }],
    };
    expect(runCompare(COMPARE, { compare: () => compare })).toEqual({ kind: "compare", snapshot: compare });
    expect(runCompare(COMPARE, { compare: () => ({ error: "foreign_scope", message: "mesh refused" }) })).toEqual({
      kind: "refused",
      message: "mesh refused",
    });
    (globalThis as { host?: unknown }).host = {
      analytics: {
        query: vi.fn(),
        compare: vi.fn(() => compare),
      },
    };
    const viewCall = plugin.viewCall!;
    expect(viewCall("compare", { query: COMPARE }, VIEW_CONTEXT)).toEqual({ kind: "compare", snapshot: compare });
  });

  it("keeps plugin and view code free of provider ids, raw storage and ledger paths", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.|\.testdata\./.test(entry)) files.push(full);
      }
    };
    walk(join(root, "src"));
    walk(join(root, "ui", "src"));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/["'`](claude|codex|opencode|cursor)["'`]/i);
      expect(text, file).not.toMatch(/sqlite|kpi_ledger|usage\.db|readFile|host\.fs/i);
    }
  });
});

const metrics = (tasks: number, ok: number, quota?: number) => ({
  tasks, ranked: tasks >= 3, rounds_total: tasks, median_rounds_per_task: 1, median_tokens_in_per_task: 1000, median_tokens_out_per_task: 200,
  ...(quota === undefined ? {} : { median_quota_per_task: quota }), minutes_total: tasks * 5, mean_minutes_per_task: 5, first_pass_ok: ok,
});
const key = (dimension: string, id: string | null, extra: object = {}) => ({ dimension, id, ...extra });
const model = (name: string, m: ReturnType<typeof metrics>) => ({
  key: key("provider", "p"), label: null, totals: {},
  children: [{ key: key("model", name, { provider: "p" }), label: null, totals: {}, task_metrics: m }],
});
const row = (dimension: string, id: string | null, ...leaves: ReturnType<typeof model>[]) => ({
  key: key(dimension, id), label: null, totals: {}, children: [{ ...leaves[0], children: leaves.flatMap((leaf) => leaf.children) }],
});
const snap = (groups: unknown[]) => ({ scope: {}, recording: {}, tokens: { totals: null, series: [], groups } });

const ARGS = ["--from", "2026-12-01", "--to", "2026-12-06", "--tz", "Europe/Moscow"];
const call = (args: string[]) => plugin.onAgentCommand!({ sessionId: "s", verb: "cohorts", args });
const two = (dimension: string, id: string | null, a = metrics(5, 5, 1), b = metrics(5, 2, 4)) => row(dimension, id, model("big", a), model("small", b));

function stubHost(answer: (q: { group_by: string; filters: Record<string, unknown>; range?: unknown }) => unknown) {
  const query = vi.fn(answer as (q: { group_by: string; filters: Record<string, unknown>; range?: unknown }) => unknown);
  (globalThis as { host?: unknown }).host = { analytics: { query } };
  return query;
}
const tree = (q: { group_by: string; filters: Record<string, unknown> }) => {
  if (q.group_by === "role") return snap([two("role", "worker"), two("role", "planner")]);
  if (q.group_by === "workspace") return snap([two("workspace", "ws")]);
  if (q.group_by === "team") return snap([two("team", "t1"), two("team", null)]);
  return snap([two("task_kind", "code")]);
};

describe("analytics cohorts verb", () => {
  it("keeps provider on the cell: two providers with one model name stay distinct", () => {
    const leaf = (provider: string, m: ReturnType<typeof metrics>) => ({
      key: key("model", "same", { provider }), label: null, totals: {}, task_metrics: m,
    });
    stubHost((q) => q.group_by === "task_kind"
      ? snap([{ key: key("task_kind", "code"), label: null, totals: {}, children: [leaf("alpha", metrics(5, 5, 1)), leaf("beta", metrics(5, 5, 2))] }])
      : tree(q));
    const out = JSON.parse((call(ARGS) as { result: string }).result);
    expect(out.cohorts[0].cells.map((c: { provider: string; model: string }) => [c.provider, c.model])).toEqual([["alpha", "same"], ["beta", "same"]]);
  });

  it("labels an effort_not_reported cell 'unknown effort' and does not let it demote the named effort", () => {
    const effort = (id: string | null, m: ReturnType<typeof metrics>) => ({
      key: key("effort", id, { provider: "p", model: "m", ...(id === null ? { reason: "effort_not_reported" } : {}) }), label: null, totals: {}, task_metrics: m,
    });
    stubHost((q) => q.group_by === "task_kind"
      ? snap([{ key: key("task_kind", "review"), label: null, totals: {}, children: [effort("medium", metrics(5, 5, 4)), effort(null, metrics(5, 5, 1))] }])
      : tree(q));
    const cells = JSON.parse((call(ARGS) as { result: string }).result).cohorts[0].cells;
    expect(cells[0]).toMatchObject({ effort: "medium", advice: expect.not.stringMatching(/try_cheaper/) });
    expect(cells[0].label).not.toBe("overkill");
    expect(cells[1]).toMatchObject({ effort: null, label: "unknown effort", advice: "explore" });
  });

  it("enumerates role -> workspace -> team -> task_kind with exact filters", () => {
    const query = stubHost(tree);
    const out = JSON.parse((call(ARGS) as { result: string }).result);
    const seen = query.mock.calls.map(([q]) => [q.group_by, q.filters.roles, q.filters.workspaces, q.filters.teams]);
    expect(seen).toEqual([
      ["role", undefined, undefined, undefined],
      ["workspace", ["worker"], undefined, undefined],
      ["team", ["worker"], ["ws"], undefined],
      ["task_kind", ["worker"], ["ws"], ["t1"]],
      ["task_kind", ["worker"], ["ws"], [null]],
      ["workspace", ["planner"], undefined, undefined],
      ["team", ["planner"], ["ws"], undefined],
      ["task_kind", ["planner"], ["ws"], ["t1"]],
      ["task_kind", ["planner"], ["ws"], [null]],
    ]);
    expect(query.mock.calls[0][0].range).toEqual({ from: "2026-12-01", to: "2026-12-06", tz: "Europe/Moscow" });
    expect(out.cohorts.map((c: { role: string; team: string | null; kind: string }) => [c.role, c.team, c.kind])).toEqual([
      ["worker", "t1", "code"], ["worker", null, "code"], ["planner", "t1", "code"], ["planner", null, "code"],
    ]);
    expect(out.truncated).toBe(false);
  });

  it("carries RULES and labels exactly as labelCohort computes them; unknown quota stays null", () => {
    stubHost(tree);
    const out = JSON.parse((call(ARGS) as { result: string }).result);
    expect(out.rules).toEqual(RULES);
    const direct = labelCohort([cellFromMetrics("0", metrics(5, 5, 1)), cellFromMetrics("1", metrics(5, 2, 4))], RULES);
    const cells = out.cohorts[0].cells;
    expect(cells.map((c: { label: string; advice: string; wilson_low: number; wilson_high: number }) => [c.label, c.advice, c.wilson_low, c.wilson_high]))
      .toEqual(direct.cells.map((c) => [c.label, c.advice, c.lower, c.upper]));
    expect(cells[0]).toMatchObject({ provider: "p", model: "big", n: 5, first_pass_ok: 5, cost_basis: direct.costBasis, quota_per_task: 1, tokens_per_task: 1200, minutes_per_task: 5 });

    stubHost((q) => q.group_by === "task_kind" ? snap([two("task_kind", "code", metrics(5, 5), metrics(5, 2))]) : tree(q));
    const noQuota = JSON.parse((call(ARGS) as { result: string }).result);
    expect(noQuota.cohorts[0].cells.every((c: { quota_per_task: unknown }) => c.quota_per_task === null)).toBe(true);
  });

  it("returns {error} on a host refusal or missing analytics, never a figure", () => {
    stubHost(() => ({ error: "foreign_scope", message: "refused" }));
    expect(call(ARGS)).toEqual({ error: "refused" });
    stubHost(() => null);
    expect(call(ARGS)).toEqual({ error: "analytics unavailable" });
    expect(call(["--from", "2026-12-01"])).toHaveProperty("error");
  });

  it("caps the fan-out and flags truncated", () => {
    const query = stubHost((q) => q.group_by === "role" ? snap(Array.from({ length: 80 }, (_, i) => two("role", `r${i}`))) : tree(q));
    const out = JSON.parse((call(ARGS) as { result: string }).result);
    expect(out.truncated).toBe(true);
    expect(query.mock.calls.length).toBe(MAX_QUERIES);
  });

  it("accepts --json and still emits the JSON cohort report", () => {
    stubHost(tree);
    const trailing = call([...ARGS, "--json"]);
    expect(trailing).toHaveProperty("result");
    const out = JSON.parse((trailing as { result: string }).result);
    expect(out.window).toEqual({ from: "2026-12-01", to: "2026-12-06", tz: "Europe/Moscow" });
    expect(out.cohorts.length).toBeGreaterThan(0);
    const leading = call(["--json", "--from", "2026-12-01", "--to", "2026-12-06"]);
    expect(JSON.parse((leading as { result: string }).result).cohorts.length).toBeGreaterThan(0);
  });

  it("honours --role/--workspace/--team and skips slices with fewer than two cells", () => {
    const query = stubHost((q) => q.group_by === "role" ? snap([row("role", "worker", model("only", metrics(5, 5)))]) : tree(q));
    expect(JSON.parse((call([...ARGS, "--role", "worker"]) as { result: string }).result).cohorts).toEqual([]);
    expect(query.mock.calls.length).toBe(1);
    expect(query.mock.calls[0][0].filters.roles).toEqual(["worker"]);

    const full = stubHost(tree);
    call([...ARGS, "--role", "none", "--workspace", "ws", "--team", "none"]);
    const sent = full.mock.calls.map(([q]) => q.filters);
    expect(sent[0].roles).toEqual([null]);
    expect(sent[1].workspaces).toEqual(["ws"]);
    expect(sent[2].teams).toEqual([null]);
  });
});

describe("advice outcomes", () => {
  it("passes the host's run list, start and refusal through and never invents runs", () => {
    const runs = [{ run_id: "r", started_at: 1, finished_at: null, status: "Running", summary: null }];
    expect(adviceOutcome({ runs }, "adviceRuns")).toEqual({ kind: "runs", runs });
    expect(adviceOutcome({ run_id: "r" }, "adviceRun")).toEqual({ kind: "started", run_id: "r" });
    expect(adviceOutcome({ error: "schedule is not enabled" }, "adviceRun")).toEqual({ kind: "refused", message: "schedule is not enabled" });
    expect(adviceOutcome({ run_id: "r" }, "adviceRuns")).toEqual({ kind: "unavailable" });
    expect(adviceOutcome(null, "adviceRuns")).toEqual({ kind: "unavailable" });
  });
});

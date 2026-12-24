import type {
  AnalyticsGroup,
  AnalyticsGroupBy,
  AnalyticsSnapshot,
  AnalyticsTokenBucket,
  AnalyticsTotals,
} from "@codeterm/plugin-sdk";
import type { CompareSnapshot } from "./compare";

export const HOUR = 3_600;
export const DAY = 24 * HOUR;
export const START = 1_789_000_000;
export const RECORDING_BEGAN = START + DAY + 17 * HOUR;

export function totals(newInput: number, generated = 0, cache = 0, turns = 0): AnalyticsTotals {
  return { new_input: newInput, generated, read_from_cache: cache, turns };
}

const EFFORT_HIGH: AnalyticsGroup = {
  key: { dimension: "effort", id: "high", provider: "alpha", model: "a-large" },
  label: "high",
  totals: totals(120, 12, 300, 1),
  task_metrics: {
    tasks: 3,
    ranked: true,
    rounds_total: 6,
    median_rounds_per_task: 2,
    median_tokens_in_per_task: 900,
    median_tokens_out_per_task: 60,
    quota_total: 3.6,
    median_quota_per_task: 1.2,
    quota_coverage: 1,
    first_pass_ok: 3,
    minutes_total: 10.5,
    mean_minutes_per_task: 3.5,
    mean_turns_per_task: 1,
  },
};

const EFFORT_UNKNOWN: AnalyticsGroup = {
  key: {
    dimension: "effort",
    id: null,
    provider: "alpha",
    model: "a-large",
    reason: "effort_not_reported",
  },
  label: null,
  totals: totals(80, 8, 300, 1),
  task_metrics: {
    tasks: 1,
    ranked: false,
    rounds_total: 1,
    median_rounds_per_task: 1,
    median_tokens_in_per_task: 400,
    median_tokens_out_per_task: 20,
    quota_coverage: 0,
    first_pass_ok: 0,
    minutes_total: 6.0,
    mean_minutes_per_task: 6,
    mean_turns_per_task: 1,
  },
};

const MODEL_A_LARGE: AnalyticsGroup = {
  key: { dimension: "model", id: "a-large", provider: "alpha" },
  label: "a-large",
  totals: totals(200, 20, 600, 2),
  task_metrics: {
    tasks: 4,
    ranked: true,
    rounds_total: 8,
    median_rounds_per_task: 2,
    median_tokens_in_per_task: 1200,
    median_tokens_out_per_task: 80,
    quota_total: 6.0,
    median_quota_per_task: 1.5,
    quota_coverage: 1,
    first_pass_ok: 3,
    minutes_total: 18.0,
    mean_minutes_per_task: 4.5,
    mean_turns_per_task: 2,
  },
  children: [EFFORT_HIGH, EFFORT_UNKNOWN],
};

/** Provider → model → effort tree used by the default model tab. */
const ALPHA: AnalyticsGroup = {
  key: { dimension: "provider", id: "alpha" },
  label: "Alpha",
  totals: totals(200, 20, 600, 2),
  task_metrics: {
    tasks: 4,
    ranked: true,
    rounds_total: 8,
    median_rounds_per_task: 2,
    median_tokens_in_per_task: 1200,
    median_tokens_out_per_task: 80,
    quota_total: 6.0,
    median_quota_per_task: 1.5,
    quota_coverage: 1,
    first_pass_ok: 3,
    minutes_total: 18.0,
    mean_minutes_per_task: 4.5,
    mean_turns_per_task: 2,
  },
  children: [MODEL_A_LARGE],
};

const BETA: AnalyticsGroup = {
  key: { dimension: "provider", id: "beta" },
  label: "Beta",
  totals: totals(100, 10, 400, 1),
  children: [
    { key: { dimension: "model", id: null, provider: "beta", reason: "model_not_reported" }, label: null, totals: totals(100, 10, 400, 1) },
  ],
};

const ROLE_ORCH: AnalyticsGroup = {
  key: { dimension: "role", id: "orchestrator" },
  label: "Orchestrator",
  totals: totals(180, 18, 400, 2),
  children: [
    {
      ...MODEL_A_LARGE,
      totals: totals(180, 18, 400, 2),
    },
  ],
};

const WORKSPACE_A: AnalyticsGroup = {
  key: { dimension: "workspace", id: "ws-a" },
  label: "Workspace A",
  totals: totals(180, 18, 500, 2),
  children: [
    {
      ...MODEL_A_LARGE,
      totals: totals(180, 18, 500, 2),
    },
  ],
};

const GROUPS: Record<AnalyticsGroupBy, AnalyticsGroup[]> = {
  provider_model: [ALPHA, BETA],
  role: [
    ROLE_ORCH,
    {
      key: { dimension: "role", id: "general_agent" },
      label: "Main",
      totals: totals(80, 8, 300, 1),
    },
    {
      key: { dimension: "role", id: "worker" },
      label: "Worker",
      totals: totals(30, 3, 200, 1),
    },
    {
      key: { dimension: "role", id: "planner" },
      label: "Planner",
      totals: totals(10, 1, 100, 1),
    },
  ],
  workspace: [
    WORKSPACE_A,
    { key: { dimension: "workspace", id: "ws-b" }, label: "Workspace B", totals: totals(120, 12, 500, 1) },
  ],
  team: [
    {
      key: { dimension: "team", id: null, reason: "no_team" },
      label: null,
      totals: totals(300, 30, 1000, 3),
      children: [
        {
          ...MODEL_A_LARGE,
          totals: totals(300, 30, 1000, 3),
        },
      ],
    },
  ],
  plan: [
    {
      key: { dimension: "plan", id: null, reason: "no_plan" },
      label: null,
      totals: totals(250, 25, 800, 2),
      children: [
        {
          ...MODEL_A_LARGE,
          totals: totals(250, 25, 800, 2),
        },
      ],
    },
    { key: { dimension: "plan", id: "pl_gone", reason: "plan_deleted" }, label: null, totals: totals(50, 5, 200, 1) },
  ],
  task_kind: [
    {
      key: { dimension: "task_kind", id: "feature" },
      label: "feature",
      totals: totals(200, 20, 600, 2),
      children: [{ ...MODEL_A_LARGE, totals: totals(200, 20, 600, 2) }],
    },
  ],
};

/** Series segments are the Breakdown tops for the active group-by. */
function rootGroups(groupBy: AnalyticsGroupBy): AnalyticsTokenBucket["groups"] {
  return GROUPS[groupBy].map((group) => ({ key: group.key, totals: group.totals }));
}

export function snapshotFor(groupBy: AnalyticsGroupBy, overrides: Partial<AnalyticsSnapshot> = {}): AnalyticsSnapshot {
  return {
    scope: { kind: "machine", includes_mesh_peers: false },
    as_of: START + 3 * DAY - HOUR,
    range: { from: "2026-09-09", to: "2026-09-11", tz: "UTC" },
    bucket: "day",
    group_by: groupBy,
    recording: {
      state: "recording",
      reason: null,
      enable_setting: null,
      first_recorded_at: RECORDING_BEGAN,
      last_recorded_at: START + 3 * DAY - 2 * HOUR,
      workspace_recorded_since: START,
    },
    tokens: {
      totals: totals(300, 30, 1000, 3),
      series: [
        { start: START, end: START + DAY, label: "2026-09-09", coverage: "not_recorded", totals: null, groups: [] },
        { start: START + DAY, end: START + 2 * DAY, label: "2026-09-10", coverage: "partial", totals: totals(300, 30, 1000, 3), groups: rootGroups(groupBy) },
        { start: START + 2 * DAY, end: START + 3 * DAY, label: "2026-09-11", coverage: "recorded", totals: totals(0), groups: [] },
      ],
      groups: GROUPS[groupBy],
      ...(groupBy === "provider_model"
        ? {
            normalized_groups: [
              {
                key: { dimension: "provider", id: "alpha" },
                label: "Alpha",
                totals: { new_input: 50, generated: 5, read_from_cache: 150, turns: 73 / 28 },
                task_metrics: {
                  tasks: 28,
                  ranked: true,
                  rounds_total: 56,
                  median_rounds_per_task: 2,
                  median_tokens_in_per_task: 1200,
                  median_tokens_out_per_task: 80,
                  quota_total: 42.0,
                  median_quota_per_task: 1.5,
                  quota_coverage: 1,
                  first_pass_ok: 21,
                  minutes_total: 126.0,
                  mean_minutes_per_task: 4.5,
                  mean_turns_per_task: 73 / 28,
                },
                children: [],
              },
            ],
          }
        : {}),
    },
    tabs_created: {
      state: "counted",
      counted_since: START,
      total: 4,
      by_kind: { agent: 3, terminal: 1 },
      series: [],
    },
    allowance: [
      {
        provider: "alpha",
        allowance: {
          captured_at: (START + 2 * DAY) * 1000,
          session_used_pct: 70,
          session_resets_at: (START + 3 * DAY) * 1000,
          weekly_used_pct: 34,
          weekly_resets_at: null,
          stale_reason: null,
        },
        attribution: {
          model: "unavailable",
          effort: "unavailable",
          workspace: "unavailable",
          team: "unavailable",
          plan: "unavailable",
        },
      },
    ],
    money: { state: "not_recorded" },
    ...overrides,
  };
}

const EMPTY_MONEY = { state: "empty" as const, reason: "subscription_billing" as const };

const CELL_HIGH = { provider: "grok", model: "grok-4.5", effort: "high" };
const CELL_LOW = { provider: "grok", model: "grok-4.5", effort: "low" };

function stats(median: number, p75: number, n: number) {
  return { median, p75, n };
}

export type CompareFixtureKind = "data" | "empty" | "n_lt_3" | "subscription_empty_money" | "missing_weekly_pct";

export function compareSnapshotFor(kind: CompareFixtureKind = "data"): CompareSnapshot {
  if (kind === "empty") {
    return { fairness: "same_task_id", task_cards: [], cell_summaries: [] };
  }

  if (kind === "missing_weekly_pct") {
    return {
      fairness: "same_task_id",
      task_cards: [
        {
          task_id: "task_quota",
          rows: [
            {
              cell: CELL_HIGH,
              metrics: {
                rounds: 1,
                tokens_in: 100,
                tokens_out: 50,
                minutes: 2,
                quota_share: { state: "empty", reason: "weekly_pct_missing" },
                money: EMPTY_MONEY,
              },
            },
          ],
        },
      ],
      cell_summaries: [
        {
          cell: CELL_HIGH,
          n: 1,
          ranked: false,
          rounds: stats(1, 1, 1),
          tokens_in: stats(100, 100, 1),
          tokens_out: stats(50, 50, 1),
          minutes: stats(2, 2, 1),
          quota_share: null,
          money: EMPTY_MONEY,
        },
      ],
    };
  }

  if (kind === "n_lt_3" || kind === "subscription_empty_money") {
    return {
      fairness: "same_task_id",
      task_cards: [
        {
          task_id: "task_small_n",
          rows: [
            {
              cell: CELL_HIGH,
              metrics: {
                rounds: 2,
                tokens_in: 1200,
                tokens_out: 800,
                minutes: 4.5,
                quota_share: { state: "value", pct: 1.2 },
                money: EMPTY_MONEY,
              },
            },
          ],
        },
      ],
      cell_summaries: [
        {
          cell: CELL_HIGH,
          n: 1,
          ranked: false,
          rounds: stats(2, 2, 1),
          tokens_in: stats(1200, 1200, 1),
          tokens_out: stats(800, 800, 1),
          minutes: stats(4.5, 4.5, 1),
          quota_share: stats(1.2, 1.2, 1),
          money: EMPTY_MONEY,
        },
      ],
    };
  }

  return {
    fairness: "same_task_id",
    task_cards: [
      {
        task_id: "task_example",
        rows: [
          {
            cell: CELL_HIGH,
            metrics: {
              rounds: 2,
              tokens_in: 1200,
              tokens_out: 800,
              minutes: 4.5,
              quota_share: { state: "value", pct: 1.2 },
              money: EMPTY_MONEY,
            },
          },
          {
            cell: CELL_LOW,
            metrics: {
              rounds: 3,
              tokens_in: 900,
              tokens_out: 700,
              minutes: 6,
              quota_share: { state: "value", pct: 0.8 },
              money: EMPTY_MONEY,
            },
          },
        ],
      },
    ],
    cell_summaries: [
      {
        cell: CELL_HIGH,
        n: 5,
        ranked: true,
        rank: 1,
        rounds: stats(2, 3, 5),
        tokens_in: stats(1200, 1400, 5),
        tokens_out: stats(800, 900, 5),
        minutes: stats(4.5, 5.5, 5),
        quota_share: stats(1.2, 1.5, 5),
        money: EMPTY_MONEY,
      },
      {
        cell: CELL_LOW,
        n: 2,
        ranked: false,
        rounds: stats(3, 3, 2),
        tokens_in: stats(900, 900, 2),
        tokens_out: stats(700, 700, 2),
        minutes: stats(6, 6, 2),
        quota_share: stats(0.8, 0.8, 2),
        money: EMPTY_MONEY,
      },
    ],
  };
}



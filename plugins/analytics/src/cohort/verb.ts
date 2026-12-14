import type { AnalyticsGroup, AnalyticsGroupBy, AnalyticsQuery, HostIoSteps } from "@codeterm/plugin-sdk";
import { isUnknownEffort, type MetricsLike, type SiblingVerdict } from "./cohort";
import { RULES } from "./rules";
import { labelValueTree, type ValueNode } from "./tree";

/** Host queries one verb call may issue; past it the output says `truncated`. */
export const MAX_QUERIES = 60;

export type Ask = (query: AnalyticsQuery) => HostIoSteps<{ groups: AnalyticsGroup[] } | { error: string }>;

interface Window {
  from: string;
  to: string;
  tz: string;
}

interface Narrow {
  role?: string | null;
  workspace?: string | null;
  team?: string | null;
}

/** The word an agent types for "no workspace/team/role"; the host filter is null. */
const NONE = "none";

/** Output is already JSON. `--json` is accepted so agents that add it are not rejected. */
const SWITCHES = new Set(["json"]);
const USAGE = "usage: cohorts --from YYYY-MM-DD --to YYYY-MM-DD [--tz Z] [--role R] [--workspace W] [--team T] [--json]";

export function parseCohortArgs(args: readonly string[]): { window: Window; narrow: Narrow } | { error: string } {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length;) {
    const flag = args[i];
    if (!flag.startsWith("--")) return { error: `${USAGE} (bad argument: ${flag})` };
    const name = flag.slice(2);
    if (SWITCHES.has(name)) {
      i += 1;
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) return { error: `${USAGE} (bad argument: ${flag})` };
    flags.set(name, value);
    i += 2;
  }
  const unknown = [...flags.keys()].find((key) => !["from", "to", "tz", "role", "workspace", "team"].includes(key));
  if (unknown) return { error: `unknown flag --${unknown}` };
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const from = flags.get("from");
  const to = flags.get("to");
  if (!from || !to || !day.test(from) || !day.test(to)) return { error: "--from and --to are required, as YYYY-MM-DD" };
  const narrow: Narrow = {};
  for (const key of ["role", "workspace", "team"] as const) {
    const value = flags.get(key);
    if (value !== undefined) narrow[key] = value === NONE ? null : value;
  }
  return { window: { from, to, tz: flags.get("tz") ?? "UTC" }, narrow };
}

function metricsOf(group: AnalyticsGroup): MetricsLike | null {
  const metrics = (group as AnalyticsGroup & { task_metrics?: MetricsLike | null }).task_metrics;
  return metrics && typeof metrics.tasks === "number" ? metrics : null;
}

/** Provider/model/effort the host keyed above or at a node, kept for the cell fields of a leaf. */
interface Lineage {
  provider: string | null;
  model: string | null;
  effort: string | null;
}

type CohortNode = ValueNode<Lineage>;

function nodeOf(group: AnalyticsGroup, at: Lineage): CohortNode {
  const { dimension, id } = group.key;
  const here = {
    provider: group.key.provider ?? (dimension === "provider" ? id : at.provider),
    model: group.key.model ?? (dimension === "model" ? id : at.model),
    effort: dimension === "effort" ? id : at.effort,
  };
  return {
    ref: here,
    key: `${dimension}|${group.key.provider ?? ""}|=${id ?? ""}`,
    label: group.label ?? id ?? "?",
    dimension,
    metrics: metricsOf(group),
    effortUnknown: isUnknownEffort(group.key),
    children: (group.children ?? []).map((child) => nodeOf(child, here)),
  };
}

const leavesOf = (node: CohortNode): CohortNode[] => (node.children.length > 0 ? node.children.flatMap(leavesOf) : node.metrics ? [node] : []);
const rowsOf = (nodes: readonly CohortNode[]): CohortNode[] => nodes.flatMap((node) => [node, ...rowsOf(node.children)]);

const worthComparing = (group: AnalyticsGroup): boolean => leavesOf(nodeOf(group, { provider: null, model: null, effort: null })).length >= 2;

/** Every parent row of the cohort, at every depth, with its pooled verdict against its siblings. */
function aggregatesOf(rows: readonly CohortNode[], verdicts: ReadonlyMap<CohortNode, SiblingVerdict>) {
  return rows.flatMap((node) => {
    const verdict = verdicts.get(node);
    if (!verdict || node.children.length === 0) return [];
    return [{
      level: node.dimension,
      id: verdict.id,
      label: node.label,
      n: verdict.cell.n,
      value: verdict.label,
      advice: verdict.advice,
      reason: verdict.reason,
      explanation: verdict.explanation,
    }];
  });
}

export function* cohortsVerb(args: readonly string[], ask: Ask): HostIoSteps<string> {
  const parsed = parseCohortArgs(args);
  if ("error" in parsed) return JSON.stringify({ error: parsed.error });
  const { window, narrow } = parsed;

  let queries = 0;
  let truncated = false;
  const cohorts: unknown[] = [];

  function* groups(groupBy: AnalyticsGroupBy, filters: NonNullable<AnalyticsQuery["filters"]>): HostIoSteps<AnalyticsGroup[] | { error: string } | null> {
    if (queries >= MAX_QUERIES) {
      truncated = true;
      return null;
    }
    queries += 1;
    const answer = (yield* ask({
      range: window,
      bucket: "day",
      filters,
      group_by: groupBy,
      scope: { kind: "machine", includes_mesh_peers: false },
    })) as { groups: AnalyticsGroup[] } | { error: string };
    return "error" in answer ? answer : answer.groups;
  }
  const failed = (value: unknown): value is { error: string } => !!value && !Array.isArray(value);
  const sentinel = (id: string | null): [string | null] => [id];
  const fixed = (key: keyof Narrow): [string | null] | undefined => (key in narrow ? sentinel(narrow[key] ?? null) : undefined);

  const roles = yield* groups("role", { roles: fixed("role") });
  if (failed(roles)) return JSON.stringify(roles);
  for (const role of roles ?? []) {
    if (!worthComparing(role) || truncated) continue;
    const roleFilter = { roles: sentinel(role.key.id) };
    const workspaces = yield* groups("workspace", { ...roleFilter, workspaces: fixed("workspace") });
    if (failed(workspaces)) return JSON.stringify(workspaces);
    for (const workspace of workspaces ?? []) {
      if (!worthComparing(workspace) || truncated) continue;
      const workspaceFilter = { ...roleFilter, workspaces: sentinel(workspace.key.id) };
      const teams = yield* groups("team", { ...workspaceFilter, teams: fixed("team") });
      if (failed(teams)) return JSON.stringify(teams);
      for (const team of teams ?? []) {
        if (!worthComparing(team) || truncated) continue;
        const kinds = yield* groups("task_kind", { ...workspaceFilter, teams: sentinel(team.key.id) });
        if (failed(kinds)) return JSON.stringify(kinds);
        for (const kind of kinds ?? []) {
          const roots = (kind.children ?? []).map((child) => nodeOf(child, { provider: null, model: null, effort: null }));
          const leaves = roots.flatMap(leavesOf);
          if (leaves.length < 2) continue;
          const slice = `role ${role.key.id ?? "none"} / workspace ${workspace.key.id ?? "none"} / team ${team.key.id ?? "none"} / kind ${kind.key.id ?? "none"}`;
          const verdicts = labelValueTree(roots, [role.key.id], slice);
          const top = verdicts.get(roots.find((root) => verdicts.has(root))!)!;
          cohorts.push({
            role: role.key.id,
            workspace: workspace.key.id,
            team: team.key.id,
            kind: kind.key.id,
            exploratory: top.exploratory,
            time_basis: top.timeBasis,
            aggregates: aggregatesOf(rowsOf(roots), verdicts),
            cells: leaves.map((leaf) => {
              const verdict = verdicts.get(leaf)!;
              const { cell } = verdict;
              return {
                provider: leaf.ref.provider,
                model: leaf.ref.model,
                effort: leaf.ref.effort,
                n: cell.n,
                first_pass_ok: cell.firstPassOk,
                wilson_low: verdict.lower,
                wilson_high: verdict.upper,
                cost_basis: verdict.costBasis,
                quota_per_task: cell.quotaPerTask,
                tokens_per_task: cell.tokensPerTask,
                minutes_per_task: cell.minutesPerTask,
                wall_minutes_per_task: cell.wallMinutesPerTask ?? null,
                label: verdict.label,
                advice: verdict.advice,
                reason: verdict.reason,
                explanation: verdict.explanation,
              };
            }),
          });
        }
      }
    }
  }
  return JSON.stringify({ rules: RULES, window, truncated, queries, cohorts });
}

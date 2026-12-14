import type { AnalyticsGroup } from "@codeterm/plugin-sdk";
import type { CohortRules } from "./rules";

/** One comparable configuration (model + effort) inside a single cohort. */
export interface CohortCell {
  id: string;
  /** Tasks observed. */
  n: number;
  firstPassOk: number;
  /** Quota percent per task; null = unknown, never zero. */
  quotaPerTask: number | null;
  /** Stamped turns / turns. Absent on older callers; treated as full when quota is known. */
  quotaCoverage?: number;
  /** Median input + output tokens per task; null = unknown. */
  tokensPerTask: number | null;
  /** Model-response minutes per task; null = unknown. */
  minutesPerTask: number | null;
  /** Active wall-clock minutes per task (idle gaps excluded); null/absent = unknown. */
  wallMinutesPerTask?: number | null;
  /** Effort was not reported: the cell is not comparable and is never gated, ranked or advised on. */
  effortUnknown?: boolean;
  /** Human name used in explanations; falls back to `id`. */
  name?: string;
}

/** Where a cohort was computed, named by the caller (group-by and row, or role/workspace/team/kind). */
export interface CohortScope {
  slice: string;
  /** Extra caveat about the slice, e.g. that it mixes roles. */
  note?: string;
}

export interface VerdictExplanation {
  scope: { slice: string; note?: string; comparedWith: string[] };
  data: {
    n: number;
    firstPassOk: number;
    firstPassRate: number | null;
    wilsonLow: number | null;
    wilsonHigh: number | null;
    time: { perTask: number; basis: TimeBasis } | null;
    cost: { perTask: number; basis: CostBasis } | null;
    margins: { time: number; cost: number; raiseFailRate: number };
  };
  /** The deciding comparison: rival, axis, size of the gap. */
  why: string;
  /** Reasons a neighbouring cell may carry a different verdict. */
  differsFromNeighbour: string[];
  wouldChange: string;
  /** Present on model and provider rows: what the pooled verdict is made of. */
  aggregate?: AggregateExplanation;
}

export interface AggregateChildFigure {
  name: string;
  n: number;
  firstPassOk: number;
  firstPassRate: number | null;
  /** The child's own leaf-slice verdict label, when known. */
  label: CohortLabel | null;
}

export interface AggregateExplanation {
  level: string;
  /** Children by descending n. */
  children: AggregateChildFigure[];
  /** Pooled first-pass rate, equal to the n-weighted mean of the children's rates. */
  weightedRate: number | null;
  best: AggregateChildFigure | null;
  worst: AggregateChildFigure | null;
  largest: AggregateChildFigure | null;
  /** Empty when every child carries the same label. */
  disagreement: string[];
  /** Ready-to-show lines: pooled basis, spread, drivers, disagreement. */
  lines: string[];
}

export type CohortLabel = "overkill" | "optimal" | "under-powered" | "not enough data" | "unknown effort";
export type AdviceKind = "raise_effort_or_model" | "raise_model" | "try_cheaper" | "try_faster" | "keep" | "explore";
export type CostBasis = "quota" | "tokens" | "none";
export type TimeBasis = "wall" | "model" | "none";

export interface CellVerdict {
  id: string;
  label: CohortLabel;
  advice: AdviceKind;
  /** Wilson interval of first-pass success; null when the cell has no tasks. */
  lower: number | null;
  upper: number | null;
  /** First-pass failure rate; null when the cell has no tasks. */
  failRate: number | null;
  reason: string;
  explanation: VerdictExplanation;
}

export interface CohortVerdict {
  cells: CellVerdict[];
  /** Fewer than two cells met `minN`: labels are provisional. */
  exploratory: boolean;
  /** Cost axis used for the Pareto step. */
  costBasis: CostBasis;
  /** Time axis shared by every compared cell; "none" = time is not compared. */
  timeBasis: TimeBasis;
  /** Cell with the highest Wilson lower bound among those meeting `minN`. */
  bestId: string | null;
}

export interface MetricsLike {
  tasks: number;
  first_pass_ok: number;
  median_quota_per_task?: number | null;
  quota_coverage?: number | null;
  median_tokens_in_per_task: number;
  median_tokens_out_per_task: number;
  mean_minutes_per_task: number;
  median_wall_minutes_per_task?: number | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** An effort key the host could not name (`effort_not_reported`). */
export function isUnknownEffort(key: { dimension: string; id: string | null }): boolean {
  return key.dimension === "effort" && key.id === null;
}

export function cellFromMetrics(id: string, metrics: MetricsLike, effortUnknown = false): CohortCell {
  const tokensIn = finiteOrNull(metrics.median_tokens_in_per_task);
  const tokensOut = finiteOrNull(metrics.median_tokens_out_per_task);
  return {
    id,
    n: metrics.tasks,
    firstPassOk: metrics.first_pass_ok,
    quotaPerTask: metrics.quota_coverage === 0 ? null : finiteOrNull(metrics.median_quota_per_task),
    quotaCoverage: finiteOrNull(metrics.quota_coverage) ?? (finiteOrNull(metrics.median_quota_per_task) === null ? 0 : 1),
    tokensPerTask: tokensIn === null || tokensOut === null ? null : tokensIn + tokensOut,
    minutesPerTask: finiteOrNull(metrics.mean_minutes_per_task),
    wallMinutesPerTask: finiteOrNull(metrics.median_wall_minutes_per_task),
    ...(effortUnknown ? { effortUnknown } : {}),
  };
}

/** Every leaf of a group subtree (model -> effort) that carries task metrics becomes a cell. */
export function cellsFromGroup(group: AnalyticsGroup, path: string = ""): CohortCell[] {
  const id = `${path}/${group.key.dimension}:${group.key.id ?? ""}`;
  if (group.children?.length) {
    return group.children.flatMap((child) => cellsFromGroup(child, id));
  }
  const metrics = (group as AnalyticsGroup & { task_metrics?: MetricsLike | null }).task_metrics;
  return metrics && typeof metrics.tasks === "number" ? [cellFromMetrics(id, metrics, isUnknownEffort(group.key))] : [];
}

/** Wilson score interval for `successes` out of `n`. */
export function wilson(successes: number, n: number, z: number): { lower: number; upper: number } {
  if (n <= 0) return { lower: 0, upper: 1 };
  const k = Math.min(n, Math.max(0, successes));
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function sampleText(cell: CohortCell, interval: { lower: number; upper: number } | null): string {
  if (!interval) return "n=0, no tasks";
  const k = Math.min(cell.n, Math.max(0, cell.firstPassOk));
  return `n=${cell.n}, first pass ${k}/${cell.n} = ${pct(k / cell.n)}, Wilson 95% ${pct(interval.lower)}-${pct(interval.upper)}`;
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Path before the effort leaf (the model) and the effort's rank; null rank = effort not orderable. */
function modelAndEffort(id: string): { model: string; rank: number | null } {
  const cut = id.lastIndexOf("/");
  const rank = EFFORT_ORDER.indexOf(id.slice(cut + 1).replace(/^effort:/, "").replace(/^.*=/, ""));
  return { model: id.slice(0, cut), rank: rank < 0 ? null : rank };
}

function minutesText(value: number): string {
  return `${Math.round(value * 10) / 10} min`;
}

const fmt = (value: number): string => `${Math.round(value * 100) / 100}`;

/** Tasks per cell, both at their current rates, until the better lower bound clears the worse upper bound; null = not within 2000. */
function tasksToSeparate(better: CohortCell, worse: CohortCell, z: number): number | null {
  const rateA = better.firstPassOk / better.n;
  const rateB = worse.firstPassOk / worse.n;
  if (!(rateA > rateB)) return null;
  for (let m = Math.max(better.n, worse.n) + 1; m <= 2000; m++) {
    if (wilson(Math.round(rateA * m), m, z).lower > wilson(Math.round(rateB * m), m, z).upper) return m;
  }
  return null;
}

interface Pending {
  label: CohortLabel;
  advice: AdviceKind;
  reason: string;
  why: string;
  wouldChange: (ctx: { costOf: (c: CohortCell) => number | null; timeOf: (c: CohortCell) => number | null }) => string;
}

/** Quality gate first (Wilson), then time, then cost, all inside one cohort. */
export function labelCohort(cells: readonly CohortCell[], rules: CohortRules, scope: CohortScope = { slice: "" }): CohortVerdict {
  const intervals = new Map(cells.map((cell) => [cell.id, wilson(cell.firstPassOk, cell.n, rules.wilsonZ)]));
  const qualifying = cells.filter((cell) => !cell.effortUnknown && cell.n >= rules.minN);
  const exploratory = qualifying.length < 2;
  const pending = new Map<string, Pending>();
  const nameOf = (cell: CohortCell): string => cell.name ?? cell.id;

  const failRateOf = (cell: CohortCell): number | null =>
    cell.n > 0 ? 1 - Math.min(cell.n, Math.max(0, cell.firstPassOk)) / cell.n : null;

  const set = (cell: CohortCell, label: CohortLabel, advice: AdviceKind, reason: string, why = reason, wouldChange: Pending["wouldChange"] = () => ""): void => {
    pending.set(cell.id, { label, advice, reason, why, wouldChange });
  };

  for (const cell of cells) {
    if (cell.effortUnknown) {
      set(cell, "unknown effort", "explore", "Effort was not reported, so this cell is not compared with named efforts.", undefined, () => "Becomes comparable once the host reports its effort.");
    } else if (cell.n < rules.minN) {
      set(cell, "not enough data", "explore", `Only ${cell.n} task${cell.n === 1 ? "" : "s"}; at least ${rules.minN} are needed to compare.`, undefined, () => `Needs ${rules.minN - cell.n} more task${rules.minN - cell.n === 1 ? "" : "s"} to be compared.`);
    }
  }

  let best: CohortCell | null = null;
  for (const cell of qualifying) {
    if (best === null || intervals.get(cell.id)!.lower > intervals.get(best.id)!.lower) best = cell;
  }
  const bestLower = best ? intervals.get(best.id)!.lower : 0;

  const candidates: CohortCell[] = [];
  const weak: Array<{ cell: CohortCell; reason: string; byRate: boolean }> = [];
  for (const cell of qualifying) {
    const { upper } = intervals.get(cell.id)!;
    const failRate = failRateOf(cell)!;
    if (failRate >= rules.raiseFailRate) {
      weak.push({ cell, reason: `First pass fails ${pct(failRate)} of tasks`, byRate: true });
    } else if (upper < bestLower) {
      weak.push({ cell, reason: `First-pass success is clearly below the best cell (its interval ends at ${pct(upper)}, below the best lower bound ${pct(bestLower)}; intervals do not overlap)`, byRate: false });
    } else {
      candidates.push(cell);
    }
  }
  // Advice stays monotonic: never raise effort when a lower effort of the same model passes the gate.
  for (const { cell, reason, byRate } of weak) {
    const mine = modelAndEffort(cell.id);
    const lowerEffortPasses = mine.rank !== null && [...candidates].some((other) => {
      const theirs = modelAndEffort(other.id);
      return theirs.model === mine.model && theirs.rank !== null && theirs.rank < mine.rank!;
    });
    const full = lowerEffortPasses ? `${reason}; a lower effort of this model is not under-powered, so use a stronger model, not more effort.` : `${reason}; raise effort or use a stronger model.`;
    set(cell, "under-powered", lowerEffortPasses ? "raise_model" : "raise_effort_or_model", full, `${full} Deciding axis: first-pass quality${byRate ? ` (fail rate ${pct(failRateOf(cell)!)} >= ${pct(rules.raiseFailRate)})` : ` against ${best ? nameOf(best) : "the best cell"}`}.`, () => {
      if (byRate) return `Leaves under-powered when the fail rate drops below ${pct(rules.raiseFailRate)} (now ${pct(failRateOf(cell)!)}) and the interval reaches the best lower bound ${pct(bestLower)}. More tasks at the current rate would not change it.`;
      let need: number | null = null;
      for (let k = cell.firstPassOk; k <= cell.n; k++) if (wilson(k, cell.n, rules.wilsonZ).upper >= bestLower) { need = k; break; }
      return `Leaves under-powered when its interval reaches the best lower bound ${pct(bestLower)}; at n=${cell.n} that needs about ${need ?? cell.n}/${cell.n} first passes (now ${cell.firstPassOk}). More tasks at the current rate only narrow the interval.`;
    });
  }

  const allHave = (pick: (cell: CohortCell) => number | null): boolean =>
    candidates.length > 0 && candidates.every((cell) => pick(cell) !== null);
  const costBasis: CostBasis = allHave((cell) => cell.quotaPerTask)
    ? "quota"
    : candidates.some((cell) => cell.tokensPerTask !== null)
      ? "tokens"
      : "none";
  const costOf = (cell: CohortCell): number | null => (costBasis === "quota" ? cell.quotaPerTask : costBasis === "tokens" ? cell.tokensPerTask : null);

  // One basis for the whole cohort so wall and model minutes are never compared with each other.
  const timeBasis: TimeBasis = allHave((cell) => cell.wallMinutesPerTask ?? null)
    ? "wall"
    : allHave((cell) => cell.minutesPerTask)
      ? "model"
      : "none";
  const timeOf = (cell: CohortCell): number | null =>
    timeBasis === "wall" ? (cell.wallMinutesPerTask ?? null) : timeBasis === "model" ? cell.minutesPerTask : null;

  for (const cell of candidates) {
    const cost = costOf(cell);
    const minutes = timeOf(cell);
    let reason: string | null = null;
    let why = "";
    let advice: AdviceKind = "try_cheaper";
    let rival: CohortCell | null = null;
    for (const other of candidates) {
      if (other === cell) continue;
      const otherMinutes = timeOf(other);
      if (minutes === null || otherMinutes === null) continue;
      const otherCost = costOf(other);
      if (otherMinutes < minutes * (1 - rules.timeMargin)) {
        reason = `A comparably reliable cell is faster (${minutesText(otherMinutes)} vs ${minutesText(minutes)} ${timeBasis} per task).`;
        why = `${nameOf(other)} is faster by ${pct(1 - otherMinutes / minutes)} (${minutesText(otherMinutes)} vs ${minutesText(minutes)} ${timeBasis} per task), more than the ${pct(rules.timeMargin)} time margin, and its first-pass interval overlaps this cell's.`;
        advice = "try_faster";
        rival = other;
        break;
      }
      if (otherMinutes <= minutes * (1 + rules.timeMargin) && cost !== null && otherCost !== null && otherCost < cost * (1 - rules.costMargin)) {
        reason = `A comparably reliable cell has similar time (${minutesText(otherMinutes)} vs ${minutesText(minutes)} ${timeBasis} per task) and costs less per task (${costBasis}).`;
        why = `${nameOf(other)} has similar time (${minutesText(otherMinutes)} vs ${minutesText(minutes)} ${timeBasis} per task, within ${pct(rules.timeMargin)}) and is cheaper by ${pct(1 - otherCost / cost)} (${fmt(otherCost)} vs ${fmt(cost)} ${costBasis} per task), more than the ${pct(rules.costMargin)} cost margin; first-pass intervals overlap.`;
        rival = other;
        break;
      }
    }
    // Closest rival gaps, for the "optimal" explanation and for what would change it.
    let fasterGap = 0;
    let cheaperGap = 0;
    if (minutes !== null) {
      for (const other of candidates) {
        if (other === cell) continue;
        const om = timeOf(other);
        if (om === null) continue;
        fasterGap = Math.max(fasterGap, 1 - om / minutes);
        const oc = costOf(other);
        if (om <= minutes * (1 + rules.timeMargin) && cost !== null && oc !== null) cheaperGap = Math.max(cheaperGap, 1 - oc / cost);
      }
    }
    const wouldChange = (): string => {
      if (reason && rival) {
        const byTime = advice === "try_faster";
        const gap = byTime ? 1 - timeOf(rival)! / minutes! : 1 - costOf(rival)! / cost!;
        return `Stops being overkill if ${nameOf(rival)}'s ${byTime ? "time" : "cost"} gap drops below ${pct(byTime ? rules.timeMargin : rules.costMargin)} (now ${pct(gap)}), or if ${nameOf(rival)} loses the quality gate (its interval would have to fall wholly below the best lower bound ${pct(bestLower)}).`;
      }
      const parts = [`Becomes overkill if a rival that passes the quality gate is more than ${pct(rules.timeMargin)} faster (best now ${pct(fasterGap)}) or similar in time and more than ${pct(rules.costMargin)} cheaper (best now ${pct(cheaperGap)}).`];
      if (best && best !== cell) {
        const m = tasksToSeparate(best, cell, rules.wilsonZ);
        if (m !== null && intervals.get(cell.id)!.upper >= bestLower) parts.push(`If both keep their current first-pass rates, the intervals separate (cell turns under-powered) at about ${m} tasks per cell.`);
      }
      return parts.join(" ");
    };
    if (reason) {
      set(cell, "overkill", advice, reason, why, wouldChange);
    } else {
      const noData = cost === null && minutes === null;
      const text = noData
        ? "No time or cost data to compare; passes the first-pass quality gate."
        : exploratory
          ? "Only cell with enough tasks; more data is needed to compare."
          : "No comparably reliable cell is clearly faster, or similar in time and cheaper.";
      const detail = noData || exploratory ? text : `${text} Closest rival: faster by ${pct(fasterGap)} (margin ${pct(rules.timeMargin)}), cheaper by ${pct(cheaperGap)} at similar time (margin ${pct(rules.costMargin)}).`;
      set(cell, "optimal", exploratory ? "explore" : "keep", text, detail, wouldChange);
    }
  }

  const verdicts = cells.map((cell): CellVerdict => {
    const p = pending.get(cell.id)!;
    const interval = cell.n > 0 ? intervals.get(cell.id)! : null;
    const cost = costOf(cell);
    const minutes = timeOf(cell);
    const k = Math.min(cell.n, Math.max(0, cell.firstPassOk));
    const rivals = candidates.filter((other) => other !== cell);
    const differs: string[] = [
      scope.note ?? "Cells in other slices (other roles, workspaces, teams, kinds or rows) are compared only inside their own slice, so the same model and effort can get another label there.",
    ];
    if (rivals.length > 0 || qualifying.length > 1) differs.push("The compared cells ran different task mixes; harder tasks lower first pass and raise time and cost, so neighbours are not like-for-like.");
    if (interval && interval.upper - interval.lower >= 0.25) {
      differs.push(`n=${cell.n} is thin: the interval spans ${pct(interval.lower)}-${pct(interval.upper)}, so a neighbour with more tasks has a tighter and possibly different verdict.`);
    }
    if (p.label === "optimal" || p.label === "overkill") {
      differs.push("Quality is statistically indistinguishable from the best cell (intervals overlap), so time and cost decided, not first-pass rate.");
    } else if (p.label === "under-powered") {
      differs.push("Neighbours with fewer tasks have wider intervals that can overlap the best cell and pass at a similar rate.");
    }
    return {
      id: cell.id,
      label: p.label,
      advice: p.advice,
      lower: interval?.lower ?? null,
      upper: interval?.upper ?? null,
      failRate: failRateOf(cell),
      reason: `${p.reason} (${sampleText(cell, interval)})`,
      explanation: {
        scope: { slice: scope.slice, ...(scope.note ? { note: scope.note } : {}), comparedWith: cells.filter((other) => other !== cell).map(nameOf) },
        data: {
          n: cell.n,
          firstPassOk: k,
          firstPassRate: cell.n > 0 ? k / cell.n : null,
          wilsonLow: interval?.lower ?? null,
          wilsonHigh: interval?.upper ?? null,
          time: minutes !== null && timeBasis !== "none" ? { perTask: minutes, basis: timeBasis } : null,
          cost: cost !== null && costBasis !== "none" ? { perTask: cost, basis: costBasis } : null,
          margins: { time: rules.timeMargin, cost: rules.costMargin, raiseFailRate: rules.raiseFailRate },
        },
        why: p.why,
        differsFromNeighbour: differs,
        wouldChange: p.wouldChange({ costOf, timeOf }) || "Nothing pending: the label follows from the data above.",
      },
    };
  });

  return { cells: verdicts, exploratory, costBasis, timeBasis, bestId: best?.id ?? null };
}

/** Pools children by summing counts. Time is unknown as soon as one child lacks it.
 * Quota uses stamped children only and keeps their share of tasks as coverage. Never averages labels. */
export function poolCells(id: string, name: string, children: readonly CohortCell[]): CohortCell {
  const known = children.filter((child) => !child.effortUnknown);
  const used = known.length > 0 ? known : children;
  const withTasks = used.filter((child) => child.n > 0);
  const n = used.reduce((sum, child) => sum + child.n, 0);
  const weighted = (pick: (child: CohortCell) => number | null | undefined): number | null => {
    if (withTasks.length === 0) return null;
    let total = 0;
    for (const child of withTasks) {
      const value = pick(child);
      if (value === null || value === undefined) return null;
      total += value * child.n;
    }
    return total / n;
  };
  let quotaWeight = 0;
  let quotaSum = 0;
  let covered = 0;
  for (const child of withTasks) {
    const coverage = child.quotaCoverage ?? (child.quotaPerTask == null ? 0 : 1);
    covered += coverage * child.n;
    if (child.quotaPerTask == null || coverage <= 0) continue;
    const weight = child.n * coverage;
    quotaSum += child.quotaPerTask * weight;
    quotaWeight += weight;
  }
  return {
    id,
    name,
    n,
    firstPassOk: used.reduce((sum, child) => sum + Math.min(child.n, Math.max(0, child.firstPassOk)), 0),
    quotaPerTask: quotaWeight > 0 ? quotaSum / quotaWeight : null,
    quotaCoverage: n > 0 ? covered / n : 0,
    tokensPerTask: weighted((child) => child.tokensPerTask),
    minutesPerTask: weighted((child) => child.minutesPerTask),
    wallMinutesPerTask: weighted((child) => child.wallMinutesPerTask),
    ...(known.length === 0 ? { effortUnknown: true } : {}),
  };
}

/** One row among its siblings: its own cell when the host measured it (de-duplicated across children), else pooled from `children`. */
export interface SiblingInput {
  id: string;
  name: string;
  children: readonly CohortCell[];
  own: CohortCell | null;
}

function childFigure(child: CohortCell, labels: ReadonlyMap<string, CohortLabel> | undefined): AggregateChildFigure {
  const k = Math.min(child.n, Math.max(0, child.firstPassOk));
  return { name: child.name ?? child.id, n: child.n, firstPassOk: k, firstPassRate: child.n > 0 ? k / child.n : null, label: labels?.get(child.id) ?? null };
}

const figureText = (figure: AggregateChildFigure): string =>
  `${figure.name} ${figure.firstPassOk}/${figure.n}${figure.firstPassRate === null ? "" : ` = ${pct(figure.firstPassRate)}`}`;

function aggregateExplanation(level: string, input: SiblingInput, pooled: CohortCell, verdict: CellVerdict, labels: ReadonlyMap<string, CohortLabel> | undefined, rules: CohortRules, costBasis: CostBasis, timeBasis: TimeBasis): AggregateExplanation {
  const children = input.children.map((child) => childFigure(child, labels)).sort((a, b) => b.n - a.n);
  const rated = children.filter((child) => child.firstPassRate !== null);
  const byRate = [...rated].sort((a, b) => b.firstPassRate! - a.firstPassRate! || b.n - a.n);
  const best = byRate[0] ?? null;
  const worst = byRate[byRate.length - 1] ?? null;
  const largest = children[0] ?? null;
  const childSum = children.reduce((sum, child) => sum + child.n, 0);
  const weightedRate = pooled.n > 0 ? pooled.firstPassOk / pooled.n : null;
  const thin = children.filter((child) => child.n < rules.minN);
  const disagreement: string[] = [];
  const labelled = children.filter((child) => child.label !== null && child.label !== "unknown effort");
  const distinct = new Set(labelled.map((child) => child.label));
  if (distinct.size > 1) {
    disagreement.push(`Children disagree: ${labelled.map((child) => `${child.name} is ${child.label}`).join("; ")}. That is expected: they ran different task mixes${thin.length > 0 ? `, ${thin.map((child) => child.name).join(", ")} ${thin.length === 1 ? "has" : "have"} too few tasks (under ${rules.minN}) to be compared` : ""}, and time and cost, not only first pass, decide between comparable children.`);
  }
  if (largest && largest.label !== null && largest.label !== verdict.label && labelled.length > 0) {
    disagreement.push(`The ${level} is ${verdict.label} while its largest child ${largest.name} (n=${largest.n}) is ${largest.label}: the ${level} is judged on pooled counts against other ${level} rows, the child against its own slice.`);
  }
  if (best && worst && best !== worst && best.firstPassRate! - worst.firstPassRate! >= 0.25) {
    disagreement.push(`First-pass rates differ widely between children (${pct(worst.firstPassRate!)} to ${pct(best.firstPassRate!)}), so the pooled rate hides a real gap.`);
  }
  const lines = [
    input.own
      ? `Over ${children.length} ${children.length === 1 ? "child" : "children"}: the row's own task counts are used (n=${pooled.n}, first pass ${pooled.firstPassOk}/${pooled.n}), so a task that ran on several children counts once (time basis ${timeBasis}, cost basis ${costBasis}).`
      : `Pooled over ${children.length} ${children.length === 1 ? "child" : "children"}: counts are summed (n=${pooled.n}, first pass ${pooled.firstPassOk}/${pooled.n}); time and cost per task are n-weighted means of the children's figures (time basis ${timeBasis}, cost basis ${costBasis}).`,
    weightedRate === null ? "No tasks, so there is no average quality." : `Average quality weighted by n: ${pct(weightedRate)}.`,
    best && worst ? `Spread: best child ${figureText(best)}, worst child ${figureText(worst)}.` : "Spread: no child has tasks.",
    largest ? `Driven by: largest n ${figureText(largest)}${best && best !== largest ? `; best ${figureText(best)}` : ""}${worst && worst !== largest && worst !== best ? `; worst ${figureText(worst)}` : ""}.` : "No child drives it.",
    ...(childSum > pooled.n ? [`${childSum - pooled.n} tasks ran on more than one child, so the children's counts add up to more than the row's.`] : []),
    ...disagreement,
  ];
  return { level, children, weightedRate, best, worst, largest, disagreement, lines };
}

export interface SiblingVerdict extends CellVerdict {
  /** The cell the verdict judged: the row's own, or its children pooled by summed counts. */
  cell: CohortCell;
  exploratory: boolean;
  costBasis: CostBasis;
  timeBasis: TimeBasis;
}

/** The one Value mechanism: every row, leaf or parent, is judged by labelCohort against its siblings; a parent's cell is its children pooled, never averaged labels. */
export function labelSiblings(level: string, inputs: readonly SiblingInput[], rules: CohortRules, scope: CohortScope, childLabels?: ReadonlyMap<string, CohortLabel>): SiblingVerdict[] {
  const cells = inputs.map((input) => (input.own ? { ...input.own, name: input.name } : poolCells(input.id, input.name, input.children)));
  const verdict = labelCohort(cells, rules, scope);
  return verdict.cells.map((cell, index) => {
    const input = inputs[index];
    const pooled = input.children.length > 0;
    const reason = verdict.exploratory && cell.label !== "not enough data" ? `${cell.reason} Exploratory: fewer than two cells have enough tasks.` : cell.reason;
    return {
      ...cell,
      reason,
      cell: cells[index],
      exploratory: verdict.exploratory,
      costBasis: verdict.costBasis,
      timeBasis: verdict.timeBasis,
      explanation: pooled
        ? {
            ...cell.explanation,
            aggregate: aggregateExplanation(level, input, cells[index], cell, childLabels, rules, verdict.costBasis, verdict.timeBasis),
            wouldChange: `${cell.explanation.wouldChange} It also moves when children are added or their task mix shifts, because the pool is their sum.`,
          }
        : cell.explanation,
    };
  });
}

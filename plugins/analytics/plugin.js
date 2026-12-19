"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins/analytics/src/plugin.ts
var plugin_exports = {};
__export(plugin_exports, {
  adviceOutcome: () => adviceOutcome,
  default: () => plugin_default,
  runCompare: () => runCompare,
  runQuery: () => runQuery
});
module.exports = __toCommonJS(plugin_exports);

// packages/plugin-sdk/src/ioPrograms.ts
function* ioValue(request) {
  return yield request;
}
function defineProviderIo(source, io) {
  const exports = { ...source };
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (typeof value !== "function") continue;
    exports[key] = function(...args) {
      const result = value.apply(source, args);
      return result && typeof result.next === "function" ? io().run(result) : result;
    };
  }
  return exports;
}

// plugins/analytics/src/cohort/cohort.ts
function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function isUnknownEffort(key) {
  return key.dimension === "effort" && key.id === null;
}
function cellFromMetrics(id, metrics, effortUnknown = false) {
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
    ...effortUnknown ? { effortUnknown } : {}
  };
}
function wilson(successes, n, z) {
  if (n <= 0) return { lower: 0, upper: 1 };
  const k = Math.min(n, Math.max(0, successes));
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / denom;
  return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
}
function pct(value) {
  return `${Math.round(value * 100)}%`;
}
function sampleText(cell, interval) {
  if (!interval) return "n=0, no tasks";
  const k = Math.min(cell.n, Math.max(0, cell.firstPassOk));
  return `n=${cell.n}, first pass ${k}/${cell.n} = ${pct(k / cell.n)}, Wilson 95% ${pct(interval.lower)}-${pct(interval.upper)}`;
}
var EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];
function modelAndEffort(id) {
  const cut = id.lastIndexOf("/");
  const rank = EFFORT_ORDER.indexOf(id.slice(cut + 1).replace(/^effort:/, "").replace(/^.*=/, ""));
  return { model: id.slice(0, cut), rank: rank < 0 ? null : rank };
}
function minutesText(value) {
  return `${Math.round(value * 10) / 10} min`;
}
var fmt = (value) => `${Math.round(value * 100) / 100}`;
function tasksToSeparate(better, worse, z) {
  const rateA = better.firstPassOk / better.n;
  const rateB = worse.firstPassOk / worse.n;
  if (!(rateA > rateB)) return null;
  for (let m = Math.max(better.n, worse.n) + 1; m <= 2e3; m++) {
    if (wilson(Math.round(rateA * m), m, z).lower > wilson(Math.round(rateB * m), m, z).upper) return m;
  }
  return null;
}
function labelCohort(cells, rules, scope = { slice: "" }) {
  const intervals = new Map(cells.map((cell) => [cell.id, wilson(cell.firstPassOk, cell.n, rules.wilsonZ)]));
  const qualifying = cells.filter((cell) => !cell.effortUnknown && cell.n >= rules.minN);
  const exploratory = qualifying.length < 2;
  const pending = /* @__PURE__ */ new Map();
  const nameOf = (cell) => cell.name ?? cell.id;
  const failRateOf = (cell) => cell.n > 0 ? 1 - Math.min(cell.n, Math.max(0, cell.firstPassOk)) / cell.n : null;
  const set = (cell, label, advice, reason, why = reason, wouldChange = () => "") => {
    pending.set(cell.id, { label, advice, reason, why, wouldChange });
  };
  for (const cell of cells) {
    if (cell.effortUnknown) {
      set(cell, "unknown effort", "explore", "Effort was not reported, so this cell is not compared with named efforts.", void 0, () => "Becomes comparable once the host reports its effort.");
    } else if (cell.n < rules.minN) {
      set(cell, "not enough data", "explore", `Only ${cell.n} task${cell.n === 1 ? "" : "s"}; at least ${rules.minN} are needed to compare.`, void 0, () => `Needs ${rules.minN - cell.n} more task${rules.minN - cell.n === 1 ? "" : "s"} to be compared.`);
    }
  }
  let best = null;
  for (const cell of qualifying) {
    if (best === null || intervals.get(cell.id).lower > intervals.get(best.id).lower) best = cell;
  }
  const bestLower = best ? intervals.get(best.id).lower : 0;
  const candidates = [];
  const weak = [];
  for (const cell of qualifying) {
    const { upper } = intervals.get(cell.id);
    const failRate = failRateOf(cell);
    if (failRate >= rules.raiseFailRate) {
      weak.push({ cell, reason: `First pass fails ${pct(failRate)} of tasks`, byRate: true });
    } else if (upper < bestLower) {
      weak.push({ cell, reason: `First-pass success is clearly below the best cell (its interval ends at ${pct(upper)}, below the best lower bound ${pct(bestLower)}; intervals do not overlap)`, byRate: false });
    } else {
      candidates.push(cell);
    }
  }
  for (const { cell, reason, byRate } of weak) {
    const mine = modelAndEffort(cell.id);
    const lowerEffortPasses = mine.rank !== null && [...candidates].some((other) => {
      const theirs = modelAndEffort(other.id);
      return theirs.model === mine.model && theirs.rank !== null && theirs.rank < mine.rank;
    });
    const full = lowerEffortPasses ? `${reason}; a lower effort of this model is not under-powered, so use a stronger model, not more effort.` : `${reason}; raise effort or use a stronger model.`;
    set(cell, "under-powered", lowerEffortPasses ? "raise_model" : "raise_effort_or_model", full, `${full} Deciding axis: first-pass quality${byRate ? ` (fail rate ${pct(failRateOf(cell))} >= ${pct(rules.raiseFailRate)})` : ` against ${best ? nameOf(best) : "the best cell"}`}.`, () => {
      if (byRate) return `Leaves under-powered when the fail rate drops below ${pct(rules.raiseFailRate)} (now ${pct(failRateOf(cell))}) and the interval reaches the best lower bound ${pct(bestLower)}. More tasks at the current rate would not change it.`;
      let need = null;
      for (let k = cell.firstPassOk; k <= cell.n; k++) if (wilson(k, cell.n, rules.wilsonZ).upper >= bestLower) {
        need = k;
        break;
      }
      return `Leaves under-powered when its interval reaches the best lower bound ${pct(bestLower)}; at n=${cell.n} that needs about ${need ?? cell.n}/${cell.n} first passes (now ${cell.firstPassOk}). More tasks at the current rate only narrow the interval.`;
    });
  }
  const allHave = (pick) => candidates.length > 0 && candidates.every((cell) => pick(cell) !== null);
  const costBasis = allHave((cell) => cell.quotaPerTask) ? "quota" : candidates.some((cell) => cell.tokensPerTask !== null) ? "tokens" : "none";
  const costOf = (cell) => costBasis === "quota" ? cell.quotaPerTask : costBasis === "tokens" ? cell.tokensPerTask : null;
  const timeBasis = allHave((cell) => cell.wallMinutesPerTask ?? null) ? "wall" : allHave((cell) => cell.minutesPerTask) ? "model" : "none";
  const timeOf = (cell) => timeBasis === "wall" ? cell.wallMinutesPerTask ?? null : timeBasis === "model" ? cell.minutesPerTask : null;
  for (const cell of candidates) {
    const cost = costOf(cell);
    const minutes = timeOf(cell);
    let reason = null;
    let why = "";
    let advice = "try_cheaper";
    let rival = null;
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
    const wouldChange = () => {
      if (reason && rival) {
        const byTime = advice === "try_faster";
        const gap = byTime ? 1 - timeOf(rival) / minutes : 1 - costOf(rival) / cost;
        return `Stops being overkill if ${nameOf(rival)}'s ${byTime ? "time" : "cost"} gap drops below ${pct(byTime ? rules.timeMargin : rules.costMargin)} (now ${pct(gap)}), or if ${nameOf(rival)} loses the quality gate (its interval would have to fall wholly below the best lower bound ${pct(bestLower)}).`;
      }
      const parts = [`Becomes overkill if a rival that passes the quality gate is more than ${pct(rules.timeMargin)} faster (best now ${pct(fasterGap)}) or similar in time and more than ${pct(rules.costMargin)} cheaper (best now ${pct(cheaperGap)}).`];
      if (best && best !== cell) {
        const m = tasksToSeparate(best, cell, rules.wilsonZ);
        if (m !== null && intervals.get(cell.id).upper >= bestLower) parts.push(`If both keep their current first-pass rates, the intervals separate (cell turns under-powered) at about ${m} tasks per cell.`);
      }
      return parts.join(" ");
    };
    if (reason) {
      set(cell, "overkill", advice, reason, why, wouldChange);
    } else {
      const noData = cost === null && minutes === null;
      const text = noData ? "No time or cost data to compare; passes the first-pass quality gate." : exploratory ? "Only cell with enough tasks; more data is needed to compare." : "No comparably reliable cell is clearly faster, or similar in time and cheaper.";
      const detail = noData || exploratory ? text : `${text} Closest rival: faster by ${pct(fasterGap)} (margin ${pct(rules.timeMargin)}), cheaper by ${pct(cheaperGap)} at similar time (margin ${pct(rules.costMargin)}).`;
      set(cell, "optimal", exploratory ? "explore" : "keep", text, detail, wouldChange);
    }
  }
  const verdicts = cells.map((cell) => {
    const p = pending.get(cell.id);
    const interval = cell.n > 0 ? intervals.get(cell.id) : null;
    const cost = costOf(cell);
    const minutes = timeOf(cell);
    const k = Math.min(cell.n, Math.max(0, cell.firstPassOk));
    const rivals = candidates.filter((other) => other !== cell);
    const differs = [
      scope.note ?? "Cells in other slices (other roles, workspaces, teams, kinds or rows) are compared only inside their own slice, so the same model and effort can get another label there."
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
        scope: { slice: scope.slice, ...scope.note ? { note: scope.note } : {}, comparedWith: cells.filter((other) => other !== cell).map(nameOf) },
        data: {
          n: cell.n,
          firstPassOk: k,
          firstPassRate: cell.n > 0 ? k / cell.n : null,
          wilsonLow: interval?.lower ?? null,
          wilsonHigh: interval?.upper ?? null,
          time: minutes !== null && timeBasis !== "none" ? { perTask: minutes, basis: timeBasis } : null,
          cost: cost !== null && costBasis !== "none" ? { perTask: cost, basis: costBasis } : null,
          margins: { time: rules.timeMargin, cost: rules.costMargin, raiseFailRate: rules.raiseFailRate }
        },
        why: p.why,
        differsFromNeighbour: differs,
        wouldChange: p.wouldChange({ costOf, timeOf }) || "Nothing pending: the label follows from the data above."
      }
    };
  });
  return { cells: verdicts, exploratory, costBasis, timeBasis, bestId: best?.id ?? null };
}
function poolCells(id, name, children) {
  const known = children.filter((child) => !child.effortUnknown);
  const used = known.length > 0 ? known : children;
  const withTasks = used.filter((child) => child.n > 0);
  const n = used.reduce((sum, child) => sum + child.n, 0);
  const weighted = (pick) => {
    if (withTasks.length === 0) return null;
    let total = 0;
    for (const child of withTasks) {
      const value = pick(child);
      if (value === null || value === void 0) return null;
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
    ...known.length === 0 ? { effortUnknown: true } : {}
  };
}
function childFigure(child, labels) {
  const k = Math.min(child.n, Math.max(0, child.firstPassOk));
  return { name: child.name ?? child.id, n: child.n, firstPassOk: k, firstPassRate: child.n > 0 ? k / child.n : null, label: labels?.get(child.id) ?? null };
}
var figureText = (figure) => `${figure.name} ${figure.firstPassOk}/${figure.n}${figure.firstPassRate === null ? "" : ` = ${pct(figure.firstPassRate)}`}`;
function aggregateExplanation(level, input, pooled, verdict, labels, rules, costBasis, timeBasis) {
  const children = input.children.map((child) => childFigure(child, labels)).sort((a, b) => b.n - a.n);
  const rated = children.filter((child) => child.firstPassRate !== null);
  const byRate = [...rated].sort((a, b) => b.firstPassRate - a.firstPassRate || b.n - a.n);
  const best = byRate[0] ?? null;
  const worst = byRate[byRate.length - 1] ?? null;
  const largest = children[0] ?? null;
  const childSum = children.reduce((sum, child) => sum + child.n, 0);
  const weightedRate = pooled.n > 0 ? pooled.firstPassOk / pooled.n : null;
  const thin = children.filter((child) => child.n < rules.minN);
  const disagreement = [];
  const labelled = children.filter((child) => child.label !== null && child.label !== "unknown effort");
  const distinct = new Set(labelled.map((child) => child.label));
  if (distinct.size > 1) {
    disagreement.push(`Children disagree: ${labelled.map((child) => `${child.name} is ${child.label}`).join("; ")}. That is expected: they ran different task mixes${thin.length > 0 ? `, ${thin.map((child) => child.name).join(", ")} ${thin.length === 1 ? "has" : "have"} too few tasks (under ${rules.minN}) to be compared` : ""}, and time and cost, not only first pass, decide between comparable children.`);
  }
  if (largest && largest.label !== null && largest.label !== verdict.label && labelled.length > 0) {
    disagreement.push(`The ${level} is ${verdict.label} while its largest child ${largest.name} (n=${largest.n}) is ${largest.label}: the ${level} is judged on pooled counts against other ${level} rows, the child against its own slice.`);
  }
  if (best && worst && best !== worst && best.firstPassRate - worst.firstPassRate >= 0.25) {
    disagreement.push(`First-pass rates differ widely between children (${pct(worst.firstPassRate)} to ${pct(best.firstPassRate)}), so the pooled rate hides a real gap.`);
  }
  const lines = [
    input.own ? `Over ${children.length} ${children.length === 1 ? "child" : "children"}: the row's own task counts are used (n=${pooled.n}, first pass ${pooled.firstPassOk}/${pooled.n}), so a task that ran on several children counts once (time basis ${timeBasis}, cost basis ${costBasis}).` : `Pooled over ${children.length} ${children.length === 1 ? "child" : "children"}: counts are summed (n=${pooled.n}, first pass ${pooled.firstPassOk}/${pooled.n}); time and cost per task are n-weighted means of the children's figures (time basis ${timeBasis}, cost basis ${costBasis}).`,
    weightedRate === null ? "No tasks, so there is no average quality." : `Average quality weighted by n: ${pct(weightedRate)}.`,
    best && worst ? `Spread: best child ${figureText(best)}, worst child ${figureText(worst)}.` : "Spread: no child has tasks.",
    largest ? `Driven by: largest n ${figureText(largest)}${best && best !== largest ? `; best ${figureText(best)}` : ""}${worst && worst !== largest && worst !== best ? `; worst ${figureText(worst)}` : ""}.` : "No child drives it.",
    ...childSum > pooled.n ? [`${childSum - pooled.n} tasks ran on more than one child, so the children's counts add up to more than the row's.`] : [],
    ...disagreement
  ];
  return { level, children, weightedRate, best, worst, largest, disagreement, lines };
}
function labelSiblings(level, inputs, rules, scope, childLabels) {
  const cells = inputs.map((input) => input.own ? { ...input.own, name: input.name } : poolCells(input.id, input.name, input.children));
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
      explanation: pooled ? {
        ...cell.explanation,
        aggregate: aggregateExplanation(level, input, cells[index], cell, childLabels, rules, verdict.costBasis, verdict.timeBasis),
        wouldChange: `${cell.explanation.wouldChange} It also moves when children are added or their task mix shifts, because the pool is their sum.`
      } : cell.explanation
    };
  });
}

// plugins/analytics/src/cohort/rules.ts
var RULES = {
  minN: 3,
  wilsonZ: 1.96,
  raiseFailRate: 0.4,
  timeMargin: 0.25,
  costMargin: 0.25
};

// plugins/analytics/src/cohort/tree.ts
var MIXED_ROLES = "This slice mixes roles (no single role is filtered), so cells are compared across roles and can differ from the same cells in a role-filtered view.";
var levelName = (dimension) => dimension.replace(/_/g, " ");
function leafCells(nodes, path, relative) {
  return nodes.flatMap((node) => {
    const id = `${path}/${node.key}`;
    const name = relative ? `${relative} / ${node.label}` : node.label;
    if (node.children.length > 0) return leafCells(node.children, id, name);
    return node.metrics ? [{ ...cellFromMetrics(id, node.metrics, node.effortUnknown), name }] : [];
  });
}
function labelLevel(nodes, path, parent, inRole, ctx) {
  const rows = nodes.flatMap((node) => {
    const id = `${path}/${node.key}`;
    labelLevel(node.children, id, node, inRole || node.dimension === "role", ctx);
    const children = leafCells(node.children, id, "");
    const own = node.metrics ? { ...cellFromMetrics(id, node.metrics, node.effortUnknown), name: node.label } : null;
    return children.length > 0 || own ? [{ node, input: { id, name: node.label, children, own } }] : [];
  });
  if (rows.length === 0) return;
  const level = levelName(rows[0].node.dimension);
  const mixesRoles = !ctx.pinnedRole && !inRole && rows[0].node.dimension !== "role";
  const within = parent ? `${levelName(parent.dimension)} ${parent.label}: ${level} rows inside this row only` : `every ${level} row in ${ctx.where || "the filtered table"}`;
  const scope = {
    slice: parent && ctx.where ? `${ctx.where} / ${within}` : within,
    ...mixesRoles ? { note: MIXED_ROLES } : {}
  };
  const verdicts = labelSiblings(level, rows.map((row) => row.input), RULES, scope, ctx.labels);
  verdicts.forEach((verdict, index) => {
    ctx.verdicts.set(rows[index].node, verdict);
    ctx.labels.set(verdict.id, verdict.label);
  });
}
function labelValueTree(nodes, roles, where = "") {
  const ctx = { pinnedRole: roles.length === 1, where, verdicts: /* @__PURE__ */ new Map(), labels: /* @__PURE__ */ new Map() };
  labelLevel(nodes, "", null, false, ctx);
  return ctx.verdicts;
}

// plugins/analytics/src/cohort/verb.ts
var MAX_QUERIES = 60;
var NONE = "none";
var SWITCHES = /* @__PURE__ */ new Set(["json"]);
var USAGE = "usage: cohorts --from YYYY-MM-DD --to YYYY-MM-DD [--tz Z] [--role R] [--workspace W] [--team T] [--json]";
function parseCohortArgs(args) {
  const flags = /* @__PURE__ */ new Map();
  for (let i = 0; i < args.length; ) {
    const flag = args[i];
    if (!flag.startsWith("--")) return { error: `${USAGE} (bad argument: ${flag})` };
    const name = flag.slice(2);
    if (SWITCHES.has(name)) {
      i += 1;
      continue;
    }
    const value = args[i + 1];
    if (value === void 0 || value.startsWith("--")) return { error: `${USAGE} (bad argument: ${flag})` };
    flags.set(name, value);
    i += 2;
  }
  const unknown = [...flags.keys()].find((key) => !["from", "to", "tz", "role", "workspace", "team"].includes(key));
  if (unknown) return { error: `unknown flag --${unknown}` };
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const from = flags.get("from");
  const to = flags.get("to");
  if (!from || !to || !day.test(from) || !day.test(to)) return { error: "--from and --to are required, as YYYY-MM-DD" };
  const narrow = {};
  for (const key of ["role", "workspace", "team"]) {
    const value = flags.get(key);
    if (value !== void 0) narrow[key] = value === NONE ? null : value;
  }
  return { window: { from, to, tz: flags.get("tz") ?? "UTC" }, narrow };
}
function metricsOf(group) {
  const metrics = group.task_metrics;
  return metrics && typeof metrics.tasks === "number" ? metrics : null;
}
function nodeOf(group, at) {
  const { dimension, id } = group.key;
  const here = {
    provider: group.key.provider ?? (dimension === "provider" ? id : at.provider),
    model: group.key.model ?? (dimension === "model" ? id : at.model),
    effort: dimension === "effort" ? id : at.effort
  };
  return {
    ref: here,
    key: `${dimension}|${group.key.provider ?? ""}|=${id ?? ""}`,
    label: group.label ?? id ?? "?",
    dimension,
    metrics: metricsOf(group),
    effortUnknown: isUnknownEffort(group.key),
    children: (group.children ?? []).map((child) => nodeOf(child, here))
  };
}
var leavesOf = (node) => node.children.length > 0 ? node.children.flatMap(leavesOf) : node.metrics ? [node] : [];
var rowsOf = (nodes) => nodes.flatMap((node) => [node, ...rowsOf(node.children)]);
var worthComparing = (group) => leavesOf(nodeOf(group, { provider: null, model: null, effort: null })).length >= 2;
function aggregatesOf(rows, verdicts) {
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
      explanation: verdict.explanation
    }];
  });
}
function* cohortsVerb(args, ask) {
  const parsed = parseCohortArgs(args);
  if ("error" in parsed) return JSON.stringify({ error: parsed.error });
  const { window, narrow } = parsed;
  let queries = 0;
  let truncated = false;
  const cohorts = [];
  function* groups(groupBy, filters) {
    if (queries >= MAX_QUERIES) {
      truncated = true;
      return null;
    }
    queries += 1;
    const answer = yield* ask({
      range: window,
      bucket: "day",
      filters,
      group_by: groupBy,
      scope: { kind: "machine", includes_mesh_peers: false }
    });
    return "error" in answer ? answer : answer.groups;
  }
  const failed = (value) => !!value && !Array.isArray(value);
  const sentinel = (id) => [id];
  const fixed = (key) => key in narrow ? sentinel(narrow[key] ?? null) : void 0;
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
          const top = verdicts.get(roots.find((root) => verdicts.has(root)));
          cohorts.push({
            role: role.key.id,
            workspace: workspace.key.id,
            team: team.key.id,
            kind: kind.key.id,
            exploratory: top.exploratory,
            time_basis: top.timeBasis,
            aggregates: aggregatesOf(rowsOf(roots), verdicts),
            cells: leaves.map((leaf) => {
              const verdict = verdicts.get(leaf);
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
                explanation: verdict.explanation
              };
            })
          });
        }
      }
    }
  }
  return JSON.stringify({ rules: RULES, window, truncated, queries, cohorts });
}

// plugins/analytics/src/plugin.ts
var ADVISOR_SCHEDULE = "model-choice-review";
function isSnapshot(value) {
  const candidate = value;
  return typeof candidate.scope === "object" && typeof candidate.recording === "object" && typeof candidate.tokens === "object";
}
function isCompareSnapshot(value) {
  const candidate = value;
  return Array.isArray(candidate.task_cards) && Array.isArray(candidate.cell_summaries);
}
function refusalMessage(answer) {
  const refusal = answer;
  if (typeof refusal.error !== "string") return null;
  return typeof refusal.message === "string" ? refusal.message : refusal.error;
}
function runQuery(query, analytics) {
  if (!analytics) return { kind: "unavailable" };
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { kind: "refused", message: "query must be an object" };
  }
  const answer = analytics.query(query);
  if (!answer || typeof answer !== "object") return { kind: "unavailable" };
  const message = refusalMessage(answer);
  if (message) return { kind: "refused", message };
  return isSnapshot(answer) ? { kind: "snapshot", snapshot: answer } : { kind: "unavailable" };
}
function runCompare(query, port) {
  if (!port) return { kind: "unavailable" };
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { kind: "refused", message: "query must be an object" };
  }
  const answer = port.compare(query);
  if (!answer || typeof answer !== "object") return { kind: "unavailable" };
  const message = refusalMessage(answer);
  if (message) return { kind: "refused", message };
  return isCompareSnapshot(answer) ? { kind: "compare", snapshot: answer } : { kind: "unavailable" };
}
function jevSplit() {
  try {
    return JSON.parse(host.settingsJson())?.use_jev === true;
  } catch {
    return false;
  }
}
function adviceOutcome(answer, method) {
  if (!answer || typeof answer !== "object") return { kind: "unavailable" };
  const message = refusalMessage(answer);
  if (message) return { kind: "refused", message };
  const reply = answer;
  if (method === "adviceRuns") {
    return Array.isArray(reply.runs) ? { kind: "runs", runs: reply.runs } : { kind: "unavailable" };
  }
  return typeof reply.run_id === "string" ? { kind: "started", run_id: reply.run_id } : { kind: "unavailable" };
}
function* viewCall(method, args) {
  if (method === "adviceRuns" || method === "adviceRun") {
    const op = method === "adviceRuns" ? "scheduleRuns" : "scheduleTrigger";
    return adviceOutcome(yield* ioValue({ op, schedule: ADVISOR_SCHEDULE }), method);
  }
  const query = args?.query;
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { kind: "refused", message: "query must be an object" };
  }
  if (method === "query") {
    const answer = yield* ioValue({ op: "analyticsQuery", query: { ...query, jev_split: jevSplit() } });
    return runQuery(query, { query: () => answer });
  }
  if (method === "compare") {
    const answer = yield* ioValue({ op: "analyticsCompare", query });
    return runCompare(query, { compare: () => answer });
  }
  return { kind: "refused", message: `unknown method: ${method}` };
}
var askSnapshot = function* (query) {
  const answer = yield* ioValue({ op: "analyticsQuery", query: { ...query, jev_split: jevSplit() } });
  const result = runQuery(query, { query: () => answer });
  if (result.kind === "snapshot") return { groups: result.snapshot.tokens.groups };
  return { error: result.kind === "refused" ? result.message : "analytics unavailable" };
};
function* onAgentCommand(ctx) {
  if (ctx.verb !== "cohorts") return { error: `unknown verb: ${ctx.verb}` };
  const out = yield* cohortsVerb(ctx.args, askSnapshot);
  const parsed = JSON.parse(out);
  return typeof parsed.error === "string" ? { error: parsed.error } : { result: out };
}
var plugin = {
  viewCall,
  onAgentCommand
};
var plugin_default = defineProviderIo(plugin, () => host.io);

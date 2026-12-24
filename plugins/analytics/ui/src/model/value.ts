import type { CohortLabel, VerdictExplanation } from "../../../src/cohort/cohort";
import { labelValueTree, type ValueNode } from "../../../src/cohort/tree";
import type { BreakdownRow } from "./breakdown";

function nodeOf(row: BreakdownRow): ValueNode<BreakdownRow> {
  return {
    ref: row,
    key: row.id,
    label: row.label,
    dimension: row.dimension,
    metrics: row.taskMetrics,
    effortUnknown: row.effortUnknown,
    children: row.children.map(nodeOf),
  };
}

/** Every row with task metrics, at every depth, gets its verdict from the shared sibling mechanism. */
export function labelValueRows(rows: BreakdownRow[], roles: readonly (string | null)[]): void {
  for (const [node, verdict] of labelValueTree(rows.map(nodeOf), roles)) {
    node.ref.valueLabel = verdict.label;
    node.ref.valueReason = verdict.reason;
    node.ref.valueExplanation = verdict.explanation;
  }
}

/** Names how rows are compared, for the Breakdown note. */
export function valueSliceNote(roles: readonly (string | null)[]): string {
  const base = "Value compares each row with the other rows under the same parent (top-level rows with each other); a parent row is judged on its children's pooled counts.";
  return roles.length !== 1 ? `${base} Without a single role filtered, rows can mix roles; each verdict says so.` : base;
}

const pctText = (value: number): string => `${Math.round(value * 100)}%`;
const num = (value: number): string => `${Math.round(value * 100) / 100}`;

/** Labelled lines of one verdict explanation, shared by every UI surface. */
export function explanationFacts(explanation: VerdictExplanation): Array<{ key: string; label: string; lines: string[] }> {
  const { scope, data } = explanation;
  const compared = scope.comparedWith.length > 0 ? `compared with ${scope.comparedWith.join(", ")}` : "no other cell in this slice";
  const sample =
    data.firstPassRate === null
      ? `n=${data.n}, no tasks`
      : `n=${data.n}; first pass ${data.firstPassOk}/${data.n} = ${pctText(data.firstPassRate)}; Wilson 95% ${pctText(data.wilsonLow!)}-${pctText(data.wilsonHigh!)}`;
  const time = data.time ? `time ${num(data.time.perTask)} min per task (${data.time.basis})` : "time not compared";
  const cost = data.cost ? `cost ${num(data.cost.perTask)} per task (${data.cost.basis})` : "cost not compared";
  const { margins } = data;
  return [
    { key: "scope", label: "Scope", lines: [`${scope.slice}; ${compared}.`, ...(scope.note ? [scope.note] : [])] },
    {
      key: "data",
      label: "Data",
      lines: [sample, `${time}; ${cost}`, `Margins: time ${pctText(margins.time)}, cost ${pctText(margins.cost)}, raise at fail rate ${pctText(margins.raiseFailRate)}.`],
    },
    { key: "why", label: "Why", lines: [explanation.why] },
    ...(explanation.aggregate ? [{ key: "children", label: `What the ${explanation.aggregate.level} is made of`, lines: explanation.aggregate.lines }] : []),
    { key: "differs", label: "Why a neighbour can differ", lines: explanation.differsFromNeighbour },
    { key: "change", label: "What would change it", lines: [explanation.wouldChange] },
  ];
}

const LABEL_ORDER: Record<CohortLabel, number> = {
  optimal: 3,
  overkill: 2,
  "under-powered": 1,
  "not enough data": 0,
  "unknown effort": 0,
};

/** Sort key: best label highest; unlabelled rows lowest. */
export function valueLabelRank(label: CohortLabel | null): number {
  return label === null ? Number.NEGATIVE_INFINITY : LABEL_ORDER[label];
}

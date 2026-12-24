import type { CohortLabel, VerdictExplanation } from "../../../src/cohort/cohort";
import { labelValueTree, type ValueNode } from "../../../src/cohort/tree";
import { msg, t } from "@codeterm/chat-core";
import type { BreakdownRow } from "./breakdown";

const COHORT_LABEL_TEXT: Record<CohortLabel, string> = {
  optimal: msg("optimal"),
  overkill: msg("overkill"),
  "under-powered": msg("under-powered"),
  "not enough data": msg("not enough data"),
  "unknown effort": msg("unknown effort"),
};

export function cohortLabelText(label: CohortLabel): string {
  return t(COHORT_LABEL_TEXT[label]);
}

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
  const base = t("Value compares each row with the other rows under the same parent (top-level rows with each other); a parent row is judged on its children's pooled counts.");
  return roles.length !== 1
    ? `${base} ${t("Without a single role filtered, rows can mix roles; each verdict says so.")}`
    : base;
}

const pctText = (value: number): string => `${Math.round(value * 100)}%`;
const num = (value: number): string => `${Math.round(value * 100) / 100}`;

/** Labelled lines of one verdict explanation, shared by every UI surface. */
export function explanationFacts(explanation: VerdictExplanation): Array<{ key: string; label: string; lines: string[] }> {
  const { scope, data } = explanation;
  const compared = scope.comparedWith.length > 0
    ? t("compared with {cells}", { cells: scope.comparedWith.join(", ") })
    : t("no other cell in this slice");
  const sample =
    data.firstPassRate === null
      ? t("n={n}, no tasks", { n: data.n })
      : t("n={n}; first pass {ok}/{n} = {rate}; Wilson 95% {low}-{high}", {
        n: data.n,
        ok: data.firstPassOk,
        rate: pctText(data.firstPassRate),
        low: pctText(data.wilsonLow!),
        high: pctText(data.wilsonHigh!),
      });
  const time = data.time
    ? t("time {value} min per task ({basis})", { value: num(data.time.perTask), basis: data.time.basis })
    : t("time not compared");
  const cost = data.cost
    ? t("cost {value} per task ({basis})", { value: num(data.cost.perTask), basis: data.cost.basis })
    : t("cost not compared");
  const { margins } = data;
  return [
    { key: "scope", label: t("Scope"), lines: [`${scope.slice}; ${compared}.`, ...(scope.note ? [scope.note] : [])] },
    {
      key: "data",
      label: t("Data"),
      lines: [
        sample,
        `${time}; ${cost}`,
        t("Margins: time {time}, cost {cost}, raise at fail rate {rate}.", {
          time: pctText(margins.time),
          cost: pctText(margins.cost),
          rate: pctText(margins.raiseFailRate),
        }),
      ],
    },
    { key: "why", label: t("Why"), lines: [explanation.why] },
    ...(explanation.aggregate ? [{ key: "children", label: t("What the {level} is made of", { level: explanation.aggregate.level }), lines: explanation.aggregate.lines }] : []),
    { key: "differs", label: t("Why a neighbour can differ"), lines: explanation.differsFromNeighbour },
    { key: "change", label: t("What would change it"), lines: [explanation.wouldChange] },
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

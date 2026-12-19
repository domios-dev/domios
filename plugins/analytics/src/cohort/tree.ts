import { cellFromMetrics, labelSiblings, type CohortCell, type CohortLabel, type CohortScope, type MetricsLike, type SiblingVerdict } from "./cohort";
import { RULES } from "./rules";

/** One row of any breakdown tree, whatever it is grouped by. `ref` carries the caller's own row back. */
export interface ValueNode<T> {
  ref: T;
  /** Unique among siblings; joined into the path id the effort-order rule reads. */
  key: string;
  label: string;
  dimension: string;
  metrics: MetricsLike | null;
  effortUnknown: boolean;
  children: ValueNode<T>[];
}

const MIXED_ROLES =
  "This slice mixes roles (no single role is filtered), so cells are compared across roles and can differ from the same cells in a role-filtered view.";

const levelName = (dimension: string): string => dimension.replace(/_/g, " ");

interface Context {
  pinnedRole: boolean;
  /** Where the whole tree sits, e.g. the filters that selected it. */
  where: string;
  verdicts: Map<unknown, SiblingVerdict>;
  labels: Map<string, CohortLabel>;
}

/** Cells of every descendant leaf that carries task metrics, named relative to the row they roll up into. */
function leafCells<T>(nodes: readonly ValueNode<T>[], path: string, relative: string): CohortCell[] {
  return nodes.flatMap((node) => {
    const id = `${path}/${node.key}`;
    const name = relative ? `${relative} / ${node.label}` : node.label;
    if (node.children.length > 0) return leafCells(node.children, id, name);
    return node.metrics ? [{ ...cellFromMetrics(id, node.metrics, node.effortUnknown), name }] : [];
  });
}

function labelLevel<T>(nodes: readonly ValueNode<T>[], path: string, parent: ValueNode<T> | null, inRole: boolean, ctx: Context): void {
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
  const scope: CohortScope = {
    slice: parent && ctx.where ? `${ctx.where} / ${within}` : within,
    ...(mixesRoles ? { note: MIXED_ROLES } : {}),
  };
  const verdicts = labelSiblings(level, rows.map((row) => row.input), RULES, scope, ctx.labels);
  verdicts.forEach((verdict, index) => {
    ctx.verdicts.set(rows[index].node, verdict);
    ctx.labels.set(verdict.id, verdict.label);
  });
}

/**
 * One recursive pass for every group-by and depth: each row is compared with the rows sharing its parent
 * (top-level rows with each other). Leaves use their own metrics, parents the pooled counts of their leaves.
 */
export function labelValueTree<T>(nodes: readonly ValueNode<T>[], roles: readonly (string | null)[], where = ""): Map<ValueNode<T>, SiblingVerdict> {
  const ctx: Context = { pinnedRole: roles.length === 1, where, verdicts: new Map(), labels: new Map() };
  labelLevel(nodes, "", null, false, ctx);
  return ctx.verdicts as Map<ValueNode<T>, SiblingVerdict>;
}

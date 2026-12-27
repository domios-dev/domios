import { blueprintProjectionView } from "../../lib/blueprintProjectionView";
import type { BlueprintProjection, BlueprintIrNode, BlueprintJournalNode } from "../../lib/blueprintApi";
import { type BlueprintOwner, type BlueprintSnapshot } from "./types";
import { t } from "../../i18n";

export interface PipelineViewNode {
  key: string;
  definition?: BlueprintIrNode;
  journal?: BlueprintJournalNode;
  callPath?: readonly string[];
  kind: "trigger" | "step" | "result";
  title: string;
  capability?: string;
  sourceState?: string | null;
  state: string;
  current: boolean;
  summary: string;
  lastEventAtMs: number | null;
  resultSummary: string | null;
  reason?: string | null;
  outcome: string | null;
  targetSummary: string | null;
}

export interface PipelineViewEdge {
  from: string;
  to: string;
  label: string | null;
}

export interface PipelineView extends BlueprintProjection {
  triggerRuntime?: import("./blueprint/triggerModel").BlueprintTriggerRuntime | null;
  retained?: import("./blueprint/runEvidence").RetainedRun;
  runId?: string | null;
  closed?: boolean;
  note?: string | null;
  heldReason?: string | null;
  deletesAt?: number | null;
  runs?: readonly { id: string; at: number; state: string; pipeline: PipelineView }[];
  id: string;
  name: string;
  owner: BlueprintOwner;
  state: string;
  nodes: readonly PipelineViewNode[];
  edges: readonly PipelineViewEdge[];
}

function normalizedOwner(owner: BlueprintOwner | undefined): BlueprintOwner {
  return owner ?? { kind: "tab", tab_id: null, team_id: null };
}

function currentStepIndex(blueprint: BlueprintSnapshot): number | null {
  const steps = blueprint.steps ?? [];
  if (blueprint.current_step !== null && blueprint.current_step !== undefined) {
    return steps.some((step) => step.index === blueprint.current_step) ? blueprint.current_step : null;
  }
  return null;
}

function targetSummary(blueprint: BlueprintSnapshot): string {
  const target = blueprint.result?.target;
  if (!target) return t("Target unavailable");
  return target.id ? `${target.kind} · ${target.id}` : target.kind;
}

function sourceSummary(step: NonNullable<BlueprintSnapshot["steps"]>[number]): string {
  const source = step.source;
  if (step.kind === "http" && source && "url" in source && source.url) {
    return t("{url} · expected {status}", { url: source.url, status: source.expected_status ?? "2xx" });
  }
  if (step.kind !== "github" || !source || !("resource" in source)) return step.name;
  const scope = source.repo ?? source.org ?? "GitHub";
  return source.resource === "runners"
    ? t("{scope} · runners · {label}", { scope, label: source.label ?? t("all labels") })
    : `${scope} · ${source.resource} ${source.id}`;
}

export function pipelineModel(blueprint: BlueprintSnapshot): PipelineView {
  const trigger = blueprint.trigger;
  const steps = blueprint.steps ?? [];
  const current = currentStepIndex(blueprint);
  const nodes: PipelineViewNode[] = [
    {
      key: "trigger",
      kind: "trigger",
      title: t("Trigger"),
      state: blueprint.state,
      current: false,
      summary: trigger?.summary ?? t("Trigger details unavailable"),
      lastEventAtMs: blueprint.last_event_at_ms ?? null,
      resultSummary: null,
      outcome: null,
      targetSummary: null,
    },
    ...steps.map((step) => ({
      key: `step-${step.index}`,
      kind: "step" as const,
      capability: step.kind,
      sourceState: step.source_state,
      title: step.title || step.name,
      state: step.state,
      current: current === step.index,
      summary: sourceSummary(step),
      lastEventAtMs: step.ended_at_ms ?? step.started_at_ms ?? blueprint.last_event_at_ms ?? null,
      resultSummary: step.result_summary ?? step.reason ?? null,
      reason: step.reason,
      outcome: step.outcome ?? null,
      targetSummary: null,
    })),
    {
      key: "result",
      kind: "result",
      title: t("Result"),
      state: blueprint.result?.state ?? "waiting",
      current: false,
      summary: blueprint.result?.reason ?? "",
      lastEventAtMs: blueprint.last_event_at_ms ?? null,
      resultSummary: null,
      outcome: null,
      targetSummary: targetSummary(blueprint),
    },
  ];
  const edges = nodes.slice(0, -1).map((node, index) => ({
    from: node.key,
    to: nodes[index + 1].key,
    label: node.kind === "step" ? node.outcome : null,
  }));
  return {
    runs: blueprint.runs?.filter((run) => run.id !== null).map((run) => ({
      id: run.id!, at: run.started_at_ms ?? 0, state: run.state,
      pipeline: pipelineModel({ ...blueprint, runs: undefined, run_id: run.id,
        state: run.state === "completed" ? "idle" : run.state, current_step: run.current_step,
        last_event_at_ms: run.last_event_at_ms, steps: run.steps, result: run.result,
        call_graph: run.call_graph, expanded_calls: run.expanded_calls, plugin_nodes: run.plugin_nodes, nested_run: run.nested_run,
        historical_graph_available: run.historical_graph_available, graph_definition_version: run.graph_definition_version }),
    })),
    ...blueprintProjectionView(blueprint),
    runId: blueprint.run_id,
    id: blueprint.id,
    name: blueprint.name ?? blueprint.id,
    note: blueprint.note,
    heldReason: blueprint.held_reason,
    deletesAt: blueprint.deletes_at,
    owner: normalizedOwner(blueprint.owner),
    state: blueprint.state,
    nodes,
    edges,
  };
}

import type { AutomationAttachment, AutomationGraph, BlueprintSnapshot } from "../Automation/types";

export interface TabBlueprint { blueprint: BlueprintSnapshot; workspaceId: string }

export function tabBlueprints(graphs: readonly { graph: AutomationGraph | null; attachment: AutomationAttachment }[], tabId: string): TabBlueprint[] {
  return graphs.flatMap((graph) => (graph.graph?.blueprints ?? [])
    .filter((blueprint) => blueprint.owner?.tab_id === tabId)
    .map((blueprint) => ({ blueprint, workspaceId: graph.attachment.workspace_id })));
}

/** A graph read or loading change that keeps every owned Blueprint is no change for the chat. */
export function sameTabBlueprints(left: readonly TabBlueprint[], right: readonly TabBlueprint[]): boolean {
  return left.length === right.length
    && left.every((entry, index) => entry.blueprint === right[index].blueprint && entry.workspaceId === right[index].workspaceId);
}

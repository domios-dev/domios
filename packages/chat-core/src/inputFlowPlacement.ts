import type { NormalizedChatMessage } from "./types";

export function storedTwinId(row: NormalizedChatMessage): string | undefined {
  return row.type === "user" && row.runtimeSourceItemId && row.runtimeSourceItemId !== row.id
    ? row.runtimeSourceItemId : undefined;
}

const flowKey = (row: NormalizedChatMessage) => JSON.stringify([row.sourceSessionId, row.inheritedFromSessionId, row.toolFlowId]);

export function retainInputPlacement<T extends NormalizedChatMessage>(previous: T, incoming: T): T {
  return previous.type === "user" && incoming.type === "user" && previous.inputMidTurn != null && incoming.inputMidTurn == null
    && (incoming.toolFlowId == null || incoming.toolFlowId === previous.toolFlowId)
    ? { ...incoming, inputMidTurn: previous.inputMidTurn, inputAfterId: previous.inputAfterId,
      toolFlowId: incoming.toolFlowId ?? previous.toolFlowId } : incoming;
}

export function inputFlowPlacement(rows: readonly NormalizedChatMessage[], held: ReadonlySet<string>, slots: ReadonlyMap<string, number>) {
  const flows = new Map<string, { first: number; end: number }>();
  rows.forEach((row, slot) => {
    if (!held.has(row.id) || !row.toolFlowId) return;
    const key = flowKey(row), flow = flows.get(key);
    if (flow) flow.end = slot + 1;
    else flows.set(key, { first: slot, end: slot + 1 });
  });
  return (row: NormalizedChatMessage): number | undefined => {
    if (row.type !== "user" || row.inputMidTurn == null || !row.toolFlowId) return undefined;
    const flow = flows.get(flowKey(row));
    if (!flow) return undefined;
    const candidate = row.inputAfterId ? slots.get(row.inputAfterId) : undefined;
    const after = candidate != null && candidate >= flow.first && candidate < flow.end ? candidate : undefined;
    return row.inputMidTurn ? after == null ? flow.end : after + 1 : flow.first;
  };
}

import type { NormalizedChatMessage } from "./types";
import type { ChatSend } from "./sendOrder";

export interface InputPlacement {
  sourceSessionId: string;
  toolFlowId: string;
  inputMidTurn: boolean;
  inputAfterId?: string;
}

export function storedTwinId(row: NormalizedChatMessage): string | undefined {
  return row.type === "user" && row.runtimeSourceItemId && row.runtimeSourceItemId !== row.id
    ? row.runtimeSourceItemId : undefined;
}

const receiptTwinRows = new WeakMap<NormalizedChatMessage, { twin: string; row: NormalizedChatMessage }>();

export function receiptInputIdentity(sends: readonly ChatSend[], session: string | null | undefined) {
  const twins = new Map<string, string>();
  for (const send of sends) {
    const source = send.matchedRow?.source;
    const scope = send.placement?.sourceSessionId ?? source?.source_session_id;
    if (!scope || scope !== session) continue;
    const record = source?.record;
    const twin = send.runtimeSourceItemId ?? (record?.kind === "structured" && record.thread_id === scope ? record.item_id : undefined);
    const id = send.hostSendId ?? send.id;
    if (twin && twin !== id) twins.set(id, twin);
  }
  return (row: NormalizedChatMessage): NormalizedChatMessage => {
    const twin = twins.get(row.id);
    if (!twin || row.type !== "user" || row.sourceSessionId !== session || row.inheritedFromSessionId != null
      || row.archivedSourceItemId != null || (row.runtimeSourceItemId != null && row.runtimeSourceItemId !== twin)) return row;
    const cached = receiptTwinRows.get(row);
    if (cached?.twin === twin) return cached.row;
    const linked = { ...row, runtimeSourceItemId: twin };
    receiptTwinRows.set(row, { twin, row: linked });
    return linked;
  };
}

const flowKey = (row: NormalizedChatMessage) => JSON.stringify([row.sourceSessionId, row.inheritedFromSessionId, row.toolFlowId]);

export function supersededLiveInputs(segments: readonly (readonly NormalizedChatMessage[])[]) {
  let superseded: Set<string> | undefined;
  return (input: NormalizedChatMessage): boolean => {
    if (!superseded) {
      superseded = new Set();
      const followingFlows = new Map<string, string>();
      for (let segment = segments.length - 1; segment >= 0; segment--) {
        const rows = segments[segment];
        for (let index = rows.length - 1; index >= 0; index--) {
          const row = rows[index];
          if (!row.toolFlowId) continue;
          const scope = JSON.stringify([row.sourceSessionId, row.inheritedFromSessionId]);
          const following = followingFlows.get(scope);
          if (row.type === "user" && row.inputMidTurn != null && following && following !== row.toolFlowId) superseded.add(row.id);
          if (!following) followingFlows.set(scope, row.toolFlowId);
        }
      }
    }
    return superseded.has(input.id);
  };
}

export function retainInputPlacement<T extends NormalizedChatMessage>(previous: T, incoming: T): T {
  return previous.type === "user" && incoming.type === "user" && previous.inputMidTurn != null && incoming.inputMidTurn == null
    && (incoming.toolFlowId == null || incoming.toolFlowId === previous.toolFlowId)
    ? { ...incoming, inputMidTurn: previous.inputMidTurn, inputAfterId: previous.inputAfterId,
      toolFlowId: incoming.toolFlowId ?? previous.toolFlowId } : incoming;
}

export function inputFlowPlacement(rows: readonly NormalizedChatMessage[], held: ReadonlySet<string>, slots: ReadonlyMap<string, number>, members?: readonly (readonly NormalizedChatMessage[])[]) {
  const flows = new Map<string, { first: number; end: number }>();
  const memberSlots = new Map<string, number>();
  rows.forEach((row, slot) => {
    if (!held.has(row.id)) return;
    for (const source of [row, ...(members?.[slot] ?? [])]) {
      memberSlots.set(source.id, slot);
      if (!source.toolFlowId) continue;
      const key = flowKey(source), flow = flows.get(key);
      if (flow) flow.end = slot + 1;
      else flows.set(key, { first: slot, end: slot + 1 });
    }
  });
  return (row: NormalizedChatMessage, before?: number): number | undefined => {
    if (row.type !== "user" || row.inputMidTurn == null || !row.toolFlowId) return undefined;
    const flow = flows.get(flowKey(row));
    if (!flow) return undefined;
    const candidate = row.inputAfterId ? slots.get(row.inputAfterId) ?? memberSlots.get(row.inputAfterId) : undefined;
    const after = candidate != null && candidate >= flow.first && candidate < flow.end ? candidate : undefined;
    return row.inputMidTurn ? after == null ? Math.max(flow.first, Math.min(flow.end, before ?? flow.end)) : after + 1 : flow.first;
  };
}

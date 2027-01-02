import type { NormalizedChatMessage } from "./types";
import type { StreamEntry, TimelineItem, ToolEvent } from "./toolEvents";
import { agentTreesEquivalent } from "./agentActivity";

function timelineItemId(item: TimelineItem): string {
  return item.kind === "message" ? `m:${item.message.id}` : `t:${item.event.id}`;
}

function messagesEquivalent(a: NormalizedChatMessage, b: NormalizedChatMessage): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key as keyof NormalizedChatMessage] !== b[key as keyof NormalizedChatMessage]) return false;
  }
  return true;
}

function entriesEquivalent(a: StreamEntry, b: StreamEntry): boolean {
  if (a.kind === "thought" || b.kind === "thought") {
    return a.kind === b.kind && a.kind === "thought" && b.kind === "thought" && a.id === b.id && a.text === b.text;
  }
  return a.event.id === b.event.id;
}

function membersEquivalent(a?: ToolEvent[], b?: ToolEvent[]): boolean {
  return a === b || Boolean(a && b && a.length === b.length && a.every((member, index) => toolEventsEquivalent(member, b[index])));
}

function toolEventsEquivalent(a: ToolEvent, b: ToolEvent): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.toolId !== b.toolId ||
    a.phase !== b.phase ||
    a.status !== b.status ||
    a.kind !== b.kind ||
    a.summary !== b.summary ||
    a.description !== b.description ||
    a.title !== b.title ||
    a.flowId !== b.flowId ||
    a.detail !== b.detail ||
    a.result !== b.result ||
    a.error !== b.error ||
    a.exitCode !== b.exitCode ||
    a.durationMs !== b.durationMs ||
    a.interrupted !== b.interrupted ||
    a.backgroundTaskId !== b.backgroundTaskId ||
    a.liveEditRun !== b.liveEditRun ||
    a.fileChangeSummary !== b.fileChangeSummary ||
    a.edits !== b.edits ||
    a.fileDiffs !== b.fileDiffs
  ) {
    return false;
  }
  if (!messagesEquivalent(a.message, b.message)) return false;
  if (!agentTreesEquivalent(a.agents, b.agents)) return false;
  if (!membersEquivalent(a.editRun, b.editRun) || !membersEquivalent(a.commandBatch, b.commandBatch)) return false;
  const runA = a.toolRun;
  const runB = b.toolRun;
  if (runA || runB) {
    if (
      !runA ||
      !runB ||
      runA.toolName !== runB.toolName ||
      runA.kind !== runB.kind ||
      runA.runningCount !== runB.runningCount ||
      runA.failedCount !== runB.failedCount ||
      runA.latestStatus !== runB.latestStatus ||
      runA.entries.length !== runB.entries.length ||
      !membersEquivalent(runA.members, runB.members) ||
      !runA.entries.every((entry, index) => entriesEquivalent(entry, runB.entries[index]))
    ) {
      return false;
    }
  }
  const streamA = a.stream;
  const streamB = b.stream;
  if (!streamA || !streamB) return streamA === streamB;
  if (
    streamA.flowId !== streamB.flowId ||
    streamA.active !== streamB.active ||
    streamA.members.length !== streamB.members.length ||
    streamA.entries.length !== streamB.entries.length
  ) {
    return false;
  }
  return streamA.members.every((member, index) => toolEventsEquivalent(member, streamB.members[index]))
    && streamA.entries.every((entry, index) => entriesEquivalent(entry, streamB.entries[index]));
}

function foldedMembers(event: ToolEvent): readonly ToolEvent[] | undefined {
  return event.toolRun?.members ?? event.stream?.members ?? event.editRun ?? event.commandBatch;
}

/**
 * A folded row is named after its first member. An older page can add members in front of it, so the
 * row on screen keeps the member it was shown under; scroll, window and React identity then hold.
 */
export function keepShownRowIds(
  previous: readonly TimelineItem[] | undefined,
  next: TimelineItem[],
): TimelineItem[] {
  if (!previous?.length) return next;
  const shown = new Set<string>();
  for (const item of previous) if (item.kind === "tool") shown.add(item.event.message.id);
  if (shown.size === 0) return next;
  let changed = false;
  const kept = next.map((item): TimelineItem => {
    if (item.kind !== "tool" || shown.has(item.event.message.id)) return item;
    const { event } = item;
    const keptMember = foldedMembers(event)?.find((member) => shown.has(member.message.id));
    if (keptMember === undefined) return item;
    const id = keptMember.message.id;
    changed = true;
    return {
      kind: "tool",
      event: {
        ...event,
        id: event.id.replace(event.message.id, () => id),
        message: {
          ...event.message,
          id,
          ...(keptMember.message.sourceMessageId !== undefined ? { sourceMessageId: keptMember.message.sourceMessageId } : {}),
          ...(keptMember.message.presentationKey !== undefined ? { presentationKey: keptMember.message.presentationKey } : {}),
        },
      },
    };
  });
  return changed ? kept : next;
}

/**
 * Reuses items from a previous timeline when their content is unchanged, so
 * downstream React.memo consumers keep identity across streamed chunks. Both
 * arms must compare by content: tool events are re-materialized on every reduce
 * pass, and messages are re-materialized by the context-epoch projection.
 */
export function stabilizeTimelineItems(
  previous: TimelineItem[] | undefined,
  next: TimelineItem[],
): TimelineItem[] {
  if (!previous?.length || !next.length) return next;
  const previousById = new Map<string, TimelineItem>();
  for (const item of previous) previousById.set(timelineItemId(item), item);
  return next.map((item) => {
    const prior = previousById.get(timelineItemId(item));
    if (!prior || prior.kind !== item.kind) return item;
    if (item.kind === "message" && prior.kind === "message") {
      return messagesEquivalent(prior.message, item.message) ? prior : item;
    }
    if (item.kind === "tool" && prior.kind === "tool") {
      return toolEventsEquivalent(prior.event, item.event) ? prior : item;
    }
    return item;
  });
}

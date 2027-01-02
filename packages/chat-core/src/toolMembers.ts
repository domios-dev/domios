import type { TimelineItem, ToolEvent } from "./toolEvents";

const LEAVES = new WeakMap<ToolEvent, readonly ToolEvent[]>();
const ALIASES = new WeakMap<ToolEvent, readonly string[]>();

export function toolEventMembers(event: ToolEvent): readonly ToolEvent[] {
  const cached = LEAVES.get(event);
  if (cached) return cached;
  const members = event.toolRun?.members ?? event.stream?.members ?? event.commandBatch ?? event.editRun;
  const leaves = members?.length ? members.flatMap(member => [...toolEventMembers(member)]) : [event];
  LEAVES.set(event, leaves);
  return leaves;
}

export function timelineItemAliases(item: TimelineItem): readonly string[] {
  if (item.kind === "message") return item.message.collapsedSourceIds ?? [];
  const cached = ALIASES.get(item.event);
  if (cached) return cached;
  const ids = new Set<string>();
  for (const event of [item.event, ...toolEventMembers(item.event)]) {
    ids.add(event.id);
    ids.add(event.message.id);
    if (event.message.sourceMessageId) ids.add(event.message.sourceMessageId);
    for (const id of event.message.collapsedSourceIds ?? []) ids.add(id);
    for (const entry of event.toolRun?.entries ?? []) {
      if (entry.kind === "thought") ids.add(entry.id);
    }
    for (const entry of event.stream?.entries ?? []) {
      if (entry.kind === "thought") ids.add(entry.id);
    }
  }
  const aliases = [...ids];
  ALIASES.set(item.event, aliases);
  return aliases;
}

import type { NormalizedChatMessage } from "./types";
import { retainRoutedPresentation } from "./routedPresentation";

const TERMINAL_TOOL_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "abandoned",
  "cancelled",
  "canceled",
  "stopped",
]);

function sameSession(left: NormalizedChatMessage, right: NormalizedChatMessage): boolean {
  return left.sourceSessionId === right.sourceSessionId;
}

function isRunningToolCall(row: NormalizedChatMessage): boolean {
  if (row.type !== "tool_call") return false;
  if (row.toolStatus === "running") return true;
  return row.toolStatus == null
    && row.toolError !== false
    && row.toolError !== true
    && row.toolExitCode == null
    && row.toolInterrupted !== true
    && row.toolCompletedAtMs == null
    && row.toolInput?.status === "inProgress";
}

function isTerminalToolCall(row: NormalizedChatMessage): boolean {
  if (row.type !== "tool_call" || isRunningToolCall(row)) return false;
  return (typeof row.toolStatus === "string" && TERMINAL_TOOL_STATUSES.has(row.toolStatus))
    || row.toolCompletedAtMs != null
    || row.toolError === true
    || row.toolError === false
    || row.toolExitCode != null
    || row.toolInterrupted === true;
}

/** Reconcile two revisions of the same row identity without letting late running or partial replays regress settled state. */
export function reconcileRow<T extends NormalizedChatMessage>(previous: T, incoming: T): T {
  if (sameSession(previous, incoming) && isTerminalToolCall(previous) && isRunningToolCall(incoming)) {
    return previous.timestamp == null && incoming.timestamp != null
      ? { ...previous, timestamp: incoming.timestamp }
      : previous;
  }
  const updated = retainRoutedPresentation(previous, incoming);
  const base = updated.timestamp == null && previous.timestamp != null
    ? { ...updated, timestamp: previous.timestamp }
    : updated;
  if (
    sameSession(previous, incoming)
    && (previous.type === "assistant" || previous.type === "thinking")
    && incoming.type === previous.type
    && incoming.content.length > 0
    && previous.content.length > incoming.content.length
    && previous.content.startsWith(incoming.content)
  ) {
    return {
      ...base,
      content: previous.content,
      ...(previous.segments !== undefined ? { segments: previous.segments } : {}),
    };
  }
  if (sameSession(previous, incoming) && isRunningToolCall(previous) && isRunningToolCall(incoming)) {
    const keepResult = typeof previous.toolResult === "string"
      && typeof incoming.toolResult === "string"
      && incoming.toolResult.length > 0
      && previous.toolResult.length > incoming.toolResult.length
      && previous.toolResult.startsWith(incoming.toolResult);
    const keepStart = previous.toolStartedAtMs != null && base.toolStartedAtMs == null;
    if (keepResult || keepStart) {
      return {
        ...base,
        ...(keepResult ? { toolResult: previous.toolResult } : {}),
        ...(keepStart ? { toolStartedAtMs: previous.toolStartedAtMs } : {}),
      };
    }
  }
  return base;
}

function uniqueRows<T extends NormalizedChatMessage>(rows: readonly T[]): T[] {
  const known = new Map<string, T>();
  for (const row of rows) {
    const previous = known.get(row.id);
    known.set(row.id, previous ? reconcileRow(previous, row) : row);
  }
  return [...known.values()];
}

/** Known IDs keep their slot; a new row lands before the next incoming row already merged. */
export function mergeById<T extends NormalizedChatMessage>(prev: T[], incoming: T[]): T[] {
  const ordered = uniqueRows(incoming)
    .sort((left, right) => left.seq != null && right.seq != null ? left.seq - right.seq : 0);
  return mergeBatchesById([prev, ordered]);
}

/** Source segments already carry order; cached segments can contain restarted local ordinals. */
export function mergeBatchesById<T extends NormalizedChatMessage>(batches: Iterable<readonly T[]>): T[] {
  if (Array.isArray(batches)) {
    if (batches.length === 0) return [];
    if (batches.length === 1) return uniqueRows(batches[0]);
  }
  interface Entry { value: T; previous: Entry | null; next: Entry | null }
  const known = new Map<string, Entry>();
  let first: Entry | null = null;
  let last: Entry | null = null;
  for (const batch of batches) {
    const incoming = uniqueRows(batch);
    let anchor: Entry | null = null;
    for (let index = incoming.length - 1; index >= 0; index--) {
      const value = incoming[index];
      const existing = known.get(value.id);
      if (existing) {
        existing.value = reconcileRow(existing.value, value);
        anchor = existing;
        continue;
      }
      const entry: Entry = { value, previous: anchor ? anchor.previous : last, next: anchor };
      if (entry.previous) entry.previous.next = entry;
      else first = entry;
      if (anchor) anchor.previous = entry;
      else last = entry;
      known.set(value.id, entry);
      anchor = entry;
    }
  }
  const output: T[] = [];
  for (let entry = first; entry; entry = entry.next) output.push(entry.value);
  return output;
}

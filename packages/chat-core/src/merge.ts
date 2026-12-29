import type { NormalizedChatMessage } from "./types";
import { isRoutedInput, retainRoutedPresentation } from "./routedPresentation";
import { timestampMs } from "./time";
import { retainInputPlacement } from "./inputFlowPlacement";

export type ReconcileMode = "delta" | "snapshot";

const TERMINAL_TOOL_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "abandoned",
  "cancelled",
  "canceled",
  "stopped",
]);

const TERMINAL_INPUT_STATUSES = new Set([
  "completed",
  "failed",
  "declined",
  "error",
  "interrupted",
  "cancelled",
  "canceled",
  "stopped",
  "abandoned",
]);

function sameAuthorityRow(left: NormalizedChatMessage, right: NormalizedChatMessage): boolean {
  if (left.sourceSessionId !== right.sourceSessionId) return false;
  if ((left.inheritedFromSessionId ?? null) !== (right.inheritedFromSessionId ?? null)) return false;
  if (left.contextEpoch != null && right.contextEpoch != null && left.contextEpoch !== right.contextEpoch) return false;
  if (left.toolFlowId != null && right.toolFlowId != null && left.toolFlowId !== right.toolFlowId) return false;
  if (left.toolId != null && right.toolId != null && left.toolId !== right.toolId) return false;
  if (left.correlationId != null && right.correlationId != null && left.correlationId !== right.correlationId) return false;
  return true;
}

export function isRunningToolCall(row: NormalizedChatMessage): boolean {
  if (row.type !== "tool_call") return false;
  if (row.toolStatus === "running") return true;
  return row.toolStatus == null
    && row.toolError !== true
    && row.toolExitCode == null
    && row.toolInterrupted !== true
    && !(typeof row.toolCompletedAtMs === "number" && Number.isFinite(row.toolCompletedAtMs))
    && row.toolInput?.status === "inProgress";
}

/** A session file holds a call before its result and says nothing in between, whatever status its reader gave it.
 *  Rows read from that file name themselves as their source; the host's live rows do not. */
export function isStoredOpenCall(row: NormalizedChatMessage): boolean {
  return row.type === "tool_call"
    && row.toolStatus === "completed"
    && row.runtimeSourceItemId === row.id
    && row.toolResult == null
    && row.toolError == null
    && row.toolPairing == null
    && row.toolExitCode == null
    && row.toolCompletedAtMs == null;
}

function isTerminalToolCall(row: NormalizedChatMessage): boolean {
  if (row.type !== "tool_call" || isRunningToolCall(row) || isStoredOpenCall(row)) return false;
  // Require explicit terminal outcome evidence; bare `toolError === false` alone is not outcome proof.
  return (typeof row.toolStatus === "string" && TERMINAL_TOOL_STATUSES.has(row.toolStatus))
    || (typeof row.toolCompletedAtMs === "number" && Number.isFinite(row.toolCompletedAtMs))
    || row.toolError === true
    || row.toolExitCode != null
    || row.toolInterrupted === true
    || (typeof row.toolInput?.status === "string" && TERMINAL_INPUT_STATUSES.has(row.toolInput.status));
}

function isProvablyStaleDelta(previous: NormalizedChatMessage, incoming: NormalizedChatMessage): boolean {
  const previousMs = timestampMs(previous.timestamp);
  const incomingMs = timestampMs(incoming.timestamp);
  if (incomingMs == null || previousMs == null) return false;
  if (incomingMs < previousMs) return true;
  if (incomingMs > previousMs) return false;
  return incoming.seq != null && previous.seq != null && incoming.seq <= previous.seq;
}

/** Reconcile two revisions of the same row identity without letting late running or stale partial replays regress settled state. */
export function reconcileRow<T extends NormalizedChatMessage>(
  previous: T,
  incoming: T,
  mode: ReconcileMode = "delta",
): T {
  const sameAuthority = sameAuthorityRow(previous, incoming);
  // The live copy knows more than a file without the result: it still runs, or how it ended.
  if (sameAuthority && isStoredOpenCall(incoming) && previous.type === "tool_call" && previous.toolStatus != null
    && !isStoredOpenCall(previous)) {
    return previous.timestamp == null && incoming.timestamp != null ? { ...previous, timestamp: incoming.timestamp } : previous;
  }
  if (sameAuthority && isTerminalToolCall(previous) && isRunningToolCall(incoming)) {
    const keepTimestamp = previous.timestamp == null && incoming.timestamp != null;
    const keepStart = previous.toolStartedAtMs == null && incoming.toolStartedAtMs != null;
    return keepTimestamp || keepStart
      ? {
        ...previous,
        ...(keepTimestamp ? { timestamp: incoming.timestamp } : {}),
        ...(keepStart ? { toolStartedAtMs: incoming.toolStartedAtMs } : {}),
      }
      : previous;
  }
  const presented = retainRoutedPresentation(previous, incoming);
  const updated = sameAuthority ? retainInputPlacement(previous, presented) : presented;
  const recordedRoute = mode === "delta" && sameAuthority && isRoutedInput(previous) && updated.type === "user"
    && previous.sourceRecord != null && updated.sourceRecord == null;
  const base = recordedRoute
    ? { ...updated, sourceRecord: previous.sourceRecord, timestamp: previous.timestamp ?? updated.timestamp }
    : updated.timestamp == null && previous.timestamp != null
      ? { ...updated, timestamp: previous.timestamp }
      : updated;
  if (
    mode === "delta"
    && sameAuthority
    && (previous.type === "assistant" || previous.type === "thinking")
    && incoming.type === previous.type
    && incoming.content.length > 0
    && previous.content.length > incoming.content.length
    && previous.content.startsWith(incoming.content)
    && isProvablyStaleDelta(previous, incoming)
  ) {
    const previousForkCursor = (previous as { forkCursor?: string }).forkCursor;
    const settled: T = {
      ...base,
      content: previous.content,
      timestamp: previous.timestamp,
      ...(previous.seq !== undefined ? { seq: previous.seq } : {}),
      ...(previous.segments !== undefined ? { segments: previous.segments } : {}),
    };
    if (previousForkCursor !== undefined) {
      (settled as { forkCursor?: string }).forkCursor = previousForkCursor;
    } else {
      delete (settled as { forkCursor?: string }).forkCursor;
    }
    return settled;
  }
  if (sameAuthority && isRunningToolCall(previous) && isRunningToolCall(incoming)) {
    const keepResult = mode === "delta"
      && typeof previous.toolResult === "string"
      && typeof incoming.toolResult === "string"
      && incoming.toolResult.length > 0
      && previous.toolResult.length > incoming.toolResult.length
      && previous.toolResult.startsWith(incoming.toolResult)
      && isProvablyStaleDelta(previous, incoming);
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

function resolveMode(
  mode: ReconcileMode | ((index: number) => ReconcileMode),
  index: number,
): ReconcileMode {
  return typeof mode === "function" ? mode(index) : mode;
}

function uniqueRows<T extends NormalizedChatMessage>(
  rows: readonly T[],
  mode: ReconcileMode = "delta",
): T[] {
  const known = new Map<string, T>();
  for (const row of rows) {
    const previous = known.get(row.id);
    known.set(row.id, previous ? reconcileRow(previous, row, mode) : row);
  }
  return [...known.values()];
}

/** One batch in the order the server gave it; a missing sequence never moves a row. */
export function inServerOrder<T extends NormalizedChatMessage>(rows: readonly T[]): T[] {
  return rows.every(row => row.seq != null)
    ? [...rows].sort((left, right) => left.seq! - right.seq!) : [...rows];
}

/** Known IDs keep their slot; a new row lands before the next incoming row already merged. */
export function mergeById<T extends NormalizedChatMessage>(
  prev: T[],
  incoming: T[],
  mode: ReconcileMode = "delta",
): T[] {
  const ordered = inServerOrder(uniqueRows(incoming, mode));
  return mergeBatchesById([prev, ordered], (index) => (index === 0 ? "delta" : mode));
}

function isBareArchivedVisitGap(rows: readonly NormalizedChatMessage[]): boolean {
  if (rows.length !== 1) return false;
  const marker = rows[0].timelineMarker;
  return marker?.kind === "history_gap" && marker.cursor === "archived_visit";
}

/** Keep already-loaded archived rows when a later same-authority snapshot reverts to a bare placeholder gap,
 *  and replace a bare placeholder cleanly once materialized archived rows arrive. */
export function mergeOldestArchivedRows<T extends NormalizedChatMessage>(
  prev: T[],
  incoming: T[],
  mode: ReconcileMode = "snapshot",
): T[] {
  if (prev.length > 0 && !isBareArchivedVisitGap(prev) && isBareArchivedVisitGap(incoming)) {
    return prev;
  }
  const orderedIncoming = uniqueRows(incoming, mode);
  if (isBareArchivedVisitGap(prev) && orderedIncoming.length > 0 && !isBareArchivedVisitGap(orderedIncoming)) {
    return orderedIncoming;
  }
  const incomingIds = new Set(orderedIncoming.map((row) => row.id));
  const base = prev.filter((row) => !(
    row.pendingBoundaryReplacementId != null
    && incomingIds.has(row.pendingBoundaryReplacementId)
  ));
  return mergeBatchesById([base, orderedIncoming], (index) => (index === 0 ? "delta" : mode));
}

/** Source segments already carry order; cached segments can contain restarted local ordinals. */
export function mergeBatchesById<T extends NormalizedChatMessage>(
  batches: Iterable<readonly T[]>,
  mode: ReconcileMode | ((index: number) => ReconcileMode) = "delta",
): T[] {
  if (Array.isArray(batches)) {
    if (batches.length === 0) return [];
    if (batches.length === 1) return uniqueRows(batches[0], resolveMode(mode, 0));
  }
  interface Entry { value: T; previous: Entry | null; next: Entry | null }
  const known = new Map<string, Entry>();
  let first: Entry | null = null;
  let last: Entry | null = null;
  let batchIndex = 0;
  for (const batch of batches) {
    const batchMode = resolveMode(mode, batchIndex);
    batchIndex += 1;
    const incoming = uniqueRows(batch, batchMode);
    let anchor: Entry | null = null;
    for (let index = incoming.length - 1; index >= 0; index--) {
      const value = incoming[index];
      const existing = known.get(value.id);
      if (existing) {
        existing.value = reconcileRow(existing.value, value, batchMode);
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

import { reconcileRow } from "./merge";
import type { ChatSend } from "./sendOrder";
import type { TranscriptOrder, TranscriptProjection, TranscriptState } from "./transcript";
import type { NormalizedChatMessage } from "./types";

interface TranscriptTailLineage {
  prevState: WeakRef<TranscriptState>;
  prevTail: NormalizedChatMessage;
  nextTail: NormalizedChatMessage;
}

interface CachedTranscriptProjection {
  sends: readonly ChatSend[];
  order: TranscriptOrder;
  projection: TranscriptProjection;
}

const tailLineageCache = new WeakMap<TranscriptState, TranscriptTailLineage>();
const choiceLineageCache = new WeakMap<TranscriptState, TranscriptTailLineage>();
const projectionCache = new WeakMap<TranscriptState, Partial<Record<TranscriptOrder, CachedTranscriptProjection>>>();

export function transcriptProseTailChange(previous: TranscriptState, next: TranscriptState): Readonly<TranscriptTailLineage> | undefined {
  const lineage = choiceLineageCache.get(next);
  return lineage?.prevState.deref() === previous ? lineage : undefined;
}

export function __readTranscriptTailLineageForTest(state: TranscriptState): { tail?: Readonly<TranscriptTailLineage>; choice?: Readonly<TranscriptTailLineage> } {
  return { tail: tailLineageCache.get(state), choice: choiceLineageCache.get(state) };
}

/** A plain prose tail row whose content growth cannot change send reconciliation,
 *  command deduplication, compaction folding, or tool grouping. */
function isPlainProseTailRow(row: NormalizedChatMessage): boolean {
  return (row.type === "assistant" || row.type === "thinking")
    && row.timelineMarker == null
    && row.contextCompaction == null
    && row.toolId == null
    && row.toolName == null
    && row.toolFlowId == null
    && row.toolStartedAtMs == null
    && row.toolCompletedAtMs == null
    && row.runtimeSourceItemId == null
    && row.inheritedFromSessionId == null
    && row.systemSubtype == null
    && row.isCompactSummary == null
    && row.interactive == null
    && row.segments == null
    && row.payload == null
    && row.subtype == null;
}

function sameTailMetadata(prev: NormalizedChatMessage, next: NormalizedChatMessage): boolean {
  return prev.id === next.id
    && prev.type === next.type
    && prev.sourceSessionId === next.sourceSessionId
    && prev.correlationId === next.correlationId
    && prev.timestamp === next.timestamp
    && prev.seq === next.seq
    && prev.sourceMessageId === next.sourceMessageId
    && prev.forkCursor === next.forkCursor
    && prev.sourceRecord === next.sourceRecord;
}

function sameSendList(left: readonly ChatSend[], right: readonly ChatSend[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function trySeedTailDeltaCache(params: {
  prevState: TranscriptState;
  nextState: TranscriptState;
  prevRows: readonly NormalizedChatMessage[] | undefined;
  prevOrdered: readonly NormalizedChatMessage[] | undefined;
  incoming: readonly NormalizedChatMessage[];
  sameBackfillCursor: boolean;
  setSourceRows: (state: TranscriptState, rows: NormalizedChatMessage[]) => void;
  setOrderedRows: (state: TranscriptState, rows: NormalizedChatMessage[]) => void;
}): void {
  const { prevState, nextState, prevRows, prevOrdered, incoming, sameBackfillCursor, setSourceRows, setOrderedRows } = params;
  if (!prevRows || prevRows.length === 0 || incoming.length !== 1) return;
  if (
    prevState.authority?.sourceSessionId !== nextState.authority?.sourceSessionId
    || prevState.authority?.sessionBindingNonce !== nextState.authority?.sessionBindingNonce
    || nextState.evictedOlder !== prevState.evictedOlder
    || nextState.expandedGaps !== prevState.expandedGaps
    || !sameBackfillCursor
  ) {
    return;
  }
  const prevTail = prevRows[prevRows.length - 1];
  const candidate = incoming[0];
  const prose = (row: NormalizedChatMessage) => (row.type === "assistant" || row.type === "thinking")
    && !row.toolId && !row.timelineMarker && !row.contextCompaction && !row.systemSubtype && !row.interactive && !row.inheritedFromSessionId;
  if (prose(prevTail) && prose(candidate) && prevTail.id === candidate.id
    && [...new Set([...Object.keys(prevTail), ...Object.keys(candidate)])].every(key => key === "content" || key === "seq" || key === "segments" || key === "payload"
      || prevTail[key as keyof NormalizedChatMessage] === candidate[key as keyof NormalizedChatMessage])) {
    choiceLineageCache.set(nextState, { prevState: new WeakRef(prevState), prevTail, nextTail: reconcileRow(prevTail, candidate, "delta") });
  }
  if (!isPlainProseTailRow(prevTail) || !isPlainProseTailRow(candidate) || !sameTailMetadata(prevTail, candidate)) {
    return;
  }
  if (nextState.expandedGaps?.includes(candidate.id)) return;

  // Reject if any segment is shed, has placement metadata for this id, or has a live segment
  // where this id is not cleanly at the very end (or also exists in a stored segment).
  let hasLive = false;
  let inStored = false;
  let inLive = false;
  let lastLiveRowId: string | undefined;
  for (const segment of nextState.segments) {
    if (segment.shed || segment.places?.has(candidate.id)) return;
    const live = segment.range == null && segment.placement !== "oldest";
    if (live) {
      hasLive = true;
      for (const row of segment.rows) {
        if (row.id === candidate.id) inLive = true;
      }
      if (segment.rows.length > 0) lastLiveRowId = segment.rows[segment.rows.length - 1].id;
    } else {
      for (const row of segment.rows) {
        if (row.id === candidate.id) inStored = true;
      }
    }
  }
  if (hasLive && inLive && (inStored || lastLiveRowId !== candidate.id)) return;
  if (hasLive && !inLive) return;

  const mergedTail = reconcileRow(prevTail, candidate, "delta");
  if (!isPlainProseTailRow(mergedTail) || !sameTailMetadata(prevTail, mergedTail)) return;

  const nextRows = prevRows.slice();
  nextRows[nextRows.length - 1] = mergedTail;
  setSourceRows(nextState, nextRows);

  if (prevOrdered && prevOrdered.length === prevRows.length && prevOrdered[prevOrdered.length - 1] === prevTail) {
    const nextOrdered = prevOrdered.slice();
    nextOrdered[nextOrdered.length - 1] = mergedTail;
    setOrderedRows(nextState, nextOrdered);
  }

  tailLineageCache.set(nextState, { prevState: new WeakRef(prevState), prevTail, nextTail: mergedTail });
}

export function tryProjectTailDelta(
  state: TranscriptState,
  sends: readonly ChatSend[],
  order: TranscriptOrder,
): TranscriptProjection | null {
  const lineage = tailLineageCache.get(state);
  if (!lineage) return null;
  const previous = lineage.prevState.deref();
  if (!previous) return null;
  const cached = projectionCache.get(previous)?.[order];
  if (!cached || !sameSendList(cached.sends, sends)) return null;
  const prevRows = cached.projection.rows;
  let tailIdx = -1;
  for (let i = prevRows.length - 1; i >= 0; i--) {
    if (prevRows[i] === lineage.prevTail) {
      tailIdx = i;
      break;
    }
  }
  if (tailIdx < 0) return null;

  const rows = prevRows.slice();
  rows[tailIdx] = lineage.nextTail;
  const projection: TranscriptProjection = {
    rows,
    pending: cached.projection.pending,
    echoes: cached.projection.echoes,
    outside: cached.projection.outside,
  };
  rememberTranscriptProjection(state, sends, order, projection);
  return projection;
}

export function rememberTranscriptProjection(
  state: TranscriptState,
  sends: readonly ChatSend[],
  order: TranscriptOrder,
  projection: TranscriptProjection,
): void {
  let byOrder = projectionCache.get(state);
  if (!byOrder) {
    byOrder = {};
    projectionCache.set(state, byOrder);
  }
  byOrder[order] = { sends, order, projection };
}

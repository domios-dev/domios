import { isRunningToolCall, mergeBatchesById, mergeById, type ReconcileMode } from "./merge";
import { timestampMs } from "./time";
import { releaseReadHistory } from "./transcriptReading";
import type {
  ServerPlace,
  TranscriptBatch,
  TranscriptRange,
  TranscriptResult,
  TranscriptSegment,
  TranscriptState,
} from "./transcript";
import type { NormalizedChatMessage } from "./types";

/** Counting identity emitted by the daemon for `offset_kind: "items"` snapshots and live deltas. */
export interface ItemCountingCursor {
  epoch: string;
  /** Exclusive upper item offset (`seq_to_offset(max_cache_seq + 1)`) for unranged live deltas. */
  end?: number;
}

/** Per-row counting metadata retained on unranged live segments. */
export interface LiveItemPosition {
  epoch?: string;
  end?: number;
}

export function parseItemCountingCursor(cursor: string | null | undefined): ItemCountingCursor | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(cursor) as { kind?: unknown; epoch?: unknown; end?: unknown };
    if (parsed?.kind !== "items" || typeof parsed.epoch !== "string" || !parsed.epoch) return null;
    const end = typeof parsed.end === "number" && Number.isSafeInteger(parsed.end) && parsed.end >= 0
      ? parsed.end
      : undefined;
    return end !== undefined ? { epoch: parsed.epoch, end } : { epoch: parsed.epoch };
  } catch {
    return null;
  }
}

export function mergeLiveItemPositions(
  existingSegments: readonly TranscriptSegment[],
  incoming: readonly NormalizedChatMessage[],
  keptRows: readonly NormalizedChatMessage[],
  itemCursor: ItemCountingCursor | null | undefined,
): ReadonlyMap<string, LiveItemPosition> | undefined {
  const positions = new Map<string, LiveItemPosition>();
  for (const segment of existingSegments) {
    if (!segment.itemPositions) continue;
    for (const [id, pos] of segment.itemPositions) positions.set(id, pos);
  }
  if (itemCursor) {
    const pos: LiveItemPosition = itemCursor.end !== undefined
      ? { epoch: itemCursor.epoch, end: itemCursor.end }
      : { epoch: itemCursor.epoch };
    for (const row of incoming) positions.set(row.id, pos);
  }
  return pruneLiveItemPositions(positions, keptRows);
}

export function pruneLiveItemPositions(
  positions: ReadonlyMap<string, LiveItemPosition> | undefined,
  keptRows: readonly NormalizedChatMessage[],
): ReadonlyMap<string, LiveItemPosition> | undefined {
  if (!positions || positions.size === 0) return undefined;
  const pruned = new Map<string, LiveItemPosition>();
  for (const row of keptRows) {
    const pos = positions.get(row.id);
    if (pos) pruned.set(row.id, pos);
  }
  return pruned.size > 0 ? pruned : undefined;
}

/** A pre-snapshot live row survives an items snapshot only when proven newer in the same counting. */
function isProvenNewerLiveRow(
  row: NormalizedChatMessage,
  pos: LiveItemPosition | undefined,
  snapshotEnd: number,
  snapshotEpoch: string | undefined,
  snapshotMaxSeq: number | undefined,
): boolean {
  if (snapshotEpoch != null) {
    if (pos?.epoch !== snapshotEpoch) return false;
    if (pos.end != null) return pos.end > snapshotEnd;
    return typeof row.seq === "number" && snapshotMaxSeq != null && row.seq > snapshotMaxSeq;
  }
  if (pos?.epoch != null) return false;
  if (pos?.end != null) return pos.end > snapshotEnd;
  return typeof row.seq === "number" && snapshotMaxSeq != null && row.seq > snapshotMaxSeq;
}

function maxRowSeq(rows: readonly NormalizedChatMessage[]): number | undefined {
  let max: number | undefined;
  for (const row of rows) {
    if (typeof row.seq === "number" && (max === undefined || row.seq > max)) max = row.seq;
  }
  return max;
}

function hasRunningToolOutside(
  rows: readonly NormalizedChatMessage[],
  coveredIds: ReadonlySet<string>,
): boolean {
  for (const row of rows) {
    if (!coveredIds.has(row.id) && isRunningToolCall(row)) return true;
  }
  return false;
}

/** Drops any older segment (and everything older than it to avoid holes) that still holds
 *  a stale `"running"` tool row outside the authoritative snapshot. */
export function dropStaleRunningOlderSegments<T extends { rows: readonly NormalizedChatMessage[] }>(
  segmentsOldestFirst: readonly T[],
  snapshotIds: ReadonlySet<string>,
): T[] {
  for (let index = segmentsOldestFirst.length - 1; index >= 0; index -= 1) {
    if (hasRunningToolOutside(segmentsOldestFirst[index].rows, snapshotIds)) {
      return segmentsOldestFirst.slice(index + 1);
    }
  }
  return [...segmentsOldestFirst];
}

function rangeUnit(range: TranscriptRange): "bytes" | "items" {
  return range.unit === "items" ? "items" : "bytes";
}

function segmentRowIds(segments: readonly TranscriptSegment[]): Set<string> {
  const ids = new Set<string>();
  for (const segment of segments) {
    for (const row of segment.rows) ids.add(row.id);
  }
  return ids;
}

function holdsHistoryGap(segment: TranscriptSegment): boolean {
  return segment.pinned === true || segment.rows.some((row) => row.timelineMarker?.kind === "history_gap");
}

function rowTwinId(row: NormalizedChatMessage): string | undefined {
  return row.type === "user" && row.runtimeSourceItemId && row.runtimeSourceItemId !== row.id
    ? row.runtimeSourceItemId
    : undefined;
}

/** Open questions and unanswered approval rows wait on the person; answered/settled ones trim normally. */
function isOpenInteractiveRow(msg: NormalizedChatMessage): boolean {
  if (msg.interactive && msg.interactive.length > 0) return true;
  if (msg.systemSubtype === "approval") {
    const input = msg.toolInput as { approved?: unknown; rejected?: unknown; resolved?: unknown; answered?: unknown } | undefined;
    if (input?.approved === true || input?.rejected === true || input?.resolved === true || input?.answered === true) {
      return false;
    }
    return true;
  }
  if (msg.systemSubtype === "action_denied") {
    const input = msg.toolInput as { approval?: unknown; approved?: unknown } | undefined;
    return Boolean(input?.approval) && input?.approved !== true;
  }
  return false;
}

function rowTimestampMs(row: NormalizedChatMessage): number | null {
  let best = timestampMs(row.timestamp);
  for (const candidate of [row.toolStartedAtMs, row.toolCompletedAtMs]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      if (best === null || candidate > best) best = candidate;
    }
  }
  return best;
}

export function maxRowTimestampMs(rows: readonly NormalizedChatMessage[]): number | null {
  let max: number | null = null;
  for (const row of rows) {
    const at = rowTimestampMs(row);
    if (at !== null && (max === null || at > max)) max = at;
  }
  return max;
}

function isProvenNewerUnsharedLiveRow(
  row: NormalizedChatMessage,
  snapshotMaxTimeMs: number | null | undefined,
): boolean {
  const at = rowTimestampMs(row);
  if (isOpenInteractiveRow(row)) {
    return at == null || snapshotMaxTimeMs == null || at >= snapshotMaxTimeMs;
  }
  if (isRunningToolCall(row)) return false;
  return snapshotMaxTimeMs != null && at != null && at > snapshotMaxTimeMs;
}

function sharesAnyAnchor(
  rows: readonly NormalizedChatMessage[],
  anchorIds: ReadonlySet<string>,
): boolean {
  for (const row of rows) {
    if (anchorIds.has(row.id)) return true;
    const twin = rowTwinId(row);
    if (twin != null && anchorIds.has(twin)) return true;
    if (row.type === "tool_call" && row.toolId && anchorIds.has(`${row.toolId}:result`)) return true;
  }
  return false;
}

export function nextLastKnownEnd(
  previous: TranscriptState["lastKnownEnd"],
  unit: "bytes" | "items",
  end: number,
  rebase = false,
): { unit: "bytes" | "items"; end: number } {
  if (!rebase && previous?.unit === unit) return { unit, end: Math.max(previous.end, end) };
  return { unit, end };
}

function trailingAfterCovered(
  rows: readonly NormalizedChatMessage[],
  anchorIds: ReadonlySet<string>,
  stripIds: ReadonlySet<string> = anchorIds,
): NormalizedChatMessage[] {
  let lastCovered = -1;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const twin = rowTwinId(row);
    if (
      anchorIds.has(row.id)
      || (twin != null && anchorIds.has(twin))
      || (row.type === "tool_call" && row.toolId != null && anchorIds.has(`${row.toolId}:result`))
    ) {
      lastCovered = index;
    }
  }
  if (lastCovered < 0) return [];
  return rows.slice(lastCovered + 1).filter((row) => !stripIds.has(row.id));
}

export type BuildServerPlaces = (
  ordered: readonly NormalizedChatMessage[],
  kept: readonly NormalizedChatMessage[],
  isHeld: (id: string) => boolean,
  previous?: ReadonlyMap<string, ServerPlace>,
) => ReadonlyMap<string, ServerPlace> | undefined;

/** Retain unseen concurrent live rows across snapshot/unit transitions while bounding growth and respecting gap rebases. */
export function collectUnsupersededLiveTail(
  state: TranscriptState,
  unit: "bytes" | "items",
  range: TranscriptRange,
  coveredIds: ReadonlySet<string>,
  disjointJump: boolean,
  limit: number,
  buildPlaces: BuildServerPlaces,
  itemProof?: { epoch?: string; maxSeq?: number },
  anchorIds?: ReadonlySet<string>,
  priorKnownEnd?: number | null,
  snapshotMaxTimeMs?: number | null,
): { segment: TranscriptSegment | null; evicted: number } {
  const effectiveAnchors = anchorIds ?? coveredIds;
  const mismatchedRanged = state.segments.filter(
    (segment) => segment.range != null && rangeUnit(segment.range) !== unit,
  );
  const mismatchedRows = mismatchedRanged.length > 0
    ? mergeBatchesById(mismatchedRanged.map((segment) => segment.rows))
    : [];
  const rawMismatched = trailingAfterCovered(mismatchedRows, effectiveAnchors, coveredIds);
  const unsupersededMismatched = unit === "items"
    ? rawMismatched.filter((row) => isProvenNewerLiveRow(row, undefined, range.end, itemProof?.epoch, itemProof?.maxSeq))
    : rawMismatched;

  const unrangedLive = state.segments.filter(
    (segment) => segment.range == null && segment.placement !== "oldest",
  );
  const liveRows = unrangedLive.length > 0
    ? mergeBatchesById(unrangedLive.map((segment) => segment.rows))
    : [];
  const livePositions = new Map<string, LiveItemPosition>();
  for (const segment of unrangedLive) {
    if (!segment.itemPositions) continue;
    for (const [id, pos] of segment.itemPositions) livePositions.set(id, pos);
  }
  const settledIds = new Set<string>();
  const startedIds = new Set<string>();
  for (const segment of unrangedLive) {
    const settled = segment.settledBefore ?? 0;
    const started = Math.max(settled, segment.turnStartedBefore ?? 0);
    for (let index = 0; index < settled && index < segment.rows.length; index += 1) {
      settledIds.add(segment.rows[index].id);
    }
    for (let index = 0; index < started && index < segment.rows.length; index += 1) {
      startedIds.add(segment.rows[index].id);
    }
  }
  const hasPinned = unrangedLive.some((segment) => segment.pinned === true);
  const keepsGap = unrangedLive.some(holdsHistoryGap);
  const snapshotOnlyRebase = unrangedLive.length > 0
    && unrangedLive.every((segment) => segment.kind === "snapshot")
    && range.start > 0
    && liveRows.some((row) => effectiveAnchors.has(row.id));
  const unsharedNonZeroTail = unit === "bytes"
    && !disjointJump
    && priorKnownEnd == null
    && range.start > 0
    && effectiveAnchors.size > 0
    && liveRows.length > 0
    && !sharesAnyAnchor(liveRows, effectiveAnchors)
    && !sharesAnyAnchor(mismatchedRows, effectiveAnchors);
  const unsupersededUnranged = unit === "items"
    ? liveRows.filter((row) =>
      !coveredIds.has(row.id)
      && isProvenNewerLiveRow(row, livePositions.get(row.id), range.end, itemProof?.epoch, itemProof?.maxSeq))
    : disjointJump || snapshotOnlyRebase
      ? trailingAfterCovered(liveRows, effectiveAnchors, coveredIds)
      : unsharedNonZeroTail
        ? liveRows.filter((row) => !coveredIds.has(row.id) && isProvenNewerUnsharedLiveRow(row, snapshotMaxTimeMs))
        : liveRows.filter((row) => !coveredIds.has(row.id));

  const combined = mergeBatchesById([unsupersededMismatched, unsupersededUnranged]);
  if (combined.length === 0) return { segment: null, evicted: 0 };
  const liveHoldsGap = keepsGap || combined.some((row) => row.timelineMarker?.kind === "history_gap");
  let rows = combined;
  let evicted = 0;
  if (!liveHoldsGap && Number.isFinite(limit) && rows.length > limit) {
    evicted = rows.length - limit;
    rows = rows.slice(evicted);
  }
  let settledBefore = 0;
  while (settledBefore < rows.length && settledIds.has(rows[settledBefore].id)) settledBefore += 1;
  let turnStartedBefore = settledBefore;
  while (turnStartedBefore < rows.length && startedIds.has(rows[turnStartedBefore].id)) turnStartedBefore += 1;
  const places = buildPlaces(
    mergeBatchesById([mismatchedRows, liveRows]), rows, (id) => coveredIds.has(id),
    new Map(unrangedLive.flatMap((segment) => [...(segment.places ?? [])])),
  );
  const itemPositions = pruneLiveItemPositions(livePositions, rows);
  return {
    segment: {
      kind: "delta", range: null, rows,
      ...(hasPinned ? { pinned: true } : {}),
      ...(places ? { places } : {}),
      ...(itemPositions ? { itemPositions } : {}),
      ...(turnStartedBefore > 0 ? { turnStartedBefore } : {}),
      ...(settledBefore > 0 ? { settledBefore } : {}),
    },
    evicted,
  };
}

function mergeItemsSnapshotTail(
  tailSegments: readonly TranscriptSegment[],
  incoming: NormalizedChatMessage[],
  rangeInput: TranscriptRange,
  incomingIds: ReadonlySet<string>,
  disjointJump: boolean,
): { range: TranscriptRange; rows: NormalizedChatMessage[]; rebased: boolean } {
  if (disjointJump || tailSegments.length === 0) {
    return { range: rangeInput, rows: incoming, rebased: disjointJump };
  }
  const prevTailRows = mergeBatchesById(tailSegments.map((segment) => segment.rows));
  const prevStart = Math.min(...tailSegments.map((segment) => segment.range!.start));
  const prevEnd = Math.max(...tailSegments.map((segment) => segment.range!.end));

  if (prevStart < rangeInput.start && rangeInput.start < prevEnd && rangeInput.end >= prevEnd) {
    const overlapAt = incoming.length > 0 ? prevTailRows.findIndex((row) => row.id === incoming[0].id) : -1;
    if (overlapAt < 0) return { range: rangeInput, rows: incoming, rebased: true };
    const prefix = prevTailRows.slice(0, overlapAt).filter((row) => !incomingIds.has(row.id));
    if (hasRunningToolOutside(prefix, incomingIds)) return { range: rangeInput, rows: incoming, rebased: true };
    return {
      range: { unit: "items", start: prevStart, end: rangeInput.end },
      rows: [...prefix, ...incoming],
      rebased: false,
    };
  }

  if (prevEnd === rangeInput.start) {
    const lastPrevSeq = prevTailRows.length > 0 ? prevTailRows[prevTailRows.length - 1].seq : undefined;
    const firstIncSeq = incoming.length > 0 ? incoming[0].seq : undefined;
    const continuous = lastPrevSeq == null || firstIncSeq == null || firstIncSeq === lastPrevSeq + 1;
    if (!continuous || hasRunningToolOutside(prevTailRows, incomingIds)) {
      return { range: rangeInput, rows: incoming, rebased: true };
    }
    const prefix = prevTailRows.filter((row) => !incomingIds.has(row.id));
    return {
      range: { unit: "items", start: prevStart, end: rangeInput.end },
      rows: [...prefix, ...incoming],
      rebased: false,
    };
  }

  if (rangeInput.end < prevEnd) {
    return { range: rangeInput, rows: incoming, rebased: true };
  }
  if (rangeInput.start === prevStart && rangeInput.end === prevEnd && prevTailRows.length > 0) {
    const prevIds = new Set(prevTailRows.map((row) => row.id));
    const sharesAny = incoming.some((row) => prevIds.has(row.id));
    return { range: rangeInput, rows: incoming, rebased: !sharesAny };
  }
  return { range: rangeInput, rows: incoming, rebased: false };
}

function keepContiguousOlderItemPages(
  olderPages: readonly TranscriptSegment[],
  anchorStart: number,
  snapshotIds: ReadonlySet<string>,
): TranscriptSegment[] {
  if (olderPages.length === 0) return [];
  const descending = [...olderPages].sort((left, right) => right.range!.end - left.range!.end);
  let contiguousStart = anchorStart;
  const keptDescending: TranscriptSegment[] = [];
  for (const page of descending) {
    if (page.range!.end !== contiguousStart) break;
    keptDescending.push(page);
    contiguousStart = page.range!.start;
  }
  return dropStaleRunningOlderSegments(keptDescending.reverse(), snapshotIds);
}

/** Reduces an `unit: "items"` snapshot or delta, treating snapshots as authoritative for the tail
 *  and retaining only contiguous settled older pages and proven-newer same-epoch live rows. */
export function reduceItemBatch(
  state: TranscriptState,
  batch: TranscriptBatch,
  rangeInput: TranscriptRange,
  limit: number,
  deps: {
    ownRows: (rows: readonly NormalizedChatMessage[]) => NormalizedChatMessage[];
    reconcileRows: (state: TranscriptState, rows: NormalizedChatMessage[], mode: ReconcileMode) => NormalizedChatMessage[];
    buildPlaces: BuildServerPlaces;
  },
): TranscriptResult {
  const oldest = state.segments.filter((segment) => segment.placement === "oldest");
  const incomingEpoch = batch.itemCursor?.epoch;
  const epochChanged = incomingEpoch != null && state.itemEpoch != null && incomingEpoch !== state.itemEpoch;
  const nextEpoch = incomingEpoch ?? state.itemEpoch;
  if (epochChanged) {
    const incoming = deps.ownRows(batch.rows);
    const coveredIds = new Set([...segmentRowIds(oldest), ...incoming.map((row) => row.id)]);
    const liveTail = collectUnsupersededLiveTail(
      state, "items", rangeInput, coveredIds, true, limit, deps.buildPlaces,
      { epoch: incomingEpoch, maxSeq: maxRowSeq(incoming) },
    );
    return {
      state: {
        ...state,
        itemEpoch: incomingEpoch,
        lastKnownEnd: { unit: "items", end: rangeInput.end },
        segments: [
          ...oldest,
          { kind: "snapshot", range: rangeInput, rows: incoming },
          ...(liveTail.segment ? [liveTail.segment] : []),
        ],
        evictedOlder: liveTail.evicted,
      },
      outcome: "adopted",
    };
  }
  const sameUnitSegments = state.segments.filter(
    (segment) => segment.range != null && rangeUnit(segment.range) === "items",
  );
  const sameUnitEnd = sameUnitSegments.length > 0
    ? Math.max(
      ...sameUnitSegments.map((segment) => segment.range!.end),
      state.lastKnownEnd?.unit === "items" ? state.lastKnownEnd.end : 0,
    )
    : (state.lastKnownEnd?.unit === "items" ? state.lastKnownEnd.end : null);
  const disjointJump = batch.kind === "snapshot" && sameUnitEnd != null && sameUnitEnd < rangeInput.start;
  const mode: ReconcileMode = batch.kind === "snapshot" ? "snapshot" : "delta";
  // Rows over a page that went back to disk mean new numbering, so that page can no longer be asked for.
  if (!disjointJump && sameUnitSegments.some((segment) => segment.shed && segment.range!.end > rangeInput.start)) {
    return reduceItemBatch(releaseReadHistory(state), batch, rangeInput, limit, deps);
  }
  const incoming = deps.reconcileRows(state, deps.ownRows(batch.rows), mode);
  const incomingIds = new Set(incoming.map((row) => row.id));
  const itemProof = { epoch: nextEpoch, maxSeq: maxRowSeq(incoming) };
  const isOlderPage = (segment: TranscriptSegment) =>
    segment.kind === "backfill" && segment.range!.end <= rangeInput.start;
  const olderPages = sameUnitSegments.filter(isOlderPage);
  const tailSegments = sameUnitSegments.filter((segment) => !isOlderPage(segment));
  const tail = batch.kind === "snapshot"
    ? mergeItemsSnapshotTail(tailSegments, incoming, rangeInput, incomingIds, disjointJump)
    : (() => {
      const ranges = [...tailSegments.map((segment) => segment.range!), rangeInput];
      return {
        range: {
          unit: "items" as const,
          start: Math.min(...ranges.map((entry) => entry.start)),
          end: Math.max(...ranges.map((entry) => entry.end)),
        },
        rows: mergeById(mergeBatchesById(tailSegments.map((segment) => segment.rows)), incoming, mode),
        rebased: false,
      };
    })();
  const keptPages = tail.rebased
    ? []
    : keepContiguousOlderItemPages(olderPages, tail.range.start, incomingIds);
  const coveredIds = new Set([...segmentRowIds([...oldest, ...keptPages]), ...tail.rows.map((row) => row.id)]);
  const liveTail = collectUnsupersededLiveTail(
    state, "items", tail.range, coveredIds, tail.rebased, limit, deps.buildPlaces, itemProof,
  );
  return {
    state: {
      ...state,
      ...(nextEpoch !== undefined ? { itemEpoch: nextEpoch } : {}),
      lastKnownEnd: nextLastKnownEnd(state.lastKnownEnd, "items", tail.range.end, batch.kind === "snapshot" || tail.rebased),
      segments: [
        ...oldest,
        ...keptPages,
        { kind: batch.kind, range: tail.range, rows: tail.rows },
        ...(liveTail.segment ? [liveTail.segment] : []),
      ],
      evictedOlder: state.evictedOlder + liveTail.evicted,
    },
    outcome: "adopted",
  };
}

/** Keeps pre/in-window rows from a multi-row live batch ahead of trailing post-window live rows so
 *  `placeLiveRows` never pulls a newer tail row back above the loaded window. */
export function mergeUnrangedRows(
  existing: NormalizedChatMessage[],
  incomingOrdered: readonly NormalizedChatMessage[],
  targetIncoming: NormalizedChatMessage[],
  existingPlaces: ReadonlyMap<string, ServerPlace>,
  externalIds: ReadonlySet<string>,
  mode: ReconcileMode,
): NormalizedChatMessage[] {
  if (existing.length === 0 || targetIncoming.length === 0 || externalIds.size === 0) {
    return mergeById(existing, targetIncoming, mode);
  }
  const precedesExternal = new Set<string>();
  let sawExternal = false;
  for (let index = incomingOrdered.length - 1; index >= 0; index -= 1) {
    const row = incomingOrdered[index];
    const twin = rowTwinId(row);
    if (externalIds.has(row.id) || (twin != null && externalIds.has(twin))) {
      sawExternal = true;
    } else if (sawExternal) {
      precedesExternal.add(row.id);
    }
  }
  if (precedesExternal.size === 0) return mergeById(existing, targetIncoming, mode);
  const existingIds = new Set(existing.map((row) => row.id));
  const newBeforeExternal: NormalizedChatMessage[] = [];
  const restIncoming: NormalizedChatMessage[] = [];
  for (const row of targetIncoming) {
    if (!existingIds.has(row.id) && precedesExternal.has(row.id)) newBeforeExternal.push(row);
    else restIncoming.push(row);
  }
  if (newBeforeExternal.length === 0) return mergeById(existing, targetIncoming, mode);
  let tailStart = existing.length;
  while (tailStart > 0) {
    const row = existing[tailStart - 1];
    const twin = rowTwinId(row);
    if (
      existingPlaces.has(row.id)
      || externalIds.has(row.id)
      || (twin != null && externalIds.has(twin))
      || precedesExternal.has(row.id)
    ) {
      break;
    }
    tailStart -= 1;
  }
  if (tailStart === existing.length) return mergeById(existing, targetIncoming, mode);
  const reordered = [
    ...existing.slice(0, tailStart),
    ...newBeforeExternal,
    ...existing.slice(tailStart),
  ];
  return mergeById(reordered, restIncoming, mode);
}

function sliceLiveSegment(
  segment: TranscriptSegment,
  dropIndices: ReadonlySet<number>,
): TranscriptSegment | null {
  if (dropIndices.size === 0) return segment;
  const priorSettled = segment.settledBefore ?? 0;
  const priorStarted = Math.max(priorSettled, segment.turnStartedBefore ?? 0);
  let settledBefore = 0;
  let turnStartedBefore = 0;
  const rows: NormalizedChatMessage[] = [];
  for (let index = 0; index < segment.rows.length; index += 1) {
    if (dropIndices.has(index)) continue;
    rows.push(segment.rows[index]);
    if (index < priorSettled) settledBefore += 1;
    if (index < priorStarted) turnStartedBefore += 1;
  }
  if (rows.length === 0) return null;
  const keptIds = new Set(rows.map((row) => row.id));
  let places: Map<string, ServerPlace> | undefined;
  if (segment.places) {
    places = new Map();
    for (const [id, place] of segment.places) {
      if (keptIds.has(id)) places.set(id, place);
    }
    if (places.size === 0) places = undefined;
  }
  const itemPositions = pruneLiveItemPositions(segment.itemPositions, rows);
  const next: TranscriptSegment = { ...segment, rows };
  if (places) next.places = places;
  else delete next.places;
  if (itemPositions) next.itemPositions = itemPositions;
  else delete next.itemPositions;
  if (turnStartedBefore > 0) next.turnStartedBefore = turnStartedBefore;
  else delete next.turnStartedBefore;
  if (settledBefore > 0) next.settledBefore = settledBefore;
  else delete next.settledBefore;
  return next;
}

function classifyLiveAgainstRanged(
  live: TranscriptSegment,
  ranged: readonly TranscriptSegment[],
): { strictlyBeforeOldest: number[]; postNewestCount: number } {
  const firstOldestId = ranged[0]?.rows[0]?.id;
  const rangedIds = new Set<string>();
  const rangedResultToolIds = new Set<string>();
  for (const segment of ranged) {
    for (const row of segment.rows) {
      rangedIds.add(row.id);
      if (row.type === "tool_result" && row.toolId) rangedResultToolIds.add(row.toolId);
    }
  }
  const len = live.rows.length;
  const isBeforeOldest = new Array<boolean>(len).fill(false);
  const isAnchoredInRanged = new Array<boolean>(len).fill(false);
  let lastAnchored = -1;
  for (let index = 0; index < len; index += 1) {
    const row = live.rows[index];
    const twin = rowTwinId(row);
    const place = live.places?.get(row.id);
    const directInRanged = rangedIds.has(row.id)
      || (twin != null && rangedIds.has(twin))
      || (row.type === "tool_call" && row.toolId != null && rangedResultToolIds.has(row.toolId));
    const heldId = place ? place.order[place.held] : undefined;
    const heldLoaded = heldId != null && rangedIds.has(heldId);
    const prevLoaded = place != null && place.prev >= 0 && rangedIds.has(place.order[place.prev]);
    if (place != null && !heldLoaded && !directInRanged) {
      isBeforeOldest[index] = true;
      lastAnchored = index;
    } else if (place != null && heldId === firstOldestId && !directInRanged && !prevLoaded) {
      isBeforeOldest[index] = true;
      lastAnchored = index;
    } else if (directInRanged || heldLoaded) {
      isAnchoredInRanged[index] = true;
      lastAnchored = index;
    }
  }
  let seenBeforeOldest = false;
  for (let index = len - 1; index >= 0; index -= 1) {
    if (isBeforeOldest[index]) seenBeforeOldest = true;
    else if (seenBeforeOldest && !isAnchoredInRanged[index]) isBeforeOldest[index] = true;
  }
  const strictlyBeforeOldest: number[] = [];
  for (let index = 0; index < len; index += 1) {
    if (isBeforeOldest[index]) strictlyBeforeOldest.push(index);
  }
  return { strictlyBeforeOldest, postNewestCount: len - 1 - lastAnchored };
}

/** Bounds transcript memory by dropping the oldest rows in real chronological/source order,
 *  preserving the newest ranged file window over older pre-window live rows and keeping `lastKnownEnd`. */
export function retainSegmentsInRealOrder(
  ordered: readonly TranscriptSegment[],
  limit: number,
  reading: boolean,
  priorLastKnownEnd: TranscriptState["lastKnownEnd"],
): {
  segments: TranscriptSegment[];
  evicted: number;
  lastKnownEnd: TranscriptState["lastKnownEnd"];
  detachedUnit?: "bytes" | "items";
} {
  if (!Number.isFinite(limit) || limit <= 0) {
    return { segments: [...ordered], evicted: 0, lastKnownEnd: priorLastKnownEnd };
  }
  let kept = [...ordered];
  let evicted = 0;
  let lastKnownEnd = priorLastKnownEnd;
  let detachedUnit: "bytes" | "items" | undefined;
  let total = kept.reduce((count, segment) => count + segment.rows.length, 0);

  const trimLivePrefix = (index: number, dropCount: number) => {
    const segment = kept[index];
    if (dropCount <= 0 || holdsHistoryGap(segment)) return 0;
    const indices = new Set<number>();
    for (let i = 0; i < segment.rows.length && indices.size < dropCount; i += 1) {
      if (!isOpenInteractiveRow(segment.rows[i])) indices.add(i);
    }
    if (indices.size === 0) return 0;
    const trimmed = sliceLiveSegment(segment, indices);
    if (trimmed) kept[index] = trimmed;
    else kept.splice(index, 1);
    total -= indices.size;
    evicted += indices.size;
    return indices.size;
  };

  if (reading) {
    for (let index = 0; index < kept.length; index += 1) {
      const segment = kept[index];
      if (segment.range != null || segment.rows.length <= limit || holdsHistoryGap(segment)) continue;
      trimLivePrefix(index, segment.rows.length - limit);
    }
    return { segments: kept, evicted, lastKnownEnd };
  }

  const minPostWindowTailToEvictNewest = Math.floor(limit / 2);

  while (total > limit) {
    const ranged = kept.filter((segment) => segment.range != null);
    const liveIndex = kept.findIndex((segment) => segment.range == null && segment.placement !== "oldest");

    if (ranged.length === 0) {
      let trimmedAny = false;
      for (let index = 0; index < kept.length; index += 1) {
        const segment = kept[index];
        if (segment.rows.length <= limit || holdsHistoryGap(segment)) continue;
        if (trimLivePrefix(index, segment.rows.length - limit) > 0) {
          trimmedAny = true;
          break;
        }
      }
      if (!trimmedAny) break;
      continue;
    }

    // 1. Always drop pre-window / unplaced live rows strictly older than the oldest loaded ranged window first.
    if (liveIndex >= 0 && !holdsHistoryGap(kept[liveIndex])) {
      const { strictlyBeforeOldest } = classifyLiveAgainstRanged(kept[liveIndex], ranged);
      const droppableBeforeOldest = strictlyBeforeOldest.filter((i) => !isOpenInteractiveRow(kept[liveIndex].rows[i]));
      if (droppableBeforeOldest.length > 0) {
        const dropCount = Math.min(droppableBeforeOldest.length, total - limit);
        const dropSet = new Set(droppableBeforeOldest.slice(0, dropCount));
        const trimmed = sliceLiveSegment(kept[liveIndex], dropSet);
        if (trimmed) kept[liveIndex] = trimmed;
        else kept.splice(liveIndex, 1);
        total -= dropCount;
        evicted += dropCount;
        continue;
      }
    }

    // 2. Drop older segments before the newest ranged window (archived oldest or older backfill/snapshot pages).
    const oldest = kept[0];
    if (kept.length > 1 && oldest.range == null && oldest.placement === "oldest") {
      if (!holdsHistoryGap(oldest) && total - oldest.rows.length >= limit) {
        total -= oldest.rows.length;
        evicted += oldest.rows.length;
        kept = kept.slice(1);
        continue;
      }
    }
    if (ranged.length > 1 && oldest.range != null) {
      if (!holdsHistoryGap(oldest) && total - oldest.rows.length >= limit) {
        const unit = rangeUnit(oldest.range);
        lastKnownEnd = nextLastKnownEnd(lastKnownEnd, unit, oldest.range.end);
        total -= oldest.rows.length;
        evicted += oldest.rows.length;
        kept = kept.slice(1);
        continue;
      }
    }

    // 3. Evict the newest (sole remaining) ranged window only once all older live rows are gone
    //    and a substantial strictly-newer live tail has accumulated after it.
    if (ranged.length === 1 && oldest.range != null && !holdsHistoryGap(oldest) && total - oldest.rows.length >= limit) {
      const postNewestCount = liveIndex >= 0 ? classifyLiveAgainstRanged(kept[liveIndex], ranged).postNewestCount : 0;
      if (postNewestCount >= minPostWindowTailToEvictNewest) {
        const unit = rangeUnit(oldest.range);
        lastKnownEnd = nextLastKnownEnd(lastKnownEnd, unit, oldest.range.end);
        detachedUnit = unit;
        total -= oldest.rows.length;
        evicted += oldest.rows.length;
        kept = kept.slice(1);
        continue;
      }
    }

    // 4. If the live segment itself still exceeds `limit` while keeping the newest ranged window, trim its front.
    if (liveIndex >= 0 && kept[liveIndex].rows.length > limit && !holdsHistoryGap(kept[liveIndex])) {
      if (trimLivePrefix(liveIndex, kept[liveIndex].rows.length - limit) > 0) continue;
    }

    break;
  }

  return { segments: kept, evicted, lastKnownEnd, ...(detachedUnit ? { detachedUnit } : {}) };
}

import { isRunningToolCall, mergeBatchesById, mergeById, type ReconcileMode } from "./merge";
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

function trailingAfterCovered(
  rows: readonly NormalizedChatMessage[],
  coveredIds: ReadonlySet<string>,
): NormalizedChatMessage[] {
  let lastCovered = -1;
  for (let index = 0; index < rows.length; index += 1) {
    if (coveredIds.has(rows[index].id)) lastCovered = index;
  }
  if (lastCovered < 0) return [];
  return rows.slice(lastCovered + 1).filter((row) => !coveredIds.has(row.id));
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
): { segment: TranscriptSegment | null; evicted: number } {
  const mismatchedRanged = state.segments.filter(
    (segment) => segment.range != null && rangeUnit(segment.range) !== unit,
  );
  const mismatchedRows = mismatchedRanged.length > 0
    ? mergeBatchesById(mismatchedRanged.map((segment) => segment.rows))
    : [];
  const rawMismatched = trailingAfterCovered(mismatchedRows, coveredIds);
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
    && liveRows.some((row) => coveredIds.has(row.id));
  const unsupersededUnranged = unit === "items"
    ? liveRows.filter((row) =>
      !coveredIds.has(row.id)
      && isProvenNewerLiveRow(row, livePositions.get(row.id), range.end, itemProof?.epoch, itemProof?.maxSeq))
    : disjointJump || snapshotOnlyRebase
      ? trailingAfterCovered(liveRows, coveredIds)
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
    ? Math.max(...sameUnitSegments.map((segment) => segment.range!.end))
    : null;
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

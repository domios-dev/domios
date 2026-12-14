import { projectTranscriptParts } from "./messageParts";
import { placePendingSends } from "./sendPlacement";
import { placeQueuedRows } from "./queuedPlacement";
import { inServerOrder, mergeBatchesById, mergeById, reconcileRow, type ReconcileMode } from "./merge";
import { reconcileSends, type ChatSend, type SendEcho, type UnloadedHistoryWindow } from "./sendOrder";
import { timestampMs } from "./time";
import { orderTimelineItems } from "./timelineOrder";
import type { NormalizedChatMessage } from "./types";

/** Half-open source window; byte boundaries align to complete records. */
export interface TranscriptRange {
  unit?: "bytes" | "items";
  start: number;
  end: number;
}

export interface TranscriptAuthority {
  sourceSessionId: string | null;
  sessionBindingNonce: string | null;
}

export type TranscriptBatchKind = "snapshot" | "delta" | "backfill";
export type TranscriptOrder = "source" | "timestamp";

export interface TranscriptSegment {
  kind: TranscriptBatchKind;
  /** `null` for events with no paging window. */
  range: TranscriptRange | null;
  /** Unranged archived provider rows belong before the current session windows. */
  placement?: "oldest";
  /** Holds history the user paged in behind a gap; the retention bound never trims it. */
  pinned?: boolean;
  /** Live rows the server ordered ahead of a row another segment holds: row id to that row's id. */
  precedes?: ReadonlyMap<string, string>;
  rows: NormalizedChatMessage[];
}

export interface TranscriptState {
  authority: TranscriptAuthority | null;
  segments: TranscriptSegment[];
  /** Rows dropped off the top by the retention bound. */
  evictedOlder: number;
  /** History-gap rows already replaced by their older page; a re-sent copy stays hidden. */
  expandedGaps?: readonly string[];
}

export function transcriptOffsetKind(state: TranscriptState): "bytes" | "items" {
  return state.segments.some(segment => segment.range?.unit === "items") ? "items" : "bytes";
}

export interface TranscriptBatch {
  kind: TranscriptBatchKind;
  authority: TranscriptAuthority;
  range: TranscriptRange | null;
  placement?: "oldest";
  rows: NormalizedChatMessage[];
}

export type TranscriptOutcome =
  | "adopted"
  | "rotated"
  | "ignored_stale"
  | "ignored_empty"
  | "rejected_range"
  | "recover_gap";

export interface TranscriptResult {
  state: TranscriptState;
  outcome: TranscriptOutcome;
}

/** Unranged rows are capped; ranged sources evict whole oldest windows. */
export const TRANSCRIPT_RETENTION_LIMIT = 440;

export function createTranscriptState(): TranscriptState {
  return { authority: null, segments: [], evictedOlder: 0 };
}

function ownedRows(
  authority: TranscriptAuthority,
  rows: readonly NormalizedChatMessage[],
): NormalizedChatMessage[] {
  const sourceSessionId = authority.sourceSessionId ?? undefined;
  return rows.map((row) => (
    row.sourceSessionId != null ? row : { ...row, sourceSessionId }
  ));
}

function isRange(range: TranscriptRange | null | undefined): range is TranscriptRange {
  if (range == null) return false;
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  return start >= 0 && end >= start;
}

function sameAuthority(left: TranscriptAuthority, right: TranscriptAuthority): boolean {
  return left.sourceSessionId === right.sourceSessionId
    && left.sessionBindingNonce === right.sessionBindingNonce;
}

function rangedSegments(state: TranscriptState): TranscriptSegment[] {
  return state.segments.filter((segment) => segment.range != null && segment.range.unit !== "items");
}

/** End of the committed byte span — the live cursor. */
export function transcriptCommittedEnd(state: TranscriptState): number | null {
  let end: number | null = null;
  for (const segment of rangedSegments(state)) {
    const candidate = segment.range as TranscriptRange;
    if (end == null || candidate.end > end) end = candidate.end;
  }
  return end;
}

/** Earliest loaded source position for `chat_backfill`. */
export function transcriptBackfillCursor(state: TranscriptState): number | null {
  let start: number | null = null;
  for (const segment of state.segments) {
    if (segment.range == null) continue;
    const candidate = segment.range;
    if (start == null || candidate.start < start) start = candidate.start;
  }
  return start;
}

function orderedSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  return [...segments].sort((left, right) => {
    if (left.placement !== right.placement) return left.placement === "oldest" ? -1 : 1;
    const leftStart = left.range?.start ?? Number.MAX_SAFE_INTEGER;
    const rightStart = right.range?.start ?? Number.MAX_SAFE_INTEGER;
    return leftStart - rightStart;
  });
}

/** A live user row keeps its send id and names the stored copy of the same message. */
function storedTwinId(row: NormalizedChatMessage): string | undefined {
  return row.type === "user" && row.runtimeSourceItemId && row.runtimeSourceItemId !== row.id
    ? row.runtimeSourceItemId : undefined;
}

/** Notes which of `kept` the server put ahead of a held row; `ordered` is one batch in server order. */
function placementBeforeHeld(
  ordered: readonly NormalizedChatMessage[],
  kept: readonly NormalizedChatMessage[],
  isHeld: (id: string) => boolean,
  previous?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> | undefined {
  const next = new Map<string, string>();
  let following: string | undefined;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const row = ordered[index];
    const twin = storedTwinId(row);
    if (isHeld(row.id)) following = row.id;
    else if (twin && isHeld(twin)) following = twin;
    if (following) next.set(row.id, following);
  }
  const precedes = new Map<string, string>();
  for (const row of kept) {
    const before = next.get(row.id) ?? previous?.get(row.id);
    if (before) precedes.set(row.id, before);
  }
  return precedes.size > 0 ? precedes : undefined;
}

function placeLiveRows(
  rows: NormalizedChatMessage[],
  segments: readonly TranscriptSegment[],
): NormalizedChatMessage[] {
  const isLive = (segment: TranscriptSegment) => segment.range == null && segment.placement !== "oldest";
  const live = segments.filter(isLive);
  if (live.length === 0 || live.length === segments.length) return rows;
  const held = segmentRowIds(segments.filter(segment => !isLive(segment)));
  const slots = new Map(rows.map((row, index) => [row.id, index]));
  const target = new Map<string, number>();
  for (const segment of live) {
    let following = Number.POSITIVE_INFINITY;
    for (let index = segment.rows.length - 1; index >= 0; index -= 1) {
      const row = segment.rows[index];
      const twin = storedTwinId(row);
      const own = held.has(row.id) ? row.id : twin && held.has(twin) ? twin : undefined;
      if (own) {
        following = slots.get(own) ?? following;
        if (own !== row.id) target.set(row.id, following);
        continue;
      }
      // A row whose noted successor was evicted is older than everything still loaded.
      const before = segment.precedes?.get(row.id);
      const slot = Math.min(following, before === undefined ? Number.POSITIVE_INFINITY : slots.get(before) ?? -1);
      if (Number.isFinite(slot)) target.set(row.id, slot);
    }
  }
  if (target.size === 0) return rows;
  const placed = new Map<number, NormalizedChatMessage[]>();
  const rest: Array<{ row: NormalizedChatMessage; slot: number }> = [];
  rows.forEach((row, slot) => {
    const at = target.get(row.id);
    if (at === undefined) rest.push({ row, slot });
    else placed.set(at, [...(placed.get(at) ?? []), row]);
  });
  return [...(placed.get(-1) ?? []), ...rest.flatMap(({ row, slot }) => [...(placed.get(slot) ?? []), row])];
}

const sourceRowsCache = new WeakMap<TranscriptState, NormalizedChatMessage[]>();
const orderedRowsCache = new WeakMap<TranscriptState, NormalizedChatMessage[]>();

/** Provider IDs survive every source window; the newest occurrence wins. */
export function transcriptSourceRows(state: TranscriptState): NormalizedChatMessage[] {
  const cached = sourceRowsCache.get(state);
  if (cached) return cached;
  const expanded = state.expandedGaps?.length ? new Set(state.expandedGaps) : null;
  const segments = state.segments.length <= 1 ? state.segments : orderedSegments(state.segments);
  const batches = expanded
    ? segments.map((segment) => segment.rows.filter((row) => !expanded.has(row.id)))
    : segments.map((segment) => segment.rows);
  const rows = placeLiveRows(mergeBatchesById(
    batches,
    (index) => (segments[index].kind === "snapshot" ? "snapshot" : "delta"),
  ), segments);
  sourceRowsCache.set(state, rows);
  return rows;
}

export function transcriptRows(state: TranscriptState, order: TranscriptOrder = "timestamp"): NormalizedChatMessage[] {
  const rows = transcriptSourceRows(state);
  if (order === "source") return rows;
  const cached = orderedRowsCache.get(state);
  if (cached) return cached;
  const ordered = orderTimelineItems(rows);
  orderedRowsCache.set(state, ordered);
  return ordered;
}

export function transcriptRowCount(state: TranscriptState): number {
  return state.segments.reduce((total, segment) => total + segment.rows.length, 0);
}

function holdsHistoryGap(segment: TranscriptSegment): boolean {
  return segment.pinned === true || segment.rows.some((row) => row.timelineMarker?.kind === "history_gap");
}

/** Ranged segments stay whole so the paging cursor cannot skip evicted rows;
 *  gap-paged segments stay whole so their gap row stays reachable. */
function withRetentionBound(state: TranscriptState, limit: number): TranscriptState {
  let evicted = 0;
  let kept = orderedSegments(state.segments).map((segment) => {
    if (segment.range != null || segment.rows.length <= limit || holdsHistoryGap(segment)) return segment;
    const overflow = segment.rows.length - limit;
    evicted += overflow;
    return { ...segment, rows: segment.rows.slice(overflow) };
  });
  let total = kept.reduce((count, segment) => count + segment.rows.length, 0);
  while (kept.length > 1 && total > limit) {
    const oldest = kept[0];
    if (holdsHistoryGap(oldest) || total - oldest.rows.length < limit) break;
    total -= oldest.rows.length;
    evicted += oldest.rows.length;
    kept = kept.slice(1);
  }
  if (evicted === 0) return state;
  return { ...state, segments: kept, evictedOlder: state.evictedOlder + evicted };
}

function committed(
  state: TranscriptState,
  segments: TranscriptSegment[],
  outcome: TranscriptOutcome,
  limit: number,
): TranscriptResult {
  return {
    state: withRetentionBound({ ...state, segments: orderedSegments(segments) }, limit),
    outcome,
  };
}

function unrangedRows(
  state: TranscriptState,
  placement?: TranscriptSegment["placement"],
): NormalizedChatMessage[] {
  const rows: NormalizedChatMessage[] = [];
  for (const segment of state.segments) {
    if (segment.range == null && segment.placement === placement) rows.push(...segment.rows);
  }
  return rows;
}

/** Update rows already owned by other segments in place so trailing unranged deltas never re-anchor unrelated live rows. */
function applyUnrangedRows(
  state: TranscriptState,
  kind: TranscriptBatchKind,
  incoming: readonly NormalizedChatMessage[],
  placement: TranscriptSegment["placement"],
  mode: ReconcileMode,
): TranscriptSegment[] {
  const isTarget = (segment: TranscriptSegment) =>
    segment.range == null && segment.placement === placement;
  const externalIds = new Set<string>();
  for (const segment of state.segments) {
    if (isTarget(segment)) continue;
    for (const row of segment.rows) externalIds.add(row.id);
  }
  const externalUpdates = new Map<string, NormalizedChatMessage>();
  const targetIncoming: NormalizedChatMessage[] = [];
  for (const row of incoming) {
    if (externalIds.has(row.id)) {
      const prior = externalUpdates.get(row.id);
      externalUpdates.set(row.id, prior ? reconcileRow(prior, row, mode) : row);
    } else {
      targetIncoming.push(row);
    }
  }
  const updatedSegments = externalUpdates.size === 0
    ? state.segments
    : state.segments.map((segment) => {
      if (isTarget(segment)) return segment;
      let changed = false;
      const rows = segment.rows.map((row) => {
        const replacement = externalUpdates.get(row.id);
        if (replacement === undefined || replacement === row) return row;
        changed = true;
        return replacement;
      });
      return changed ? { ...segment, rows } : segment;
    });
  if (targetIncoming.length === 0) return updatedSegments;
  const merged = mergeById(unrangedRows(state, placement), targetIncoming, mode);
  const pinned = state.segments.some((segment) => isTarget(segment) && segment.pinned === true);
  const previous = new Map(state.segments.filter(isTarget).flatMap((segment) => [...(segment.precedes ?? [])]));
  const precedes = placement === "oldest" ? undefined
    : placementBeforeHeld(inServerOrder(incoming), merged, (id) => externalIds.has(id), previous);
  return [
    ...updatedSegments.filter((segment) => !isTarget(segment)),
    { kind, range: null, placement, rows: merged, ...(pinned ? { pinned } : {}), ...(precedes ? { precedes } : {}) },
  ];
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

function stripUnrangedCovered(
  segments: TranscriptSegment[],
  coveredIds: ReadonlySet<string>,
): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const segment of segments) {
    if (segment.range != null || segment.placement === "oldest") {
      out.push(segment);
      continue;
    }
    const rows = segment.rows.filter((row) => !coveredIds.has(row.id));
    const precedes = placementBeforeHeld(segment.rows, rows, (id) => coveredIds.has(id), segment.precedes);
    if (rows.length > 0) out.push({ ...segment, rows, ...(precedes ? { precedes } : {}) });
  }
  return out;
}

/** Retain unseen concurrent live rows across snapshot/unit transitions while bounding growth and respecting gap rebases. */
function collectUnsupersededLiveTail(
  state: TranscriptState,
  unit: "bytes" | "items",
  range: TranscriptRange,
  coveredIds: ReadonlySet<string>,
  disjointJump: boolean,
  limit: number,
): { segment: TranscriptSegment | null; evicted: number } {
  const mismatchedRanged = state.segments.filter(
    (segment) => segment.range != null && rangeUnit(segment.range) !== unit,
  );
  const mismatchedRows = mismatchedRanged.length > 0
    ? mergeBatchesById(mismatchedRanged.map((segment) => segment.rows))
    : [];
  const unsupersededMismatched = trailingAfterCovered(mismatchedRows, coveredIds);

  const unrangedLive = state.segments.filter(
    (segment) => segment.range == null && segment.placement !== "oldest",
  );
  const liveRows = unrangedLive.length > 0
    ? mergeBatchesById(unrangedLive.map((segment) => segment.rows))
    : [];
  const hasPinned = unrangedLive.some((segment) => segment.pinned === true);
  const keepsGap = unrangedLive.some(holdsHistoryGap);
  const snapshotOnlyRebase = unrangedLive.length > 0
    && unrangedLive.every((segment) => segment.kind === "snapshot")
    && range.start > 0
    && liveRows.some((row) => coveredIds.has(row.id));
  const unsupersededUnranged = disjointJump || snapshotOnlyRebase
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
  const precedes = placementBeforeHeld(
    mergeBatchesById([mismatchedRows, liveRows]), rows, (id) => coveredIds.has(id),
    new Map(unrangedLive.flatMap((segment) => [...(segment.precedes ?? [])])),
  );
  return {
    segment: {
      kind: "delta", range: null, rows,
      ...(hasPinned ? { pinned: true } : {}), ...(precedes ? { precedes } : {}),
    },
    evicted,
  };
}

function reduceItems(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number,
): TranscriptResult {
  if (!isRange(batch.range)) return { state, outcome: "rejected_range" };
  const rangeInput = batch.range;
  const oldest = state.segments.filter((segment) => segment.placement === "oldest");
  const sameUnitSegments = state.segments.filter(
    (segment) => segment.range != null && rangeUnit(segment.range) === "items",
  );
  const existingRanges = sameUnitSegments.map((segment) => segment.range as TranscriptRange);
  const sameUnitEnd = existingRanges.length > 0
    ? Math.max(...existingRanges.map((entry) => entry.end))
    : null;
  const disjointJump = batch.kind === "snapshot" && sameUnitEnd != null && sameUnitEnd < rangeInput.start;
  const mode: ReconcileMode = batch.kind === "snapshot" ? "snapshot" : "delta";

  if (batch.kind === "backfill") {
    if (state.segments.some((segment) => segment.range != null && rangeUnit(segment.range) !== "items")) {
      return { state, outcome: "rejected_range" };
    }
    const ranges = [...existingRanges, rangeInput];
    const range: TranscriptRange = {
      unit: "items",
      start: Math.min(...ranges.map((entry) => entry.start)),
      end: Math.max(...ranges.map((entry) => entry.end)),
    };
    const previousSameUnit = sameUnitSegments.length > 0
      ? mergeBatchesById(sameUnitSegments.map((segment) => segment.rows))
      : [];
    const rows = mergeById(ownedRows(batch.authority, batch.rows), previousSameUnit);
    const unrangedLive = state.segments.filter(
      (segment) => segment.range == null && segment.placement !== "oldest",
    );
    return {
      state: { ...state, segments: [...oldest, { kind: "backfill", range, rows }, ...unrangedLive] },
      outcome: "adopted",
    };
  }

  const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), mode);
  if (disjointJump) {
    // Disjoint forward jump: drop stale pre-gap items so backfill pages the missed middle.
    const coveredIds = new Set([
      ...segmentRowIds(oldest),
      ...segmentRowIds(sameUnitSegments),
      ...incoming.map((row) => row.id),
    ]);
    const liveTail = collectUnsupersededLiveTail(state, "items", rangeInput, coveredIds, true, limit);
    return {
      state: {
        ...state,
        segments: [
          ...oldest,
          { kind: "snapshot", range: rangeInput, rows: incoming },
          ...(liveTail.segment ? [liveTail.segment] : []),
        ],
        evictedOlder: state.evictedOlder + liveTail.evicted,
      },
      outcome: "adopted",
    };
  }

  const ranges = [...existingRanges, rangeInput];
  const range: TranscriptRange = {
    unit: "items",
    start: Math.min(...ranges.map((entry) => entry.start)),
    end: Math.max(...ranges.map((entry) => entry.end)),
  };
  const previousSameUnit = sameUnitSegments.length > 0
    ? mergeBatchesById(sameUnitSegments.map((segment) => segment.rows))
    : [];
  const rows = mergeById(previousSameUnit, incoming, mode);
  const coveredIds = new Set([...segmentRowIds(oldest), ...rows.map((row) => row.id)]);
  const liveTail = collectUnsupersededLiveTail(state, "items", range, coveredIds, false, limit);
  return {
    state: {
      ...state,
      segments: [
        ...oldest,
        { kind: batch.kind, range, rows },
        ...(liveTail.segment ? [liveTail.segment] : []),
      ],
      evictedOlder: state.evictedOlder + liveTail.evicted,
    },
    outcome: "adopted",
  };
}

function reduceSnapshot(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number,
): TranscriptResult {
  if (!isRange(batch.range)) {
    const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), "snapshot");
    return committed(
      state,
      applyUnrangedRows(state, "snapshot", incoming, batch.placement, "snapshot"),
      "adopted",
      limit,
    );
  }
  const range = batch.range;
  const unit = rangeUnit(range);
  const sameUnit = (segment: TranscriptSegment) =>
    segment.range != null && rangeUnit(segment.range) === unit;
  // Nothing proves which rows of a segment straddling the window end were
  // re-parsed, so a window landing there (a stale late parse) is refused.
  const straddlesEnd = state.segments.some(
    (segment) => sameUnit(segment)
      && segment.range!.start < range.end
      && range.end < segment.range!.end,
  );
  if (straddlesEnd) return { state, outcome: "rejected_range" };
  const sameUnitSegments = state.segments.filter(sameUnit);
  const sameUnitEnd = sameUnitSegments.length > 0
    ? Math.max(...sameUnitSegments.map((segment) => segment.range!.end))
    : null;
  const disjointJump = sameUnitEnd != null && sameUnitEnd < range.start;
  // Keep archived (`oldest`) segments, newer racing ranged tails of the same unit,
  // and older ranged segments contiguous with `range.start`.
  const archivedOrNewer = state.segments.filter(
    (segment) => (segment.range == null && segment.placement === "oldest")
      || (sameUnit(segment) && segment.range!.start >= range.end),
  );
  const olderCandidates = sameUnitSegments
    .filter((segment) => segment.range!.end <= range.start)
    .sort((left, right) => right.range!.end - left.range!.end);
  let contiguousStart = range.start;
  const contiguousOlder: TranscriptSegment[] = [];
  for (const segment of olderCandidates) {
    if (segment.range!.end < contiguousStart) break;
    contiguousOlder.push(segment);
    contiguousStart = Math.min(contiguousStart, segment.range!.start);
  }
  const snapshotRows = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), "snapshot");
  const keptBase: TranscriptSegment[] = [
    ...archivedOrNewer,
    ...contiguousOlder,
    { kind: "snapshot", range, rows: snapshotRows },
  ];
  const coveredIds = new Set([
    ...segmentRowIds(keptBase),
    ...segmentRowIds(sameUnitSegments),
  ]);
  const liveTail = collectUnsupersededLiveTail(state, unit, range, coveredIds, disjointJump, limit);
  const nextState = liveTail.evicted > 0
    ? { ...state, evictedOlder: state.evictedOlder + liveTail.evicted }
    : state;
  return committed(
    nextState,
    liveTail.segment ? [...keptBase, liveTail.segment] : keptBase,
    "adopted",
    Number.POSITIVE_INFINITY,
  );
}

function reconcileSnapshotRows(
  state: TranscriptState,
  rows: NormalizedChatMessage[],
  mode: ReconcileMode = "delta",
): NormalizedChatMessage[] {
  if (state.segments.length === 0) return rows;
  const previousById = new Map(transcriptSourceRows(state).map(row => [row.id, row]));
  return rows.map(row => {
    const previous = previousById.get(row.id);
    const next = previous ? reconcileRow(previous, row, mode) : row;
    previousById.set(row.id, next);
    return next;
  });
}

function supersedeRows(
  segments: TranscriptSegment[],
  incoming: NormalizedChatMessage[],
): TranscriptSegment[] {
  const incomingIds = new Set(incoming.map(row => row.id));
  const preserved: TranscriptSegment[] = [];
  const superseded: TranscriptSegment[] = [];
  let anchorStart = Number.POSITIVE_INFINITY;
  let anchorEnd = 0;
  for (const segment of segments) {
    const rows = segment.rows.every(row => incomingIds.has(row.id)) ? [] : segment.rows;
    if (rows.length > 0) {
      preserved.push({ ...segment, rows });
    } else if (segment.range != null) {
      if (superseded.length === 0) superseded.push({ ...segment, rows });
      anchorStart = Math.min(anchorStart, segment.range.start);
      anchorEnd = Math.max(anchorEnd, segment.range.end);
    }
  }
  const anchor = superseded[0];
  return anchor == null ? preserved : [
    ...preserved,
    { ...anchor, range: { ...anchor.range, start: anchorStart, end: anchorEnd } },
  ];
}

function reduceDelta(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number,
): TranscriptResult {
  if (!isRange(batch.range)) {
    const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), "delta");
    return committed(
      state,
      applyUnrangedRows(state, "delta", incoming, undefined, "delta"),
      "adopted",
      limit,
    );
  }
  const range = batch.range;
  if (state.segments.some((segment) => segment.range != null && rangeUnit(segment.range) !== "bytes")) {
    return { state, outcome: "recover_gap" };
  }
  const end = transcriptCommittedEnd(state);
  if (end != null) {
    if (range.end <= end) return { state, outcome: "ignored_stale" };
    if (range.start > end) return { state, outcome: "recover_gap" };
  }
  const overlaps = end != null && range.start < end;
  const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), "delta");
  const incomingIds = new Set(incoming.map((row) => row.id));
  const baseSegments = stripUnrangedCovered(state.segments, incomingIds);
  const preserved = overlaps ? supersedeRows(baseSegments, incoming) : baseSegments;
  return committed(
    state,
    [...preserved, { kind: "delta", range, rows: incoming }],
    "adopted",
    limit,
  );
}

function reduceBackfill(state: TranscriptState, batch: TranscriptBatch): TranscriptResult {
  if (!isRange(batch.range)) return { state, outcome: "rejected_range" };
  const range = batch.range;
  const unit = rangeUnit(range);
  if (state.segments.some((segment) => segment.range != null && rangeUnit(segment.range) !== unit)) {
    return { state, outcome: "rejected_range" };
  }
  const oldest = transcriptBackfillCursor(state);
  if (oldest != null && range.end > oldest) return { state, outcome: "rejected_range" };
  // Paging older never evicts: the bound applies to tail growth only.
  return {
    state: {
      ...state,
      segments: orderedSegments([
        ...state.segments,
        { kind: "backfill", range, rows: ownedRows(batch.authority, batch.rows) },
      ]),
      evictedOlder: Math.max(0, state.evictedOlder - batch.rows.length),
    },
    outcome: "adopted",
  };
}

/** Put the older page behind a history-gap row where that row stood. */
export function expandTranscriptGap(
  state: TranscriptState,
  gapId: string,
  page: readonly NormalizedChatMessage[],
): TranscriptResult {
  const index = state.segments.findIndex((segment) => segment.rows.some((row) => row.id === gapId));
  if (index < 0 || state.expandedGaps?.includes(gapId)) return { state, outcome: "ignored_stale" };
  const rows = state.authority ? ownedRows(state.authority, page) : [...page];
  const segments = state.segments.map((segment, at) => {
    if (at !== index) return segment;
    const gap = segment.rows.findIndex((row) => row.id === gapId);
    return { ...segment, pinned: true, rows: [...segment.rows.slice(0, gap), ...rows, ...segment.rows.slice(gap + 1)] };
  });
  return {
    state: { ...state, segments, expandedGaps: [...(state.expandedGaps ?? []), gapId] },
    outcome: "adopted",
  };
}

/** Byte ranges decide window adoption; source IDs decide row identity. */
export function reduceTranscript(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number = TRANSCRIPT_RETENTION_LIMIT,
): TranscriptResult {
  if (batch.range != null && !isRange(batch.range)) {
    return { state, outcome: "rejected_range" };
  }
  if (batch.rows.length === 0) {
    const emptySnapshotOverHistory = batch.kind === "snapshot" && transcriptRowCount(state) > 0;
    if (emptySnapshotOverHistory || batch.range == null || batch.range.start === batch.range.end) {
      return { state, outcome: "ignored_empty" };
    }
  }
  if (state.authority != null && !sameAuthority(state.authority, batch.authority)) {
    const rotated = reduceTranscript(
      { ...createTranscriptState(), authority: batch.authority },
      batch,
      limit,
    );
    if (rotated.outcome !== "adopted") return { state, outcome: rotated.outcome };
    return { state: rotated.state, outcome: "rotated" };
  }
  if (batch.rows.some(row => row.inheritedFromSessionId != null)
    && state.segments.some(segment => segment.range != null && segment.range.end > 0
      && segment.rows.some(row => row.inheritedFromSessionId == null))) {
    return { state, outcome: "ignored_stale" };
  }
  const ownMaterialized = batch.range != null && batch.range.end > batch.range.start
    && (batch.kind === "snapshot" || (batch.kind === "delta" && batch.range.start === 0))
    && batch.rows.length > 0
    && batch.rows.every(row => row.inheritedFromSessionId == null);
  const segments = ownMaterialized
    ? state.segments.map(segment => ({
      ...segment, rows: segment.rows.filter(row => row.inheritedFromSessionId == null),
    }))
    : state.segments;
  const based: TranscriptState = { ...state, segments, authority: batch.authority };
  if (batch.placement === "oldest" && batch.range == null) {
    return reduceSnapshot(based, batch, limit);
  }
  if (batch.range?.unit === "items") {
    return reduceItems(based, batch, limit);
  }
  if (batch.kind === "snapshot") return reduceSnapshot(based, batch, limit);
  if (batch.kind === "delta") return reduceDelta(based, batch, limit);
  return reduceBackfill(based, batch);
}

export interface TranscriptProjection {
  rows: NormalizedChatMessage[];
  /** Sends still awaiting their source echo. */
  pending: ChatSend[];
  /** Echo identity of every send reconciled against this transcript. */
  echoes: Map<string, SendEcho>;
  /** Sends whose exact record lies in older history this window has not loaded. */
  outside: ReadonlySet<string>;
}

function finiteTimeMs(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function rowTimeMs(row: NormalizedChatMessage): number | null {
  let oldest = timestampMs(row.timestamp);
  for (const candidate of [finiteTimeMs(row.toolStartedAtMs), finiteTimeMs(row.toolCompletedAtMs)]) {
    if (candidate != null && (oldest == null || candidate < oldest)) oldest = candidate;
  }
  return oldest;
}

/** Boundary of loaded own-session history while older history of it is still unloaded. */
function unloadedHistoryWindow(
  state: TranscriptState, rows: readonly NormalizedChatMessage[],
): UnloadedHistoryWindow | null {
  const session = state.authority?.sourceSessionId;
  const backfillCursor = transcriptBackfillCursor(state);
  if (session == null || ((backfillCursor ?? 0) <= 0 && state.evictedOlder === 0)) return null;
  let oldest: number | null = null;
  let hasOwnRow = false;
  for (const row of rows) {
    if (row.sourceSessionId !== session || row.inheritedFromSessionId != null) continue;
    hasOwnRow = true;
    const at = rowTimeMs(row);
    if (at != null && (oldest == null || at < oldest)) oldest = at;
  }
  const byteStart = transcriptOffsetKind(state) === "bytes" && backfillCursor != null && backfillCursor > 0
    ? backfillCursor : null;
  if (oldest == null && byteStart == null && !hasOwnRow) return null;
  return { startMs: oldest, byteStart, untimed: hasOwnRow && oldest == null };
}

export function projectTranscript(
  state: TranscriptState,
  sends: readonly ChatSend[] = [],
  order: TranscriptOrder = "timestamp",
): TranscriptProjection {
  const sourceSession = state.authority?.sourceSessionId;
  const ownInput = (row: NormalizedChatMessage) => sourceSession != null && row.sourceSessionId === sourceSession
    && row.inheritedFromSessionId == null && row.type === "user";
  const loadedRows = transcriptSourceRows(state);
  const providerIds = new Set<string>();
  const inputTimes = new Map<string, string | undefined>();
  let needsRewrite = false;
  for (const row of loadedRows) {
    if (!ownInput(row)) continue;
    inputTimes.set(row.id, row.timestamp);
    if (row.runtimeSourceItemId && row.runtimeSourceItemId !== row.id) {
      providerIds.add(row.runtimeSourceItemId);
      needsRewrite = true;
    }
  }
  const committedRows = needsRewrite
    ? loadedRows.flatMap(row => {
      if (!ownInput(row)) return [row];
      if (providerIds.has(row.id)) return [];
      const timestamp = row.runtimeSourceItemId && inputTimes.get(row.runtimeSourceItemId);
      return [timestamp && timestamp !== row.timestamp ? { ...row, timestamp } : row];
    })
    : loadedRows;
  const rowStarts = new Map<string, number>();
  if (sends.some(send => send.echoBoundary?.endOffset != null)) {
    for (const segment of orderedSegments(state.segments)) {
      if (segment.range == null || segment.range.unit === "items") continue;
      for (const row of segment.rows) rowStarts.set(row.id, Math.min(rowStarts.get(row.id) ?? Infinity, segment.range.start));
    }
  }
  const { echoes, pending, outside } = sends.length > 0
    ? reconcileSends(sends, committedRows, state.authority, rowStarts, unloadedHistoryWindow(state, committedRows))
    : { echoes: new Map<string, SendEcho>(), pending: [] as ChatSend[], outside: new Set<string>() };
  const orderedCommittedRows = order === "source"
    ? committedRows
    : (committedRows === loadedRows ? transcriptRows(state, order) : orderTimelineItems(committedRows));
  const projectedCommittedRows = projectTranscriptParts(orderedCommittedRows, sends, sourceSession);
  if (order === "source") {
    return { rows: placePendingSends(projectedCommittedRows, pending), pending, echoes, outside };
  }
  const structuredWindow = state.segments.some(segment => segment.range?.unit === "items");
  const structuredItems = new Set(sends.flatMap(({ matchedRow }) => {
    const record = matchedRow?.source.record;
    return record?.kind === "structured" && record.thread_id === sourceSession
      && matchedRow?.source.source_session_id === sourceSession ? [record.item_id] : [];
  }));
  const orderedRows = placeQueuedRows(projectedCommittedRows, row => ownInput(row) && (
    structuredWindow || row.runtimeSourceItemId != null || structuredItems.has(row.id)
  ));
  return { rows: placePendingSends(orderedRows, pending), pending, echoes, outside };
}

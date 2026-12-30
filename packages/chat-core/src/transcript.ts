import { withoutRepeatedCommands } from "./commandEcho";
import { foldCompactionRows, followsCompactCommand } from "./compactionFold";
import { projectTranscriptParts } from "./messageParts";
import { placePendingSends } from "./sendPlacement";
import { placeQueuedRows } from "./queuedPlacement";
import { inputFlowPlacement, storedTwinId } from "./inputFlowPlacement";
import { inServerOrder, mergeBatchesById, mergeOldestArchivedRows, reconcileRow, type ReconcileMode } from "./merge";
import { matchesMatchedRow, reconcileSends, sendIsPositivelyOutside, type ChatSend, type SendEcho, type UnloadedHistoryWindow } from "./sendOrder";
import { timestampMs } from "./time";
import { orderTimelineItems } from "./timelineOrder";
import { isRoutedInput, orderTiedRoutes } from "./routedPresentation";
import { refillShedPage } from "./transcriptReading";
import { indexTranscriptTimeSlots } from "./transcriptTimeSlots";
import {
  collectUnsupersededLiveTail,
  dropStaleRunningOlderSegments,
  maxRowTimestampMs,
  mergeLiveItemPositions,
  mergeUnrangedRows,
  nextLastKnownEnd,
  parseItemCountingCursor,
  pruneLiveItemPositions,
  reduceItemBatch,
  retainSegmentsInRealOrder,
  type ItemCountingCursor,
  type LiveItemPosition,
} from "./transcriptItemCursor";
import { rememberTranscriptProjection, tryProjectTailDelta, trySeedTailDeltaCache } from "./transcriptTailCache";
import type { NormalizedChatMessage } from "./types";

export { parseItemCountingCursor, type ItemCountingCursor };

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
  /** Where the server put live rows that another segment's rows follow, by row id. */
  places?: ReadonlyMap<string, ServerPlace>;
  /** Count of leading live rows after which one unseen stored user turn landed (still current turn). */
  turnStartedBefore?: number;
  /** Count of leading live rows proven from a finished prior turn (a later stored user turn landed after their turn). */
  settledBefore?: number;
  /** The rows went back to disk while older history is read; `range` says which page brings them back. */
  shed?: boolean;
  /** First and last row of a shed page, which must be in the page that comes back for it. */
  shedEnds?: { first?: string; last?: string };
  /** Per-row item counting metadata for unranged live deltas. */
  itemPositions?: ReadonlyMap<string, LiveItemPosition>;
  rows: NormalizedChatMessage[];
}

export interface TranscriptState {
  authority: TranscriptAuthority | null;
  segments: TranscriptSegment[];
  /** Rows dropped off the top by the retention bound. */
  evictedOlder: number;
  /** Offsets of stored pages the bound dropped. With no page left, older history is read from the source's end. */
  detachedUnit?: "bytes" | "items";
  /** Highest known source end for the active ranged unit, retained even when older ranged segments are evicted. */
  lastKnownEnd?: { unit: "bytes" | "items"; end: number };
  /** Active counting epoch for `unit: "items"` segments; a new epoch rotates the item window. */
  itemEpoch?: string;
  /** History-gap rows already replaced by their older page; a re-sent copy stays hidden. */
  expandedGaps?: readonly string[];
}

export function transcriptOffsetKind(state: TranscriptState): "bytes" | "items" {
  return transcriptCursorUnit(state) ?? "bytes";
}

function transcriptCursorUnit(state: TranscriptState): "bytes" | "items" | undefined {
  const ranged = state.segments.filter(segment => segment.range != null);
  if (ranged.length === 0) return state.detachedUnit;
  return ranged.some(segment => segment.range!.unit === "items") ? "items" : "bytes";
}

export interface TranscriptBatch {
  kind: TranscriptBatchKind;
  authority: TranscriptAuthority;
  range: TranscriptRange | null;
  placement?: "oldest";
  /** Optional counting cursor for `unit: "items"` snapshots and runtime live deltas. */
  itemCursor?: ItemCountingCursor | null;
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
  archived = false,
): NormalizedChatMessage[] {
  const sourceSessionId = authority.sourceSessionId ?? undefined;
  return rows.map((row) => {
    if (archived) {
      if (row.sourceRecord?.kind === "structured" && row.sourceRecord.thread_id) {
        return { ...row, sourceSessionId: row.sourceRecord.thread_id, archivedSourceItemId: row.archivedSourceItemId ?? row.sourceRecord.item_id };
      }
      const keyed = /^provider-session:\d+:[0-9a-f]{16}:(.+)$/.exec(row.id);
      if (keyed) return { ...row, archivedSourceItemId: keyed[1] };
      const identity = /^provider-session:(?:visit:[^:]+:)?([^:]+):(.+)$/.exec(row.id);
      if (identity) return { ...row, sourceSessionId: identity[1], archivedSourceItemId: identity[2] };
    }
    return row.sourceSessionId != null ? row : { ...row, sourceSessionId };
  });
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

/** A backfill position past every source; the host answers with the page that ends at the source's end. */
export const SOURCE_END = Number.MAX_SAFE_INTEGER;

/** Earliest loaded source position for `chat_backfill`. */
export function transcriptBackfillCursor(state: TranscriptState): number | null {
  let start: number | null = null;
  for (const segment of state.segments) {
    if (segment.range == null) continue;
    const candidate = segment.range;
    if (start == null || candidate.start < start) start = candidate.start;
  }
  return start ?? (state.detachedUnit ? SOURCE_END : null);
}

function orderedSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  return [...segments].sort((left, right) => {
    if (left.placement !== right.placement) return left.placement === "oldest" ? -1 : 1;
    const leftStart = left.range?.start ?? Number.MAX_SAFE_INTEGER;
    const rightStart = right.range?.start ?? Number.MAX_SAFE_INTEGER;
    return leftStart - rightStart;
  });
}

/** A row's place in one batch of the server: everything from `next` on in `order` comes after it. */
export interface ServerPlace {
  order: readonly string[];
  next: number;
  /** Index in `order` of the nearest earlier row another segment held, or `-1` when none preceded it. */
  prev: number;
  /** Index in `order` of the nearest later row another segment held; while it is unloaded, so is this place. */
  held: number;
}

/** What is known from the last batch stays, unless the new one names a held row closer to this one. */
function closerPlace(previous: ServerPlace | undefined, place: ServerPlace | undefined): ServerPlace | undefined {
  if (!previous || !place) return place ?? previous;
  const at = previous.order.indexOf(place.order[place.held], previous.next);
  if (at >= 0 && at < previous.held) return place;
  if (at === previous.held && (place.prev >= 0 || previous.prev < 0)) return place;
  return previous;
}

/** Notes for each of `kept` what the server put around it, when that includes a row another segment holds. */
function serverPlaces(
  ordered: readonly NormalizedChatMessage[],
  kept: readonly NormalizedChatMessage[],
  isHeld: (id: string) => boolean,
  previous?: ReadonlyMap<string, ServerPlace>,
): ReadonlyMap<string, ServerPlace> | undefined {
  const order: string[] = [];
  const startOf = new Map<string, number>();
  const next = new Map<string, number>();
  for (const row of ordered) {
    startOf.set(row.id, order.length);
    const twin = storedTwinId(row);
    if (twin) order.push(twin);
    order.push(row.id);
    next.set(row.id, order.length);
  }
  const prevHeld = new Array<number>(order.length + 1).fill(-1);
  for (let index = 0; index < order.length; index += 1) {
    prevHeld[index + 1] = isHeld(order[index]) ? index : prevHeld[index];
  }
  const nextHeld = new Array<number>(order.length + 1).fill(-1);
  for (let index = order.length - 1; index >= 0; index -= 1) {
    nextHeld[index] = isHeld(order[index]) ? index : nextHeld[index + 1];
  }
  const places = new Map<string, ServerPlace>();
  for (const row of kept) {
    const at = next.get(row.id);
    const before = startOf.get(row.id);
    const held = at === undefined ? -1 : nextHeld[at];
    const prev = before === undefined ? -1 : prevHeld[before];
    const place = closerPlace(previous?.get(row.id), held < 0 ? undefined : { order, next: at!, prev, held });
    if (place) places.set(row.id, place);
  }
  return places.size > 0 ? places : undefined;
}

function isLiveSegment(segment: TranscriptSegment): boolean {
  return segment.range == null && segment.placement !== "oldest";
}

/** Finished historical dividers (compaction, interrupted); never messages, replies, thinking, tools, questions or approvals. */
function isHistoricalDivider(row: NormalizedChatMessage): boolean {
  return row.type === "system" && (
    row.timelineMarker?.kind === "context_compaction"
    || row.systemSubtype === "compact_boundary"
    || row.systemSubtype === "turn_interrupted"
    || row.systemSubtype === "turn_aborted"
  );
}

function placeHistoricalDividers(rows: NormalizedChatMessage[], hasEarlierHistory: boolean): NormalizedChatMessage[] {
  let ordered = rows;
  for (let index = 0; index < ordered.length; index += 1) {
    const row = ordered[index];
    if (!isHistoricalDivider(row)) continue;
    const at = timestampMs(row.timestamp);
    if (at === null) continue;

    const start = followsCompactCommand(row, ordered[index - 1]) ? index - 1 : index;
    let slot = start;
    let previous = start - 1;
    for (; previous >= 0; previous -= 1) {
      const candidate = ordered[previous];
      if (candidate.sourceSessionId !== row.sourceSessionId || candidate.inheritedFromSessionId !== row.inheritedFromSessionId
        || candidate.timelineMarker?.kind === "history_gap") break;
      const candidateAt = timestampMs(candidate.timestamp);
      if (candidateAt === null) continue;
      if (candidateAt <= at) break;
      slot = previous;
    }
    if (slot === start) continue;
    if (ordered === rows) ordered = rows.slice();
    const block = ordered.splice(start, index - start + 1);
    if (previous < 0 && hasEarlierHistory) index -= block.length;
    else ordered.splice(slot, 0, ...block);
  }
  return ordered;
}

/** Finished runtime_warning notices only (a later stored user turn followed their turn); never current-turn or interactive rows. */
function isFinishedRuntimeNotice(
  row: NormalizedChatMessage,
  segment: TranscriptSegment,
  index: number,
  placePrecedesFinishedTurn: boolean,
): boolean {
  if (row.type !== "system" || row.systemSubtype !== "runtime_warning") return false;
  return placePrecedesFinishedTurn || index < (segment.settledBefore ?? 0);
}

/** Puts each live row before the nearest loaded row the server ordered after it. */
function placeLiveRows(
  rows: NormalizedChatMessage[],
  segments: readonly TranscriptSegment[],
): NormalizedChatMessage[] {
  const live = segments.filter(isLiveSegment);
  if (live.length === 0 || live.length === segments.length) return rows;
  const held = segmentRowIds(segments.filter(segment => !isLiveSegment(segment)));
  const slots = new Map<string, number>();
  const results = new Map<string, number>();
  const heldTimed: Array<{ slot: number; at: number }> = [];
  const activeTimes = new Map<string | undefined, typeof heldTimed>();
  let lastStoredUserSlot = -1;
  rows.forEach((row, slot) => {
    if (!held.has(row.id)) return;
    slots.set(row.id, slot);
    if (row.type === "user") lastStoredUserSlot = slot;
    if (row.type === "tool_result" && row.toolId) results.set(row.toolId, slot);
    const at = timestampMs(row.timestamp);
    if (at === null) return;
    const timedSlot = { slot, at };
    heldTimed.push(timedSlot);
    if (row.archivedSourceItemId != null) return;
    const session = activeTimes.get(row.sourceSessionId);
    if (session) session.push(timedSlot);
    else activeTimes.set(row.sourceSessionId, [timedSlot]);
  });
  const activeTimeIndexes = new Map<string | undefined, ReturnType<typeof indexTranscriptTimeSlots>>();
  const slotByTime = (row: NormalizedChatMessage, floor: number, routed: boolean): number => {
    const at = timestampMs(row.timestamp);
    if (at === null) return Number.POSITIVE_INFINITY;
    if (routed) {
      let index = activeTimeIndexes.get(row.sourceSessionId);
      if (!index) {
        index = indexTranscriptTimeSlots(activeTimes.get(row.sourceSessionId) ?? []);
        activeTimeIndexes.set(row.sourceSessionId, index);
      }
      return index(floor, at);
    }
    for (const entry of heldTimed) {
      if (entry.slot >= floor && entry.at > at) return entry.slot;
    }
    return Number.POSITIVE_INFINITY;
  };
  const nearest = new Map<readonly string[], number[]>();
  const prevNearest = new Map<readonly string[], number[]>();
  const slotAfter = (place: ServerPlace | undefined): number => {
    if (!place) return Number.POSITIVE_INFINITY;
    let found = nearest.get(place.order);
    if (!found) {
      found = new Array<number>(place.order.length + 1).fill(Number.POSITIVE_INFINITY);
      for (let index = place.order.length - 1; index >= 0; index -= 1) {
        found[index] = slots.get(place.order[index]) ?? found[index + 1];
      }
      nearest.set(place.order, found);
    }
    return found[place.next];
  };
  const slotBefore = (place: ServerPlace | undefined): number => {
    if (!place || place.prev < 0) return 0;
    let found = prevNearest.get(place.order);
    if (!found) {
      found = new Array<number>(place.order.length + 1).fill(0);
      for (let index = 0; index < place.order.length; index += 1) {
        const slot = slots.get(place.order[index]);
        found[index + 1] = slot !== undefined ? slot + 1 : found[index];
      }
      prevNearest.set(place.order, found);
    }
    return found[place.prev + 1];
  };
  const target = new Map<string, number>();
  const flowPlacement = inputFlowPlacement(rows, held, slots);
  const timedRoutes = new Map<string, number>();
  for (const segment of live) {
    const minSlot = new Array<number>(segment.rows.length).fill(0);
    let floor = 0;
    for (let index = 0; index < segment.rows.length; index += 1) {
      minSlot[index] = floor;
      const row = segment.rows[index];
      const twin = storedTwinId(row);
      const anchor = slots.get(row.id)
        ?? (twin ? slots.get(twin) : undefined)
        ?? (row.type === "tool_call" && row.toolId ? results.get(row.toolId) : undefined);
      if (anchor !== undefined && anchor + 1 > floor) floor = anchor + 1;
    }
    let following = Number.POSITIVE_INFINITY;
    for (let index = segment.rows.length - 1; index >= 0; index -= 1) {
      const row = segment.rows[index];
      const twin = storedTwinId(row);
      const loaded = slots.get(row.id);
      const copy = (twin ? slots.get(twin) : undefined)
        ?? (row.type === "tool_call" && row.toolId ? results.get(row.toolId) : undefined);
      const place = segment.places?.get(row.id);
      const byPlace = slotAfter(place);
      following = loaded ?? copy ?? Math.min(following, byPlace);
      if (loaded !== undefined) continue;
      const flowSlot = flowPlacement(row, byPlace);
      if (copy === undefined && flowSlot !== undefined) {
        target.set(row.id, flowSlot);
        continue;
      }
      const hostBefore = slotBefore(place);
      const lowerBound = Math.max(minSlot[index], hostBefore);
      const placeFinished = Number.isFinite(byPlace) && byPlace < lastStoredUserSlot;
      const unanchoredRoute = isRoutedInput(row) && place == null && !Number.isFinite(following);
      // The folded command and divider need to reach chronological placement together.
      const canPlaceByTime = unanchoredRoute || (isHistoricalDivider(row) && !followsCompactCommand(row, segment.rows[index - 1]))
        || (isFinishedRuntimeNotice(row, segment, index, placeFinished) && !(Number.isFinite(byPlace) && hostBefore > 0));
      const timeSlot = canPlaceByTime ? slotByTime(row, lowerBound, unanchoredRoute) : Number.POSITIVE_INFINITY;
      const placedAt = Math.min(following, timeSlot);
      if (Number.isFinite(placedAt)) {
        target.set(row.id, placedAt);
        const time = unanchoredRoute ? timestampMs(row.timestamp) : null;
        if (time !== null) timedRoutes.set(row.id, time);
      }
    }
  }
  if (target.size === 0) return rows;
  const placed = new Map<number, NormalizedChatMessage[]>();
  rows.forEach(row => {
    const at = target.get(row.id);
    if (at === undefined) {
      return;
    }
    const group = placed.get(at);
    if (group) group.push(row);
    else placed.set(at, [row]);
  });
  return rows.flatMap((row, slot) => {
    const rest = target.has(row.id) ? [] : [row];
    const group = placed.get(slot);
    if (!group) return rest;
    const routes = group.filter(candidate => timedRoutes.has(candidate.id)).sort((left, right) =>
      timedRoutes.get(left.id)! - timedRoutes.get(right.id)!);
    let next = 0;
    return [...group.map(candidate => timedRoutes.has(candidate.id) ? routes[next++] : candidate), ...rest];
  }).concat(placed.get(rows.length) ?? []);
}

/** Live rows that stand among pages the window does not hold now: kept, but not shown until a page places them. */
function unplacedLiveRows(
  state: TranscriptState,
  routedTwins: ReadonlyMap<string, NormalizedChatMessage>,
): ReadonlySet<string> {
  const unplaced = new Set<string>();
  const cursor = transcriptBackfillCursor(state);
  const unloaded = cursor != null ? cursor > 0 || state.segments.some((segment) => segment.shed) : state.evictedOlder > 0;
  const live = state.segments.filter(isLiveSegment);
  if (live.length === 0) return unplaced;
  const loaded = segmentRowIds(state.segments);
  const storedSegments = orderedSegments(state.segments.filter((segment) => !isLiveSegment(segment)));
  const stored = segmentRowIds(storedSegments);
  const flowPlacement = inputFlowPlacement(storedSegments.flatMap(segment => segment.rows), stored, new Map());
  const responseFlows = new Set(state.segments.flatMap(segment => segment.rows)
    .filter(row => row.type !== "user" && row.toolFlowId != null)
    .map(row => JSON.stringify([row.sourceSessionId, row.inheritedFromSessionId, row.toolFlowId])));
  const storedOrdinal = new Map<string, number>();
  let lastStoredUserOrd = -1;
  let ord = 0;
  let firstStoredTime: number | null = null;
  for (const segment of storedSegments) {
    if (segment.placement === "oldest") continue;
    for (const row of segment.rows) {
      storedOrdinal.set(row.id, ord);
      if (row.type === "user") lastStoredUserOrd = ord;
      ord += 1;
      const at = timestampMs(row.timestamp);
      if (at !== null && (firstStoredTime === null || at < firstStoredTime)) firstStoredTime = at;
    }
  }
  for (const segment of live) {
    for (let index = 0; index < segment.rows.length; index += 1) {
      const row = segment.rows[index];
      const twin = storedTwinId(row);
      if (stored.has(row.id) || (twin != null && stored.has(twin))) continue;
      if (flowPlacement(row) !== undefined) continue;
      if (storedSegments.length > 0 && twin != null && row.inputMidTurn != null
        && !responseFlows.has(JSON.stringify([row.sourceSessionId, row.inheritedFromSessionId, row.toolFlowId]))) {
        unplaced.add(row.id);
        continue;
      }
      if (!unloaded) continue;
      const place = segment.places?.get(row.id);
      if (place && !loaded.has(place.order[place.held])) {
        unplaced.add(row.id);
        continue;
      }
      // Host order placed a loaded stored row before this row, so it belongs inside the loaded page.
      if (place && place.prev >= 0 && stored.has(place.order[place.prev])) continue;
      const heldOrd = place ? storedOrdinal.get(place.order[place.held]) : undefined;
      const placeFinished = heldOrd !== undefined && heldOrd < lastStoredUserOrd;
      if (firstStoredTime !== null && (isRoutedInput(row) || routedTwins.has(row.id) || isHistoricalDivider(row)
        || isFinishedRuntimeNotice(row, segment, index, placeFinished))) {
        const at = timestampMs(row.timestamp);
        if (at !== null && at < firstStoredTime) unplaced.add(row.id);
      }
    }
  }
  return unplaced;
}

const sourceRowsCache = new WeakMap<TranscriptState, NormalizedChatMessage[]>();
const orderedRowsCache = new WeakMap<TranscriptState, NormalizedChatMessage[]>();

/** Provider IDs reconcile across source windows, with the newest occurrence supplying content. */
export function transcriptSourceRows(state: TranscriptState): NormalizedChatMessage[] {
  const cached = sourceRowsCache.get(state);
  if (cached) return cached;
  const expanded = state.expandedGaps?.length ? new Set(state.expandedGaps) : null;
  const segments = state.segments.length <= 1 ? state.segments : orderedSegments(state.segments);
  const batches = expanded
    ? segments.map((segment) => segment.rows.filter((row) => !expanded.has(row.id)))
    : segments.map((segment) => segment.rows);
  const merged = mergeBatchesById(
    batches,
    (index) => (segments[index].kind === "snapshot" ? "snapshot" : "delta"),
  );
  const folded = foldCompactionRows(withoutRepeatedCommands(placeLiveRows(merged, segments)));
  const cursor = transcriptBackfillCursor(state);
  const rows = placeHistoricalDividers(folded, cursor == null ? state.evictedOlder > 0 : cursor > 0);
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

/** Ranged segments stay whole so the paging cursor cannot skip evicted rows;
 *  gap-paged segments stay whole so their gap row stays reachable. */
function withRetentionBound(state: TranscriptState, limit: number, reading = false): TranscriptState {
  const result = retainSegmentsInRealOrder(
    orderedSegments(state.segments),
    limit,
    reading,
    state.lastKnownEnd,
  );
  if (result.evicted === 0) return state;
  return {
    ...state,
    segments: result.segments,
    evictedOlder: state.evictedOlder + result.evicted,
    detachedUnit: result.detachedUnit ?? transcriptCursorUnit(state),
    ...(result.lastKnownEnd ? { lastKnownEnd: result.lastKnownEnd } : {}),
  };
}

function committed(
  state: TranscriptState,
  segments: TranscriptSegment[],
  outcome: TranscriptOutcome,
  limit: number,
  reading = false,
): TranscriptResult {
  return {
    state: withRetentionBound({ ...state, segments: orderedSegments(segments) }, limit, reading),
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
  itemCursor?: ItemCountingCursor | null,
): TranscriptSegment[] {
  const isTarget = (segment: TranscriptSegment) =>
    segment.range == null && segment.placement === placement;
  const externalIds = new Set<string>();
  for (const segment of state.segments) {
    if (isTarget(segment)) continue;
    for (const row of segment.rows) externalIds.add(row.id);
  }
  const newestItemsEnd = itemCursor?.end != null && state.itemEpoch != null && itemCursor.epoch === state.itemEpoch
    ? state.segments.reduce(
      (max, segment) => (segment.range?.unit === "items" && segment.range.end > max ? segment.range.end : max),
      state.lastKnownEnd?.unit === "items" ? state.lastKnownEnd.end : -1,
    )
    : -1;
  const stalePreWindowItem = newestItemsEnd >= 0 && itemCursor!.end! <= newestItemsEnd;
  const externalUpdates = new Map<string, NormalizedChatMessage>();
  const targetIncoming: NormalizedChatMessage[] = [];
  for (const row of incoming) {
    if (externalIds.has(row.id)) {
      const prior = externalUpdates.get(row.id);
      externalUpdates.set(row.id, prior ? reconcileRow(prior, row, mode) : row);
    } else if (!stalePreWindowItem) {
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
  const targetSegments = state.segments.filter(isTarget);
  const previous = new Map(targetSegments.flatMap((segment) => [...(segment.places ?? [])]));
  const incomingOrdered = inServerOrder(incoming);
  const merged = placement === "oldest"
    ? mergeOldestArchivedRows(unrangedRows(state, placement), targetIncoming, mode)
    : mergeUnrangedRows(unrangedRows(state, placement), incomingOrdered, targetIncoming, previous, externalIds, mode);
  const pinned = state.segments.some((segment) => isTarget(segment) && segment.pinned === true);
  const previousTurnStarted = Math.min(
    merged.length,
    targetSegments.reduce((max, segment) => Math.max(max, segment.turnStartedBefore ?? 0), 0),
  );
  const previousSettled = Math.min(
    merged.length,
    targetSegments.reduce((max, segment) => Math.max(max, segment.settledBefore ?? 0), 0),
  );
  const places = placement === "oldest" ? undefined
    : serverPlaces(incomingOrdered, merged, (id) => externalIds.has(id), previous);
  const itemPositions = placement === "oldest" ? undefined
    : mergeLiveItemPositions(targetSegments, targetIncoming, merged, itemCursor);
  return [
    ...updatedSegments.filter((segment) => !isTarget(segment)),
    {
      kind, range: null, placement, rows: merged,
      ...(pinned ? { pinned } : {}),
      ...(places ? { places } : {}),
      ...(itemPositions ? { itemPositions } : {}),
      ...(previousTurnStarted > 0 ? { turnStartedBefore: previousTurnStarted } : {}),
      ...(previousSettled > 0 ? { settledBefore: previousSettled } : {}),
    },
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

function stripUnrangedCovered(
  segments: TranscriptSegment[],
  coveredIds: ReadonlySet<string>,
  incomingUserIds: ReadonlySet<string>,
): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const segment of segments) {
    if (segment.range != null || segment.placement === "oldest") {
      out.push(segment);
      continue;
    }
    const priorSettled = segment.settledBefore ?? 0;
    const priorStarted = Math.max(priorSettled, segment.turnStartedBefore ?? 0);
    const segmentIds = new Set(segment.rows.map((row) => row.id));
    let unseenUserCount = 0;
    for (const id of incomingUserIds) {
      if (!segmentIds.has(id)) unseenUserCount += 1;
    }
    let keptSettled = 0;
    let keptStarted = 0;
    const rows: NormalizedChatMessage[] = [];
    for (let index = 0; index < segment.rows.length; index += 1) {
      const row = segment.rows[index];
      if (coveredIds.has(row.id)) continue;
      rows.push(row);
      if (index < priorSettled) keptSettled += 1;
      if (index < priorStarted) keptStarted += 1;
    }
    // The first unseen user row starts this turn; a later user turn settles prior turns' notices.
    const settledBefore = unseenUserCount >= 2 ? rows.length : unseenUserCount === 1 ? keptStarted : keptSettled;
    const turnStartedBefore = unseenUserCount >= 1 ? rows.length : keptStarted;
    const places = serverPlaces(segment.rows, rows, (id) => coveredIds.has(id), segment.places);
    const itemPositions = pruneLiveItemPositions(segment.itemPositions, rows);
    if (rows.length > 0) {
      const nextSegment: TranscriptSegment = { ...segment, rows, ...(places ? { places } : {}) };
      if (itemPositions) nextSegment.itemPositions = itemPositions;
      else delete nextSegment.itemPositions;
      if (turnStartedBefore > 0) nextSegment.turnStartedBefore = turnStartedBefore;
      else delete nextSegment.turnStartedBefore;
      if (settledBefore > 0) nextSegment.settledBefore = settledBefore;
      else delete nextSegment.settledBefore;
      out.push(nextSegment);
    }
  }
  return out;
}

function reduceItems(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number,
): TranscriptResult {
  if (!isRange(batch.range)) return { state, outcome: "rejected_range" };
  return reduceItemBatch(state, batch, batch.range, limit, {
    ownRows: (rows) => ownedRows(batch.authority, rows),
    reconcileRows: reconcileSnapshotRows,
    buildPlaces: serverPlaces,
  });
}

function reduceSnapshot(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number,
): TranscriptResult {
  if (!isRange(batch.range)) {
    const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows, batch.placement === "oldest"), "snapshot");
    return committed(
      state,
      applyUnrangedRows(state, "snapshot", incoming, batch.placement, "snapshot", batch.itemCursor),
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
    ? Math.max(
      ...sameUnitSegments.map((segment) => segment.range!.end),
      state.lastKnownEnd?.unit === unit ? state.lastKnownEnd.end : 0,
    )
    : (state.lastKnownEnd?.unit === unit ? state.lastKnownEnd.end : null);
  const disjointJump = sameUnitEnd != null && sameUnitEnd < range.start;
  // Newer racing ranged tails only survive when they join `range.end` contiguously;
  // a snapshot ending strictly behind an existing segment with a gap is a stale regression.
  const newerCandidates = sameUnitSegments
    .filter((segment) => segment.range!.start >= range.end)
    .sort((left, right) => left.range!.start - right.range!.start);
  let contiguousEnd = range.end;
  const contiguousNewer: TranscriptSegment[] = [];
  for (const segment of newerCandidates) {
    if (segment.range!.start > contiguousEnd) return { state, outcome: "rejected_range" };
    contiguousNewer.push(segment);
    contiguousEnd = Math.max(contiguousEnd, segment.range!.end);
  }
  const archived = state.segments.filter((segment) => segment.range == null && segment.placement === "oldest");
  const olderCandidates = sameUnitSegments
    .filter((segment) => segment.range!.end <= range.start)
    .sort((left, right) => right.range!.end - left.range!.end);
  let contiguousStart = range.start;
  const contiguousOlderDesc: TranscriptSegment[] = [];
  for (const segment of olderCandidates) {
    if (segment.range!.end < contiguousStart) break;
    contiguousOlderDesc.push(segment);
    contiguousStart = Math.min(contiguousStart, segment.range!.start);
  }
  const snapshotRows = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), "snapshot");
  const snapshotIds = new Set(snapshotRows.map((row) => row.id));
  const contiguousOlder = dropStaleRunningOlderSegments(contiguousOlderDesc.reverse(), snapshotIds);
  const keptBase: TranscriptSegment[] = [
    ...archived,
    ...contiguousNewer,
    ...contiguousOlder,
    { kind: "snapshot", range, rows: snapshotRows },
  ];
  const keptBaseIds = segmentRowIds(keptBase);
  const coveredIds = new Set([
    ...keptBaseIds,
    ...segmentRowIds(sameUnitSegments),
  ]);
  const snapshotMaxTimeMs = maxRowTimestampMs(keptBase.flatMap((segment) => segment.rows));
  const liveTail = collectUnsupersededLiveTail(
    state, unit, range, coveredIds, disjointJump, limit, serverPlaces, undefined, keptBaseIds, sameUnitEnd, snapshotMaxTimeMs,
  );
  const nextKnownEnd = nextLastKnownEnd(state.lastKnownEnd, unit, contiguousEnd, true);
  const nextState: TranscriptState = {
    ...state,
    lastKnownEnd: nextKnownEnd,
    ...(liveTail.evicted > 0 ? { evictedOlder: state.evictedOlder + liveTail.evicted } : {}),
  };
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
  if (state.segments.length === 0 || rows.length === 0) return rows;
  const sourceRows = transcriptSourceRows(state);
  if (rows.length <= 4) {
    const out: NormalizedChatMessage[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      let previous: NormalizedChatMessage | undefined;
      for (let j = out.length - 1; j >= 0; j--) {
        if (out[j].id === row.id) { previous = out[j]; break; }
      }
      if (!previous) {
        for (let j = sourceRows.length - 1; j >= 0; j--) {
          if (sourceRows[j].id === row.id) { previous = sourceRows[j]; break; }
        }
      }
      out.push(previous ? reconcileRow(previous, row, mode) : row);
    }
    return out;
  }
  const previousById = new Map(sourceRows.map(row => [row.id, row]));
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
    if (segment.shed) {
      preserved.push(segment);
      continue;
    }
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
  reading: boolean,
): TranscriptResult {
  const prevRows = sourceRowsCache.get(state);
  const prevOrdered = orderedRowsCache.get(state);
  const prevBackfill = prevRows ? transcriptBackfillCursor(state) : null;
  if (!isRange(batch.range)) {
    const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows), "delta");
    const result = committed(
      state,
      applyUnrangedRows(state, "delta", incoming, undefined, "delta", batch.itemCursor),
      "adopted",
      limit,
      reading,
    );
    if (prevRows && result.outcome === "adopted") {
      trySeedTailDeltaCache({
        prevState: state,
        nextState: result.state,
        prevRows,
        prevOrdered,
        incoming,
        sameBackfillCursor: transcriptBackfillCursor(result.state) === prevBackfill,
        setSourceRows: (s, r) => sourceRowsCache.set(s, r),
        setOrderedRows: (s, r) => orderedRowsCache.set(s, r),
      });
    }
    return result;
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
  const incomingUserIds = new Set(incoming.filter((row) => row.type === "user").map((row) => row.id));
  const baseSegments = stripUnrangedCovered(state.segments, incomingIds, incomingUserIds);
  const preserved = overlaps ? supersedeRows(baseSegments, incoming) : baseSegments;
  const result = committed(
    { ...state, lastKnownEnd: nextLastKnownEnd(state.lastKnownEnd, "bytes", range.end) },
    [...preserved, { kind: "delta", range, rows: incoming }],
    "adopted",
    limit,
    reading,
  );
  if (prevRows && !overlaps && (end == null || range.start >= end) && result.outcome === "adopted") {
    trySeedTailDeltaCache({
      prevState: state,
      nextState: result.state,
      prevRows,
      prevOrdered,
      incoming,
      sameBackfillCursor: transcriptBackfillCursor(result.state) === prevBackfill,
      setSourceRows: (s, r) => sourceRowsCache.set(s, r),
      setOrderedRows: (s, r) => orderedRowsCache.set(s, r),
    });
  }
  return result;
}

function reduceBackfill(state: TranscriptState, batch: TranscriptBatch): TranscriptResult {
  if (!isRange(batch.range)) return { state, outcome: "rejected_range" };
  const range = batch.range;
  const unit = rangeUnit(range);
  if (state.segments.some((segment) => segment.range != null && rangeUnit(segment.range) !== unit)) {
    return { state, outcome: "rejected_range" };
  }
  const refilled = refillShedPage(state.segments,
    { kind: "backfill", range, rows: ownedRows(batch.authority, batch.rows) });
  if (refilled) return { state: { ...state, segments: refilled }, outcome: "adopted" };
  const oldest = transcriptBackfillCursor(state);
  // A page must join the loaded rows: the tail may have moved on while it was being read.
  if (oldest != null && oldest !== SOURCE_END && range.end !== oldest) return { state, outcome: "rejected_range" };
  let rows = ownedRows(batch.authority, batch.rows);
  if (unit === "items") {
    // After a restart numbers can name newer rows: placed ones are skipped, ones back on disk refuse the page.
    // A live row has no number yet, so the page still gives it its place.
    const gone = new Set(state.segments.flatMap((segment) => [segment.shedEnds?.first, segment.shedEnds?.last]));
    if (rows.some((row) => gone.has(row.id))) return { state, outcome: "rejected_range" };
    const placed = segmentRowIds(state.segments.filter((segment) => segment.range != null));
    rows = rows.filter((row) => !placed.has(row.id));
  }
  // Paging older never evicts: the bound applies to tail growth only.
  return {
    state: {
      ...state,
      lastKnownEnd: nextLastKnownEnd(state.lastKnownEnd, unit, range.end),
      segments: orderedSegments([...state.segments, { kind: "backfill", range, rows }]),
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
  const rows = state.authority ? ownedRows(state.authority, page, state.segments[index].placement === "oldest") : [...page];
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

/** Byte ranges decide window adoption; source IDs decide row identity. While `reading` older
 *  history, tail growth never evicts the loaded pages the reader is looking at. */
export function reduceTranscript(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number = TRANSCRIPT_RETENTION_LIMIT,
  reading = false,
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
  // Preserve state object identity when authority and segments are unchanged so WeakMap caches hit.
  const based: TranscriptState = !ownMaterialized && state.authority != null
    ? state
    : { ...state, segments, authority: batch.authority };
  if (batch.placement === "oldest" && batch.range == null) {
    return reduceSnapshot(based, batch, limit);
  }
  if (batch.range?.unit === "items" && batch.kind !== "backfill") {
    return reduceItems(based, batch, limit);
  }
  if (batch.kind === "snapshot") return reduceSnapshot(based, batch, limit);
  if (batch.kind === "delta") return reduceDelta(based, batch, limit, reading);
  return reduceBackfill(based, batch);
}

export interface TranscriptProjection {
  rows: NormalizedChatMessage[];
  /** Sends still awaiting their source echo. */
  pending: ChatSend[];
  /** Echo identity of every send reconciled against this transcript. */
  echoes: Map<string, SendEcho>;
  /** Sends whose exact record or history position lies outside this loaded window. */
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
  state: TranscriptState,
  rows: readonly NormalizedChatMessage[],
  unplaced?: ReadonlySet<string>,
  providerSlots?: ReadonlyMap<string, string>,
): UnloadedHistoryWindow | null {
  const session = state.authority?.sourceSessionId;
  const backfillCursor = transcriptBackfillCursor(state);
  const hasCurrentGap = rows.some(row => row.timelineMarker?.kind === "history_gap" && row.timelineMarker.cursor !== "archived_visit");
  if (session == null || ((backfillCursor ?? 0) <= 0 && state.evictedOlder === 0 && !hasCurrentGap)) return null;
  const ranged = state.segments.filter(segment => segment.range != null && !segment.shed);
  const held = ranged.length > 0 ? segmentRowIds(ranged) : null;
  let oldest: number | null = null;
  let hasOwnRow = false;
  for (const row of rows) {
    if (row.sourceSessionId !== session || row.archivedSourceItemId != null || row.inheritedFromSessionId != null) continue;
    if (unplaced?.has(providerSlots?.get(row.id) ?? row.id)) continue;
    if (held && !held.has(row.id) && !(row.runtimeSourceItemId && held.has(row.runtimeSourceItemId))) continue;
    hasOwnRow = true;
    const at = rowTimeMs(row);
    if (at != null && (oldest == null || at < oldest)) oldest = at;
  }
  const byteStart = transcriptOffsetKind(state) === "bytes" && backfillCursor != null && backfillCursor > 0
    && backfillCursor !== SOURCE_END ? backfillCursor : null;
  if (oldest == null && byteStart == null && !hasOwnRow) return null;
  return { startMs: oldest, byteStart, untimed: hasOwnRow && oldest == null };
}

export function projectTranscript(
  state: TranscriptState,
  sends: readonly ChatSend[] = [],
  order: TranscriptOrder = "timestamp",
): TranscriptProjection {
  const fast = tryProjectTailDelta(state, sends, order);
  if (fast) return fast;
  const sourceSession = state.authority?.sourceSessionId;
  const ownInput = (row: NormalizedChatMessage) => sourceSession != null && row.sourceSessionId === sourceSession
    && row.archivedSourceItemId == null && row.inheritedFromSessionId == null && row.type === "user";
  const loadedRows = transcriptSourceRows(state);
  const routedTwins = new Map<string, NormalizedChatMessage>();
  const providerIds = new Set<string>();
  const inputTimes = new Map<string, string | undefined>();
  let needsRewrite = false;
  for (const row of loadedRows) {
    if (!ownInput(row)) continue;
    inputTimes.set(row.id, row.timestamp);
    if (row.runtimeSourceItemId && row.runtimeSourceItemId !== row.id) {
      providerIds.add(row.runtimeSourceItemId);
      if (isRoutedInput(row)) {
        routedTwins.set(row.runtimeSourceItemId, row);
      }
      needsRewrite = true;
    }
  }
  const retiredIds = new Set(sends.flatMap(send => send.retiredSendIds ?? []));
  const providerSlots = new Map<string, string>();
  const committedRows = needsRewrite || retiredIds.size > 0
    ? loadedRows.flatMap(row => {
      if (retiredIds.has(row.id)) return [];
      if (!ownInput(row)) return [row];
      const routed = routedTwins.get(row.id);
      if (routed && !retiredIds.has(routed.id)) {
        providerSlots.set(routed.id, row.id);
        return [{ ...routed, timestamp: row.timestamp ?? routed.timestamp, seq: row.seq,
          sourceRecord: row.sourceRecord ?? routed.sourceRecord, toolFlowId: row.toolFlowId ?? routed.toolFlowId }];
      }
      if (providerIds.has(row.id)) return [];
      if (row.runtimeSourceItemId && routedTwins.get(row.runtimeSourceItemId) === row
        && inputTimes.has(row.runtimeSourceItemId) && !retiredIds.has(row.runtimeSourceItemId)) return [];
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
  const unplaced = unplacedLiveRows(state, routedTwins);
  const unloadedWindow = sends.length > 0 ? unloadedHistoryWindow(state, committedRows, unplaced, providerSlots) : null;
  const keepUnplaced = unplaced.size === 0 ? [] : sends.filter(send =>
    send.held === true
    || (!send.routed && (send.delivered !== true || send.unconfirmed === true)
      && !sendIsPositivelyOutside(send, state.authority, committedRows, unloadedWindow)),
  );
  const hiddenByWindow = (row: NormalizedChatMessage) => unplaced.has(providerSlots.get(row.id) ?? row.id)
    && !keepUnplaced.some(send => row.id === send.id || row.id === send.hostSendId
      || (send.correlationId != null && row.correlationId === send.correlationId)
      || (send.matchedRow != null && matchesMatchedRow(row, send.matchedRow)));
  // Match every claim before filtering so a hidden echo still settles its bubble.
  const { echoes, pending, outside } = sends.length > 0
    ? reconcileSends(sends, committedRows, state.authority, rowStarts, unloadedWindow, hiddenByWindow)
    : { echoes: new Map<string, SendEcho>(), pending: [] as ChatSend[], outside: new Set<string>() };
  const shownRows = unplaced.size === 0 ? committedRows : committedRows.filter(row => !hiddenByWindow(row));
  const orderedCommittedRows = order === "source"
    ? shownRows
    : (shownRows === loadedRows ? transcriptRows(state, order) : orderTimelineItems(shownRows));
  const projectedCommittedRows = projectTranscriptParts(orderedCommittedRows, sends, sourceSession);
  if (order === "source") {
    const projection = { rows: placePendingSends(orderTiedRoutes(projectedCommittedRows), pending), pending, echoes, outside };
    rememberTranscriptProjection(state, sends, order, projection);
    return projection;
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
  const projection = { rows: placePendingSends(orderTiedRoutes(orderedRows), pending), pending, echoes, outside };
  rememberTranscriptProjection(state, sends, order, projection);
  return projection;
}

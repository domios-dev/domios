import { projectTranscriptParts } from "./messageParts";
import { placePendingSends } from "./sendPlacement";
import { placeQueuedRows } from "./queuedPlacement";
import { mergeBatchesById, mergeById, reconcileRow } from "./merge";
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
  const rows = mergeBatchesById(batches);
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

function withUnrangedRows(
  state: TranscriptState,
  kind: TranscriptBatchKind,
  rows: NormalizedChatMessage[],
  placement?: TranscriptSegment["placement"],
): TranscriptSegment[] {
  const pinned = state.segments.some((segment) =>
    segment.range == null && segment.placement === placement && segment.pinned === true);
  return [
    ...state.segments.filter((segment) => segment.range != null || segment.placement !== placement),
    { kind, range: null, placement, rows, ...(pinned ? { pinned } : {}) },
  ];
}

function reduceItems(state: TranscriptState, batch: TranscriptBatch): TranscriptResult {
  const oldest = state.segments.filter((segment) => segment.placement === "oldest");
  const currentSegments = state.segments.filter((segment) => segment.placement !== "oldest");
  const existingRanges = currentSegments.flatMap((segment) => segment.range?.unit === "items" ? [segment.range] : []);
  const incoming = ownedRows(batch.authority, batch.rows);
  if (
    batch.kind === "snapshot"
    && batch.range != null
    && existingRanges.length > 0
    && Math.max(...existingRanges.map((entry) => entry.end)) < batch.range.start
  ) {
    // Disjoint forward jump: drop stale pre-gap items so backfill pages the missed middle.
    return {
      state: { ...state, segments: [...oldest, { kind: "snapshot", range: batch.range, rows: incoming }] },
      outcome: "adopted",
    };
  }
  const ranges = batch.range != null ? [...existingRanges, batch.range] : existingRanges;
  const range: TranscriptRange = {
    unit: "items",
    start: Math.min(...ranges.map((entry) => entry.start)),
    end: Math.max(...ranges.map((entry) => entry.end)),
  };
  const previous = transcriptSourceRows({ ...state, segments: currentSegments });
  const rows = batch.kind === "backfill" ? mergeById(incoming, previous) : mergeById(previous, incoming);
  return {
    state: { ...state, segments: [...oldest, { kind: batch.kind, range, rows }] },
    outcome: "adopted",
  };
}

function rangeUnit(range: TranscriptRange): "bytes" | "items" {
  return range.unit === "items" ? "items" : "bytes";
}

function reduceSnapshot(
  state: TranscriptState,
  batch: TranscriptBatch,
  limit: number,
): TranscriptResult {
  if (!isRange(batch.range)) {
    const rows = mergeById(
      unrangedRows(state, batch.placement),
      ownedRows(batch.authority, batch.rows),
    );
    return committed(
      state,
      withUnrangedRows(state, "snapshot", rows, batch.placement),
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
  // Keep archived (`oldest`) segments, newer racing ranged tails of the same unit,
  // and older ranged segments contiguous with `range.start`. Pre-snapshot unranged
  // live deltas are superseded so stale live rows cannot overwrite a fresh snapshot.
  const archivedOrNewer = state.segments.filter(
    (segment) => (segment.range == null && segment.placement === "oldest")
      || (sameUnit(segment) && segment.range!.start >= range.end),
  );
  const olderCandidates = state.segments
    .filter((segment) => sameUnit(segment) && segment.range!.end <= range.start)
    .sort((left, right) => right.range!.end - left.range!.end);
  let contiguousStart = range.start;
  const contiguousOlder: TranscriptSegment[] = [];
  for (const segment of olderCandidates) {
    if (segment.range!.end < contiguousStart) break;
    contiguousOlder.push(segment);
    contiguousStart = Math.min(contiguousStart, segment.range!.start);
  }
  return committed(
    state,
    [
      ...archivedOrNewer,
      ...contiguousOlder,
      { kind: "snapshot", range, rows: reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows)) },
    ],
    "adopted",
    Number.POSITIVE_INFINITY,
  );
}

function reconcileSnapshotRows(state: TranscriptState, rows: NormalizedChatMessage[]): NormalizedChatMessage[] {
  if (state.segments.length === 0) return rows;
  const previousById = new Map(transcriptSourceRows(state).map(row => [row.id, row]));
  return rows.map(row => {
    const previous = previousById.get(row.id);
    return previous ? reconcileRow(previous, row) : row;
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
    const rows = mergeById(unrangedRows(state), ownedRows(batch.authority, batch.rows));
    return committed(state, withUnrangedRows(state, "delta", rows), "adopted", limit);
  }
  const range = batch.range;
  const end = transcriptCommittedEnd(state);
  if (end != null) {
    if (range.end <= end) return { state, outcome: "ignored_stale" };
    if (range.start > end) return { state, outcome: "recover_gap" };
  }
  const overlaps = end != null && range.start < end;
  const incoming = reconcileSnapshotRows(state, ownedRows(batch.authority, batch.rows));
  const preserved = overlaps ? supersedeRows(state.segments, incoming) : state.segments;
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
  if (batch.range?.unit === "items" || (batch.range == null && based.segments.some((segment) => segment.range?.unit === "items"))) {
    return reduceItems(based, batch);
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

import { SOURCE_END, transcriptBackfillCursor, transcriptOffsetKind, transcriptSourceRows, type TranscriptSegment, type TranscriptState } from "./transcript";
import { timestampMs } from "./time";
import type { NormalizedChatMessage } from "./types";
import type { UnloadedHistoryWindow } from "./sendOrder";

/** Boundary of loaded own-session history while older history of it is still unloaded. */
export function unloadedHistoryWindow(
  state: TranscriptState, rows: readonly NormalizedChatMessage[], unplaced?: ReadonlySet<string>, providerSlots?: ReadonlyMap<string, string>,
): UnloadedHistoryWindow | null {
  const session = state.authority?.sourceSessionId;
  const backfillCursor = transcriptBackfillCursor(state);
  const hasCurrentGap = rows.some(row => row.timelineMarker?.kind === "history_gap" && row.timelineMarker.cursor !== "archived_visit");
  if (session == null || ((backfillCursor ?? 0) <= 0 && state.evictedOlder === 0 && !hasCurrentGap)) return null;
  const ranged = state.segments.filter(segment => segment.range != null && !segment.shed);
  const held = ranged.length > 0 ? new Set(ranged.flatMap(segment => segment.rows.map(row => row.id))) : null;
  let oldest: number | null = null;
  let hasOwnRow = false;
  for (const row of rows) {
    if (row.sourceSessionId !== session || row.archivedSourceItemId != null || row.inheritedFromSessionId != null) continue;
    if (unplaced?.has(providerSlots?.get(row.id) ?? row.id)) continue;
    if (held && !held.has(row.id) && !(row.runtimeSourceItemId && held.has(row.runtimeSourceItemId))) continue;
    hasOwnRow = true;
    let at = timestampMs(row.timestamp);
    for (const candidate of [row.toolStartedAtMs, row.toolCompletedAtMs]) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 && (at == null || candidate < at)) at = candidate;
    }
    if (at != null && (oldest == null || at < oldest)) oldest = at;
  }
  const byteStart = transcriptOffsetKind(state) === "bytes" && backfillCursor != null && backfillCursor > 0
    && backfillCursor !== SOURCE_END ? backfillCursor : null;
  if (oldest == null && byteStart == null && !hasOwnRow) return null;
  return { startMs: oldest, byteStart, untimed: hasOwnRow && oldest == null };
}

/** Raw rows kept loaded past each end of the visible rows, so the next step reveals without a read. */
const READING_MARGIN_ROWS = 240;

/** Where the reader's loaded pages stop and newer pages were put back on disk. */
export interface TranscriptHole {
  /** Where each page of the hole ends, oldest first: reading before one of them brings that page back. */
  pageEnds: readonly number[];
  /** Rows loaded above the hole. */
  above: ReadonlySet<string>;
  /** Rows loaded only below the hole. */
  below: ReadonlySet<string>;
}

const holes = new WeakMap<TranscriptState, TranscriptHole>();

/** Null while every page between the oldest loaded row and the tail is in memory. */
export function transcriptHole(state: TranscriptState): TranscriptHole | null {
  const first = state.segments.findIndex((segment) => segment.shed);
  if (first < 0) return null;
  const cached = holes.get(state);
  if (cached) return cached;
  const above = new Set<string>();
  const below = new Set<string>();
  state.segments.forEach((segment, index) => {
    for (const row of segment.rows) {
      if (index < first) above.add(row.id);
      else if (!above.has(row.id)) below.add(row.id);
    }
  });
  // A live row stands among the pages, so its side follows from where it is shown.
  const shown = transcriptSourceRows(state);
  let lastAbove = shown.length - 1;
  while (lastAbove >= 0 && !above.has(shown[lastAbove].id)) lastAbove -= 1;
  for (const row of shown.slice(0, lastAbove + 1)) {
    if (below.delete(row.id)) above.add(row.id);
  }
  const pageEnds = state.segments.flatMap((segment) => segment.shed ? [segment.range!.end] : []);
  const hole = { pageEnds, above, below };
  holes.set(state, hole);
  return hole;
}

function isStoredPage(segment: TranscriptSegment): boolean {
  return segment.kind === "backfill" && segment.range != null && segment.placement !== "oldest" && !segment.pinned;
}

/** Bounds a reader's memory: pages far below the visible rows keep only their byte range, and
 *  pages far above are dropped, which moves the paging cursor back down to the first kept page. */
export function trimReadingHistory(
  state: TranscriptState,
  visibleIds: ReadonlySet<string>,
  side: "newer" | "older",
  margin: number = READING_MARGIN_ROWS,
): TranscriptState {
  const { segments } = state;
  const holeAt = segments.findIndex((segment) => segment.shed);
  const end = holeAt < 0 ? segments.length : holeAt;
  const shows = (segment: TranscriptSegment) => segment.rows.some((row) => visibleIds.has(row.id));
  if (side === "newer") {
    let index = end - 1;
    while (index >= 0 && !shows(segments[index])) index -= 1;
    if (index < 0) return state;
    let kept = 0;
    for (index += 1; index < end && kept < margin; index += 1) kept += segments[index].rows.length;
    if (!segments.slice(index, end).some(isStoredPage)) return state;
    return {
      ...state,
      segments: segments.map((segment, at) => at >= index && at < end && isStoredPage(segment)
        ? { ...segment, rows: [], shed: true, shedEnds: { first: segment.rows[0]?.id, last: segment.rows[segment.rows.length - 1]?.id } }
        : segment),
    };
  }
  let index = segments.findIndex((segment, at) => at < end && shows(segment));
  if (index < 0) return state;
  let kept = 0;
  for (index -= 1; index >= 0 && kept < margin; index -= 1) kept += segments[index].rows.length;
  const dropped = segments.slice(0, index + 1).filter(isStoredPage);
  if (dropped.length === 0) return state;
  const gone = new Set(dropped);
  return {
    ...state,
    segments: segments.filter((segment) => !gone.has(segment)),
    evictedOlder: state.evictedOlder + dropped.reduce((total, segment) => total + segment.rows.length, 0),
  };
}

/** Back at the tail: forget the pages above the hole, so paging older starts again right above the tail.
 *  `all` forgets every older page, also without a hole. */
export function releaseReadHistory(state: TranscriptState, all = false): TranscriptState {
  let last = state.segments.length - 1;
  while (last >= 0 && !state.segments[last].shed && !(all && isStoredPage(state.segments[last]))) last -= 1;
  if (last < 0) return state;
  const evicted = state.segments.slice(0, last + 1)
    .reduce((total, segment) => total + (segment.placement === "oldest" ? 0 : segment.rows.length), 0);
  return {
    ...state,
    segments: state.segments.filter((segment, index) => index > last || segment.placement === "oldest"),
    evictedOlder: state.evictedOlder + evicted,
  };
}

/** Puts a re-read page back into its hole; null when the page does not end at a shed page. */
export function refillShedPage(
  segments: readonly TranscriptSegment[],
  page: TranscriptSegment,
): TranscriptSegment[] | null {
  const range = page.range;
  if (range == null) return null;
  const index = segments.findIndex((segment) => segment.shed && segment.range!.end === range.end);
  if (index < 0) return null;
  const shed = segments[index];
  const coversLess = range.start > shed.range!.start;
  const returns = (id: string | undefined) => id === undefined || page.rows.some((row) => row.id === id);
  // After a restart the host may number its rows anew; another page here would hide rows without a trace.
  if (range.unit === "items" && !(returns(shed.shedEnds?.last) && (coversLess || returns(shed.shedEnds?.first)))) return null;
  // A page that now covers less leaves the rest of the hole to the next read.
  const rest = coversLess
    ? [{ ...shed, range: { ...shed.range!, end: range.start }, shedEnds: { first: shed.shedEnds?.first } }] : [];
  const start = Math.max(range.start, shed.range!.start);
  return [...segments.slice(0, index), ...rest, { ...page, range: { ...range, start } }, ...segments.slice(index + 1)];
}

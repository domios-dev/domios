import { matchedOptimisticEchoes } from "./dedupe";
import { normalizeChatText } from "./normalize";
import { timestampMs } from "./time";
import type { NormalizedChatMessage } from "./types";
import type { MessageSegment } from "./envelope";
import type { TranscriptAuthority } from "./transcript";

export interface SendEchoBoundary {
  sourceSessionId: string;
  sessionBindingNonce: string | null;
  lastRowId: string | null;
  endOffset?: number;
}

export type { SourceRecord as MatchedRowRecord } from "./gen/SourceRecord";
import type { MatchedRow } from "./gen/MatchedRow";
export type { MatchedRow } from "./gen/MatchedRow";

export function captureSendEchoBoundary(
  authority: TranscriptAuthority | null, rows: readonly NormalizedChatMessage[],
  endOffset?: number | null,
): SendEchoBoundary | undefined {
  if (!authority?.sourceSessionId) return;
  return { ...authority, sourceSessionId: authority.sourceSessionId, lastRowId: rows[rows.length - 1]?.id ?? null,
    ...(endOffset != null ? { endOffset } : {}) };
}

/** The committed source row a send reconciled to, identified by what re-parsing keeps stable. */
export interface SendEcho {
  content: string;
  timestampMs: number | null;
  rowId?: string;
  sourceSessionId?: string;
}

/** Proven unread by Stop: queued sends stay after the stopped turn, while turn-starters stay above their own Interrupted divider. */
type AfterTurnPlacement = boolean | "before_interrupt" | "between_interrupts";

/** A send the host accepted; `sentAtMs` bounds matching to its source echo. */
export interface ChatSend {
  runtimeSourceItemId?: string;
  placement?: import("./inputFlowPlacement").InputPlacement;
  id: string;
  content: string;
  sentAtMs: number;
  correlationId?: string;
  /** The host ledger's id for this send, which also keys the user row the host writes for it. */
  hostSendId?: string;
  routed?: boolean;
  routedContent?: string;
  echo?: SendEcho;
  matchedRow?: MatchedRow;
  delivered?: boolean;
  currentTurn?: boolean;
  /** The host gave a reason to doubt that the agent read it. Its echo may be the host's own row, which no page holds. */
  unconfirmed?: boolean;
  /** Written without delivery confirmation and without an unread verdict, so a loaded own-session echo settles it. */
  uncertain?: boolean;
  echoEligible?: boolean;
  /** The host holds it unwritten, so no row can be its echo by text; only its own token can name a row. */
  neverWritten?: boolean;
  flowAtMs?: number;
  /** Held by the host until the running turn ends, so it waits after every committed row. */
  held?: boolean;
  /** Proven unread by Stop, so it stays after the stopped turn rather than splitting it. */
  afterTurn?: AfterTurnPlacement;
  /** Host row ids of failed attempts retired by retry or withdrawal; never echoes or turn starts. */
  retiredSendIds?: readonly string[];
  /** True when the send's timestamp comes from the host clock (e.g. routed system_send). */
  hostTimed?: boolean;
  segments?: MessageSegment[];
  echoBoundary?: SendEchoBoundary;
}

function isUserAuthored(row: NormalizedChatMessage): boolean {
  return row.inheritedFromSessionId == null && (row.type === "user" || row.type === "local_command");
}

function rowSessionId(row: NormalizedChatMessage): string | undefined {
  if (row.sourceSessionId) return row.sourceSessionId;
  if (row.sourceRecord?.kind === "structured" && row.sourceRecord.thread_id) {
    return row.sourceRecord.thread_id;
  }
  if (/^provider-session:\d+:[0-9a-f]{16}:/.test(row.id)) return undefined;
  const identity = /^provider-session:(?:visit:[^:]+:)?([^:]+):(.+)$/.exec(row.id);
  return identity?.[1];
}

function rowArchivedItemId(row: NormalizedChatMessage): string | undefined {
  if (row.archivedSourceItemId) return row.archivedSourceItemId;
  if (row.sourceRecord?.kind === "structured" && row.sourceRecord.item_id) {
    return row.sourceRecord.item_id;
  }
  const keyed = /^provider-session:\d+:[0-9a-f]{16}:(.+)$/.exec(row.id);
  if (keyed) return keyed[1];
  const identity = /^provider-session:(?:visit:[^:]+:)?([^:]+):(.+)$/.exec(row.id);
  return identity?.[2];
}

function rowArchiveScope(row: NormalizedChatMessage): string | undefined {
  const keyed = /^(provider-session:\d+:[0-9a-f]{16}):.+$/.exec(row.id);
  if (keyed) return keyed[1];
  const visit = /^(provider-session:visit:[^:]+:[^:]+):.+$/.exec(row.id);
  if (visit) return visit[1];
  const plain = /^(provider-session:[^:]+):.+$/.exec(row.id);
  if (plain) return plain[1];
  return undefined;
}

interface BoundaryIndex {
  exactById: Map<string, number>;
  /** Session-scoped archived raw-id lookup (`${session}\0${itemId}` -> index, or `-1` if ambiguous across archive scopes). */
  scopedItemBySession: Map<string, number>;
}

function scopedItemKey(session: string, itemId: string): string {
  return `${session}\0${itemId}`;
}

function buildBoundaryIndex(rows: readonly NormalizedChatMessage[]): BoundaryIndex {
  const exactById = new Map<string, number>();
  const scopedItemBySession = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!exactById.has(row.id)) exactById.set(row.id, i);
    const session = rowSessionId(row);
    const archivedId = rowArchivedItemId(row);
    if (!session || !archivedId) continue;
    const key = scopedItemKey(session, archivedId);
    const existing = scopedItemBySession.get(key);
    if (existing == null) {
      scopedItemBySession.set(key, i);
    } else if (existing >= 0 && rowArchiveScope(rows[existing]) !== rowArchiveScope(row)) {
      scopedItemBySession.set(key, -1);
    }
  }
  return { exactById, scopedItemBySession };
}

function resolveBoundaryRowIndex(
  rows: readonly NormalizedChatMessage[],
  index: BoundaryIndex | undefined,
  targetSession: string | null | undefined,
  lastRowId: string | null | undefined,
): number | undefined {
  if (!index || !targetSession || !lastRowId) return undefined;
  const exact = index.exactById.get(lastRowId);
  if (exact != null && rowSessionId(rows[exact]) === targetSession) return exact;
  const scoped = index.scopedItemBySession.get(scopedItemKey(targetSession, lastRowId));
  if (scoped != null && scoped >= 0 && rowSessionId(rows[scoped]) === targetSession) return scoped;
  return undefined;
}

function hasInterveningAssistant(rows: readonly NormalizedChatMessage[], afterIndex: number, beforeIndex: number): boolean {
  for (let i = afterIndex + 1; i < beforeIndex; i++) {
    if (rows[i].type === "assistant") return true;
  }
  return false;
}

/** Exact append-window match for a persisted uncertain send: requires a loaded `lastRowId`
 *  boundary (or an authoritative empty-transcript boundary) proven to belong to the send's
 *  exact session and archive epoch/visit, no intervening user turn in that epoch, exact
 *  normalized text, and a timestamp at or after the send. Rejects unknown ownership and
 *  cross-epoch candidates; never guesses from timestamps or fuzzy/coverage text. */
function findBoundaryExactMatch(
  rows: readonly NormalizedChatMessage[],
  users: readonly number[],
  recorded: ReadonlySet<number>,
  boundaryIndex: BoundaryIndex | undefined,
  send: ChatSend,
  targetSession: string | null | undefined,
  sameLaunchClaimed?: ReadonlyMap<number, number>,
  allowEmptyBoundary = false,
): number | undefined {
  const boundary = send.echoBoundary;
  if (!targetSession || !boundary || boundary.sourceSessionId !== targetSession) return undefined;
  let boundaryIdx: number;
  let boundaryScope: string | undefined;
  if (boundary.lastRowId != null) {
    if (!boundaryIndex) return undefined;
    const resolved = resolveBoundaryRowIndex(rows, boundaryIndex, targetSession, boundary.lastRowId);
    if (resolved == null) return undefined;
    boundaryIdx = resolved;
    boundaryScope = rowArchiveScope(rows[boundaryIdx]);
  } else if (allowEmptyBoundary) {
    boundaryIdx = -1;
    boundaryScope = undefined;
  } else {
    return undefined;
  }
  const wanted = normalizeChatText(send.content).toLowerCase();
  if (!wanted) return undefined;
  const sendAt = send.flowAtMs ?? send.sentAtMs;
  let lastSkippedClaimed = -1;
  for (const candidate of users) {
    if (candidate <= boundaryIdx) continue;
    const row = rows[candidate];
    if (rowSessionId(row) !== targetSession) continue;
    if (rowArchiveScope(row) !== boundaryScope) continue;
    const claimedAt = sameLaunchClaimed?.get(candidate);
    if (claimedAt != null && claimedAt <= sendAt) {
      if (lastSkippedClaimed >= 0 && hasInterveningAssistant(rows, lastSkippedClaimed, candidate)) return undefined;
      lastSkippedClaimed = candidate;
      continue;
    }
    if (lastSkippedClaimed >= 0 && hasInterveningAssistant(rows, lastSkippedClaimed, candidate)) return undefined;
    // Only the immediate next user turn in the send's exact session & epoch after `lastRowId` is bounded by it.
    if (recorded.has(candidate)) return undefined;
    if (rowEchoContent(row) !== wanted) return undefined;
    const rowAt = timestampMs(row.timestamp);
    if (rowAt != null && rowAt < sendAt) return undefined;
    return candidate;
  }
  return undefined;
}

/** Same-launch byte-offset exact append match for an uncertain send whose `lastRowId` was evicted
 *  within the same live binding: requires the immediate first own-session user turn at or after
 *  `endOffset` and exact normalized text. Never uses fuzzy/coverage matching. */
function findSameLaunchOffsetExactMatch(
  rows: readonly NormalizedChatMessage[],
  users: readonly number[],
  recorded: ReadonlySet<number>,
  rowStarts: ReadonlyMap<string, number>,
  send: ChatSend,
  targetSession: string | null | undefined,
  sameLaunchClaimed?: ReadonlyMap<number, number>,
): number | undefined {
  const endOffset = send.echoBoundary?.endOffset;
  if (endOffset == null || !targetSession) return undefined;
  const wanted = normalizeChatText(send.content).toLowerCase();
  if (!wanted) return undefined;
  const sendAt = send.flowAtMs ?? send.sentAtMs;
  let lastSkippedClaimed = -1;
  for (const candidate of users) {
    const row = rows[candidate];
    if (rowSessionId(row) !== targetSession) continue;
    if (rowArchiveScope(row) != null) continue;
    const start = rowStarts.get(row.id);
    if (start == null || start < endOffset) continue;
    const claimedAt = sameLaunchClaimed?.get(candidate);
    if (claimedAt != null && claimedAt <= sendAt) {
      if (lastSkippedClaimed >= 0 && hasInterveningAssistant(rows, lastSkippedClaimed, candidate)) return undefined;
      lastSkippedClaimed = candidate;
      continue;
    }
    if (lastSkippedClaimed >= 0 && hasInterveningAssistant(rows, lastSkippedClaimed, candidate)) return undefined;
    if (recorded.has(candidate)) return undefined;
    if (rowEchoContent(row) !== wanted) return undefined;
    return candidate;
  }
  return undefined;
}

export function matchesMatchedRow(row: NormalizedChatMessage, matchedRow: MatchedRow): boolean {
  if (!isUserAuthored(row)) return false;
  const session = rowSessionId(row);
  const record = matchedRow.source.record;
  if (record.kind === "jsonl") {
    if (session != null && session !== matchedRow.source.source_session_id) return false;
    const source = row.sourceRecord;
    return source?.kind === "jsonl" && source.incarnation === record.incarnation
      && source.record_start === record.record_start && source.record_row === record.record_row;
  }
  if (session !== matchedRow.source.source_session_id) return false;
  const archivedItemId = rowArchivedItemId(row);
  return record.kind === "structured"
    && record.thread_id === matchedRow.source.source_session_id
    && (row.id === record.item_id || archivedItemId === record.item_id
      || row.sourceMessageId === record.item_id || row.runtimeSourceItemId === record.item_id);
}

/** The row lies where the claimed record's identity is comparable: its session and, for JSONL, its file incarnation. */
function inClaimedRecordSpace(row: NormalizedChatMessage, matchedRow: MatchedRow): boolean {
  if (row.sourceSessionId !== matchedRow.source.source_session_id) return false;
  const record = matchedRow.source.record;
  return record.kind !== "jsonl" || (row.sourceRecord?.kind === "jsonl" && row.sourceRecord.incarnation === record.incarnation);
}

/** An unstamped or regrown-file row of the claimed session cannot contradict the record, so ordinary echo rules may link it. */
export function outsideClaimedRecordSpace(row: NormalizedChatMessage, matchedRow: MatchedRow): boolean {
  return row.sourceSessionId === matchedRow.source.source_session_id && !inClaimedRecordSpace(row, matchedRow);
}

export function claimedRecordLoaded(rows: readonly NormalizedChatMessage[], matchedRow: MatchedRow): boolean {
  return rows.some(row => inClaimedRecordSpace(row, matchedRow));
}

const rowEchoContentCache = new WeakMap<NormalizedChatMessage, { content: string; normalized: string }>();
const relayContentCache = new WeakMap<ChatSend, { content: string; normalized: string }>();

function rowEchoContent(row: NormalizedChatMessage): string {
  const cached = rowEchoContentCache.get(row);
  if (cached && cached.content === row.content) return cached.normalized;
  const normalized = normalizeChatText(row.content).toLowerCase();
  rowEchoContentCache.set(row, { content: row.content, normalized });
  return normalized;
}

function sendEchoOf(row: NormalizedChatMessage): SendEcho {
  return { content: rowEchoContent(row), timestampMs: timestampMs(row.timestamp) };
}

function isRecordedEcho(echo: SendEcho, row: NormalizedChatMessage): boolean {
  return echo.timestampMs === timestampMs(row.timestamp) && echo.content === rowEchoContent(row);
}

export function sendRow(send: ChatSend): NormalizedChatMessage {
  return {
    id: send.id,
    type: "user",
    content: send.content,
    segments: send.segments,
    ...send.placement,
    timestamp: String(send.flowAtMs ?? send.sentAtMs),
    correlationId: send.correlationId,
    ...(send.matchedRow ? { sourceSessionId: send.matchedRow.source.source_session_id,
      sourceRecord: send.matchedRow.source.record } : {}),
  };
}

export interface UnloadedHistoryWindow {
  /** Oldest known time (ms) among loaded own-session rows, when any loaded row is timed. */
  startMs: number | null;
  /** Byte start offset of the loaded window when the transcript uses byte paging. */
  byteStart?: number | null;
  /** True when the loaded window has own-session rows, older history is unloaded, and none carries a time. */
  untimed?: boolean;
}

/** Upper bound on client-vs-host clock error: a client-timed send without structural position proof
 *  is treated as older than the loaded host window only when it predates it by more than this bound. */
const CLIENT_HOST_CLOCK_SKEW_BOUND_MS = 24 * 60 * 60 * 1000;

function isHostTimed(send: ChatSend): boolean {
  return send.echo?.timestampMs != null || send.hostTimed === true;
}

function isSettledRecord(send: ChatSend): boolean {
  return (send.delivered === true || send.matchedRow != null) && !send.unconfirmed;
}

function isLiveInFlightSend(send: ChatSend): boolean {
  return send.delivered !== true
    && !send.unconfirmed
    && !send.uncertain
    && send.echoEligible !== false
    && !send.neverWritten
    && send.echo == null
    && send.matchedRow == null;
}

function timePrecedesHostWindow(send: ChatSend, hostWindowStartMs: number): boolean {
  const at = send.echo?.timestampMs ?? send.flowAtMs ?? send.sentAtMs;
  if (isHostTimed(send) || isSettledRecord(send)) return at < hostWindowStartMs;
  return at + CLIENT_HOST_CLOCK_SKEW_BOUND_MS < hostWindowStartMs;
}

function foreignSessionIsOutside(
  send: ChatSend,
  loadedSessions: ReadonlySet<string>,
  sendSession: string,
  loadedWindowStartMs: number | null,
): boolean {
  if (send.held || isLiveInFlightSend(send) || loadedSessions.has(sendSession)) return false;
  if (isSettledRecord(send) || (send.echo != null && !send.unconfirmed)) return true;
  return loadedWindowStartMs != null && timePrecedesHostWindow(send, loadedWindowStartMs);
}

/** An exact claim admitted before the loaded window of its own session names a record in
 *  history the window has not paged in, so it is settled there, never waiting at the tail. */
function claimPrecedesWindow(
  send: ChatSend,
  authority: TranscriptAuthority | null,
  rows: readonly NormalizedChatMessage[],
  window: number | UnloadedHistoryWindow | null,
  boundaryIndex?: BoundaryIndex,
): boolean {
  if (window == null || send.matchedRow == null || authority?.sourceSessionId == null
    || send.matchedRow.source.source_session_id !== authority.sourceSessionId) return false;
  const record = send.matchedRow.source.record;
  if (typeof window !== "number" && record.kind === "jsonl" && window.byteStart != null) {
    return record.record_start < window.byteStart;
  }
  const boundary = send.echoBoundary?.sourceSessionId === authority.sourceSessionId ? send.echoBoundary : undefined;
  return sendPrecedesWindow(send, boundary, rows, window, boundaryIndex);
}

function sendPrecedesWindow(
  send: ChatSend,
  boundary: SendEchoBoundary | undefined,
  rows: readonly NormalizedChatMessage[],
  window: number | UnloadedHistoryWindow,
  boundaryIndex?: BoundaryIndex,
): boolean {
  if (isLiveInFlightSend(send)) return false;
  const hasBoundaryRow = boundary?.lastRowId != null
    && (boundaryIndex
      ? resolveBoundaryRowIndex(rows, boundaryIndex, boundary.sourceSessionId, boundary.lastRowId) != null
      : rows.some(row => row.id === boundary.lastRowId && rowSessionId(row) === boundary.sourceSessionId));
  if (hasBoundaryRow) return false;
  if (typeof window !== "number" && window.byteStart != null && boundary?.endOffset != null) {
    return boundary.endOffset < window.byteStart;
  }
  const startMs = typeof window === "number" ? window : window.startMs;
  if (startMs != null) return timePrecedesHostWindow(send, startMs);
  return typeof window !== "number" && window.untimed === true
    && isSettledRecord(send)
    && (boundary?.lastRowId == null || !hasBoundaryRow);
}

/** Positive proof that a send's place in history lies outside the loaded transcript window.
 *  Without positive proof (unloaded foreign session, byte offset/record before window, host-clock
 *  precedence, or client time older than the window by more than `CLIENT_HOST_CLOCK_SKEW_BOUND_MS`),
 *  returns false so the send stays visible. */
export function sendIsPositivelyOutside(
  send: ChatSend,
  authority: TranscriptAuthority | null,
  rows: readonly NormalizedChatMessage[],
  windowStart: number | UnloadedHistoryWindow | null,
  context?: {
    boundaryIndex?: BoundaryIndex;
    loadedSessions?: ReadonlySet<string>;
    hasHistoryGap?: boolean;
    oldestOwnRowMs?: number | null;
  },
): boolean {
  if (send.held || isLiveInFlightSend(send)) return false;
  let hasGap = context?.hasHistoryGap;
  let oldest = context?.oldestOwnRowMs;
  const ensureOwnWindowSummary = () => {
    if (hasGap !== undefined && oldest !== undefined) return;
    hasGap = false;
    oldest = null;
    for (const row of rows) {
      if (row.timelineMarker?.kind === "history_gap") { hasGap = true; continue; }
      if (row.inheritedFromSessionId != null) continue;
      if (authority?.sourceSessionId != null && rowSessionId(row) === authority.sourceSessionId && row.archivedSourceItemId == null) {
        const at = timestampMs(row.timestamp);
        if (at != null && (oldest == null || at < oldest)) oldest = at;
      }
    }
  };
  const sendSession = send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId ?? null;
  const foreignSession = sendSession != null && authority?.sourceSessionId != null && sendSession !== authority.sourceSessionId;
  if (foreignSession) {
    const loaded = context?.loadedSessions ?? new Set(rows.flatMap((row) => {
      if (row.inheritedFromSessionId != null || row.timelineMarker?.kind === "history_gap") return [];
      const session = rowSessionId(row);
      return session ? [session] : [];
    }));
    let loadedWindowStartMs = typeof windowStart === "number" ? windowStart : (windowStart?.startMs ?? null);
    if (loadedWindowStartMs == null) {
      ensureOwnWindowSummary();
      loadedWindowStartMs = oldest ?? null;
    }
    return foreignSessionIsOutside(send, loaded, sendSession!, loadedWindowStartMs);
  }
  const ownBoundary = send.echoBoundary?.sourceSessionId === authority?.sourceSessionId ? send.echoBoundary : undefined;
  if (windowStart != null) {
    if (send.matchedRow != null && claimPrecedesWindow(send, authority, rows, windowStart, context?.boundaryIndex)) return true;
    if (sendPrecedesWindow(send, ownBoundary, rows, windowStart, context?.boundaryIndex)) return true;
    return false;
  }
  if (ownBoundary == null && send.matchedRow == null) {
    ensureOwnWindowSummary();
    if (hasGap && oldest != null && timePrecedesHostWindow(send, oldest)) return true;
  }
  return false;
}

/** A recorded echo or exact claim outside the loaded window still hides its reconciled send.
 *  Unresolved sends whose transcript page or epoch is not loaded are also placed in `outside`
 *  so they stay hidden until their own page loads rather than splicing into unrelated history. */
export function reconcileSends(
  sends: readonly ChatSend[],
  rows: readonly NormalizedChatMessage[],
  authority: TranscriptAuthority | null = null,
  rowStarts: ReadonlyMap<string, number> = new Map(),
  windowStart: number | UnloadedHistoryWindow | null = null,
  hiddenByWindow?: (row: NormalizedChatMessage) => boolean,
): { echoes: Map<string, SendEcho>; pending: ChatSend[]; outside: Set<string> } {
  const echoes = new Map<string, SendEcho>();
  const pending: ChatSend[] = [];
  const outside = new Set<string>();
  const claim = (send: ChatSend, index: number) => {
    const row = rows[index];
    if (!send.held && hiddenByWindow?.(row)) {
      if (send.delivered && !send.unconfirmed) echoes.set(send.id, sendEchoOf(row));
      outside.add(send.id);
      return;
    }
    echoes.set(send.id, sendEchoOf(row));
  };
  const users = rows.flatMap((row, index) => (isUserAuthored(row) ? [index] : []));
  const loadedSessions = new Set<string>();
  let hasHistoryGap = false;
  let oldestOwnRowMs: number | null = null;
  for (const row of rows) {
    if (row.timelineMarker?.kind === "history_gap") {
      hasHistoryGap = true;
      continue;
    }
    if (row.inheritedFromSessionId != null) continue;
    const session = rowSessionId(row);
    if (session) loadedSessions.add(session);
    if (authority?.sourceSessionId != null && session === authority.sourceSessionId
      && row.archivedSourceItemId == null && !hiddenByWindow?.(row)) {
      const at = timestampMs(row.timestamp);
      if (at != null && (oldestOwnRowMs == null || at < oldestOwnRowMs)) oldestOwnRowMs = at;
    }
  }
  const loadedWindowStartMs = (typeof windowStart === "number" ? windowStart : windowStart?.startMs) ?? oldestOwnRowMs;
  const recorded = new Set<number>();
  const resolved = new Set<string>();
  const open: ChatSend[] = [];
  const needsRowIndex = sends.some((send) => send.echoBoundary?.lastRowId != null);
  const boundaryIndex = needsRowIndex ? buildBoundaryIndex(rows) : undefined;
  const boundaries = new Map(sends.filter((send) => send.echoBoundary).map((send) => {
    const lastRowId = send.echoBoundary!.lastRowId;
    const index = lastRowId == null
      ? -1
      : (resolveBoundaryRowIndex(rows, boundaryIndex, send.echoBoundary!.sourceSessionId, lastRowId) ?? -1);
    return [send.id, lastRowId != null && index < 0 ? rows.length : index];
  }));
  const sendsById = new Map(sends.map(send => [send.id, send]));
  const precedesCurrentWindow = (send: ChatSend, ownBoundary: SendEchoBoundary | undefined): boolean => {
    if (send.held || isLiveInFlightSend(send)) return false;
    if (windowStart != null) {
      if (send.matchedRow != null && claimPrecedesWindow(send, authority, rows, windowStart, boundaryIndex)) return true;
      if (sendPrecedesWindow(send, ownBoundary, rows, windowStart, boundaryIndex)) return true;
    } else if (hasHistoryGap && ownBoundary == null && send.matchedRow == null && oldestOwnRowMs != null) {
      if (timePrecedesHostWindow(send, oldestOwnRowMs)) return true;
    }
    return false;
  };
  const appendedRow = (sendId: string, index: number) => {
    const send = sendsById.get(sendId)!;
    const row = rows[index];
    const rowSession = rowSessionId(row);
    // Its echo is already spent on a row that is gone, so only text and time can name its record in a page.
    if (send.unconfirmed && send.echo && !send.matchedRow) return;
    if (send.matchedRow && !outsideClaimedRecordSpace(row, send.matchedRow)) return false;
    if (send.echoBoundary && rowSession === authority?.sourceSessionId) {
      if (send.correlationId != null && row.correlationId === send.correlationId) return true;
      const start = rowStarts.get(row.id);
      if (send.echoBoundary.sessionBindingNonce === authority?.sessionBindingNonce) {
        if (send.echoBoundary.endOffset != null && start != null && start >= send.echoBoundary.endOffset) return true;
      } else if (send.echoBoundary.lastRowId == null) return false;
    }
    const boundary = boundaries.get(sendId);
    if (boundary == null) return;
    return index > boundary && rowSession === authority?.sourceSessionId;
  };

  const isSameLaunch = (send: ChatSend): boolean =>
    authority?.sourceSessionId != null
    && send.echoBoundary != null
    && send.echoBoundary.sourceSessionId === authority.sourceSessionId
    && send.echoBoundary.sessionBindingNonce === authority.sessionBindingNonce;
  const sameLaunchClaimed = new Map<number, number>();
  const markSameLaunchClaim = (send: ChatSend, rowIndex: number) => {
    if (!isSameLaunch(send)) return;
    const at = send.flowAtMs ?? send.sentAtMs;
    const existing = sameLaunchClaimed.get(rowIndex);
    if (existing == null || at < existing) sameLaunchClaimed.set(rowIndex, at);
  };

  // Pass 1: reserve rows owned by exact host/ledger identities and persisted echoes before any unconfirmed send runs.
  for (const send of sends) {
    if (send.echoEligible === false) continue;
    const sendSession = send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId ?? null;
    const hostRow = send.hostSendId == null ? undefined
      : users.find((candidate) => {
        if (recorded.has(candidate)) return false;
        const row = rows[candidate];
        const archivedItemId = rowArchivedItemId(row);
        const rowSession = rowSessionId(row);
        return row.id === send.hostSendId
          || (send.runtimeSourceItemId != null && rowSession === sendSession
            && (row.id === send.runtimeSourceItemId || archivedItemId === send.runtimeSourceItemId))
          || ((send.routed || send.uncertain) && archivedItemId === send.hostSendId
            && rowSession != null && (sendSession == null || rowSession === sendSession));
      });
    if (hostRow != null) {
      recorded.add(hostRow);
      markSameLaunchClaim(send, hostRow);
      claim(send, hostRow);
      resolved.add(send.id);
      continue;
    }
    if (send.neverWritten) {
      const index = send.correlationId == null ? undefined
        : users.find((candidate) => !recorded.has(candidate) && rows[candidate].correlationId === send.correlationId);
      if (index != null) {
        recorded.add(index);
        markSameLaunchClaim(send, index);
        claim(send, index);
        resolved.add(send.id);
      }
      continue;
    }
    if (send.matchedRow) {
      const index = users.find(candidate => !recorded.has(candidate) && matchesMatchedRow(rows[candidate], send.matchedRow!));
      if (index != null) {
        recorded.add(index);
        markSameLaunchClaim(send, index);
        claim(send, index);
        resolved.add(send.id);
        continue;
      }
      // Multiple sends can share one merged JSONL record (distinct ordinals).
      const shared = users.find(candidate => matchesMatchedRow(rows[candidate], send.matchedRow!));
      if (shared != null) {
        markSameLaunchClaim(send, shared);
        claim(send, shared);
        resolved.add(send.id);
        continue;
      }
    }
    if (send.echo && !send.unconfirmed && !(send.routed && send.delivered && !send.runtimeSourceItemId)) {
      const targetSession = sendSession ?? authority?.sourceSessionId ?? null;
      const matchesSession = (row: NormalizedChatMessage) => {
        const rowSession = rowSessionId(row);
        return targetSession == null || rowSession === targetSession || (rowSession == null && authority == null);
      };
      const index = users.find((candidate) => !recorded.has(candidate)
        && appendedRow(send.id, candidate) !== false
        && matchesSession(rows[candidate])
        && isRecordedEcho(send.echo!, rows[candidate]))
        ?? users.find((candidate) => !recorded.has(candidate)
          && matchesSession(rows[candidate])
          && isRecordedEcho(send.echo!, rows[candidate]))
        // Multiple sends merged into one provider turn share the same persisted echo.
        ?? users.find((candidate) => matchesSession(rows[candidate])
          && isRecordedEcho(send.echo!, rows[candidate]));
      if (index != null) {
        recorded.add(index);
        markSameLaunchClaim(send, index);
        claim(send, index);
        resolved.add(send.id);
      }
    }
  }

  const legacyRelays = sends.filter(send => !resolved.has(send.id) && send.routed && send.delivered
    && !send.runtimeSourceItemId && !send.held && !send.neverWritten && !send.unconfirmed && send.echoEligible !== false)
    .sort((left, right) => (left.flowAtMs ?? left.sentAtMs) - (right.flowAtMs ?? right.sentAtMs));
  for (const send of legacyRelays) {
    const session = send.placement?.sourceSessionId ?? send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId;
    if (!session) continue;
    const content = send.routedContent ?? send.content;
    const cached = relayContentCache.get(send);
    const text = cached?.content === content ? cached.normalized : normalizeChatText(content).toLowerCase();
    if (cached?.content !== content) relayContentCache.set(send, { content, normalized: text });
    const index = users.find(candidate => !recorded.has(candidate) && rows[candidate].type === "user" && rowSessionId(rows[candidate]) === session
      && rowEchoContent(rows[candidate]) === text);
    if (index == null) continue;
    recorded.add(index);
    markSameLaunchClaim(send, index);
    claim(send, index);
    const echo = echoes.get(send.id);
    if (echo) echoes.set(send.id, { ...echo, rowId: rows[index].id, sourceSessionId: session });
    resolved.add(send.id);
  }

  // Pass 2: resolve remaining sends without ever stealing a reserved row or guessing from timestamps.
  for (const send of sends) {
    if (resolved.has(send.id)) continue;
    if (send.currentTurn) { pending.push(send); continue; }
    const sendSession = send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId ?? null;
    const foreignSession = sendSession != null && authority?.sourceSessionId != null && sendSession !== authority.sourceSessionId;
    const ownBoundary = send.echoBoundary?.sourceSessionId === authority?.sourceSessionId ? send.echoBoundary : undefined;
    if (!foreignSession && send.routed && send.delivered && send.echoEligible !== false && !send.unconfirmed && !send.held && !send.neverWritten) {
      if (sendIsPositivelyOutside(send, authority, rows, windowStart, { boundaryIndex, loadedSessions, hasHistoryGap, oldestOwnRowMs })) outside.add(send.id);
      else pending.push(send);
      continue;
    }
    if (send.echoEligible === false) {
      if ((foreignSession && foreignSessionIsOutside(send, loadedSessions, sendSession!, loadedWindowStartMs))
        || (!foreignSession && precedesCurrentWindow(send, ownBoundary))) {
        outside.add(send.id);
      } else {
        pending.push(send);
      }
      continue;
    }
    if (send.neverWritten) {
      if ((foreignSession && foreignSessionIsOutside(send, loadedSessions, sendSession!, loadedWindowStartMs))
        || (!foreignSession && precedesCurrentWindow(send, ownBoundary))) {
        outside.add(send.id);
      } else {
        pending.push(send);
      }
      continue;
    }
    if (send.matchedRow) {
      if (foreignSession && (foreignSessionIsOutside(send, loadedSessions, sendSession!, loadedWindowStartMs)
        || (!send.held && send.routed && send.delivered && !send.unconfirmed))) {
        outside.add(send.id);
        continue;
      }
      if (!foreignSession && precedesCurrentWindow(send, ownBoundary)) {
        outside.add(send.id);
        continue;
      }
      if (!users.some(candidate => outsideClaimedRecordSpace(rows[candidate], send.matchedRow!))) {
        if (!send.echo) pending.push(send);
        continue;
      }
    }
    const foreignBoundary = authority?.sourceSessionId != null && send.matchedRow == null
      && send.echoBoundary != null && send.echoBoundary.sourceSessionId !== authority.sourceSessionId;
    if (foreignBoundary) {
      const boundarySession = send.echoBoundary!.sourceSessionId;
      if (loadedSessions.has(boundarySession)) {
        const byToken = send.correlationId == null ? undefined : users.find((candidate) => !recorded.has(candidate)
          && rowSessionId(rows[candidate]) === boundarySession && rows[candidate].correlationId === send.correlationId);
        if (byToken != null) {
          recorded.add(byToken);
          claim(send, byToken);
          continue;
        }
        if (send.uncertain || (send.delivered && !send.unconfirmed)) {
          const byBoundary = findBoundaryExactMatch(rows, users, recorded, boundaryIndex, send, boundarySession);
          if (byBoundary != null) {
            recorded.add(byBoundary);
            claim(send, byBoundary);
            continue;
          }
        }
      }
      if (foreignSessionIsOutside(send, loadedSessions, boundarySession, loadedWindowStartMs)
        || (!send.held && loadedSessions.has(boundarySession) && (send.delivered === true || send.echo != null) && !send.unconfirmed)) {
        outside.add(send.id);
      } else {
        pending.push(send);
      }
      continue;
    }
    const deliveredWithoutRow = send.delivered === true && send.matchedRow == null;
    if (deliveredWithoutRow) {
      const session = authority?.sourceSessionId;
      const index = session == null ? undefined : users.find(candidate => {
        const row = rows[candidate];
        return !recorded.has(candidate) && rowSessionId(row) === session
          && (row.id === send.id || (send.correlationId != null && row.correlationId === send.correlationId));
      });
      if (index != null) {
        recorded.add(index);
        markSameLaunchClaim(send, index);
        claim(send, index);
        continue;
      }
      if (precedesCurrentWindow(send, ownBoundary)) {
        outside.add(send.id);
        continue;
      }
    }
    if (send.uncertain && !send.echo) {
      const session = authority?.sourceSessionId;
      const byToken = send.correlationId == null ? undefined : users.find((candidate) => !recorded.has(candidate)
        && (session == null || rowSessionId(rows[candidate]) === session)
        && rows[candidate].correlationId === send.correlationId);
      if (byToken != null) {
        recorded.add(byToken);
        markSameLaunchClaim(send, byToken);
        claim(send, byToken);
        continue;
      }
      const sameLaunch = isSameLaunch(send);
      const allowEmptyBoundary = sameLaunch && windowStart == null && !hasHistoryGap;
      const byBoundary = findBoundaryExactMatch(
        rows, users, recorded, boundaryIndex, send, session,
        sameLaunch ? sameLaunchClaimed : undefined, allowEmptyBoundary,
      ) ?? (sameLaunch
        ? findSameLaunchOffsetExactMatch(rows, users, recorded, rowStarts, send, session, sameLaunchClaimed)
        : undefined);
      if (byBoundary != null) {
        recorded.add(byBoundary);
        markSameLaunchClaim(send, byBoundary);
        claim(send, byBoundary);
        continue;
      }
      if (precedesCurrentWindow(send, ownBoundary)) outside.add(send.id);
      else pending.push(send);
      continue;
    }
    if (send.echoBoundary && !deliveredWithoutRow
      && send.echoBoundary.sessionBindingNonce !== authority?.sessionBindingNonce) {
      if (!send.echo) {
        if (precedesCurrentWindow(send, ownBoundary)) outside.add(send.id);
        else pending.push(send);
      } else if (send.unconfirmed) {
        if (precedesCurrentWindow(send, ownBoundary)) outside.add(send.id);
        else open.push(send);
      } else if (precedesCurrentWindow(send, ownBoundary)) {
        outside.add(send.id);
      }
      continue;
    }
    if (!send.echo) {
      open.push(send);
      continue;
    }
    // Persisted echo not found in Pass 1 (its row is outside the loaded window or gone).
    if (send.unconfirmed) {
      if (precedesCurrentWindow(send, ownBoundary)) outside.add(send.id);
      else open.push(send);
    } else if (precedesCurrentWindow(send, ownBoundary)) {
      outside.add(send.id);
    }
  }
  if (open.length === 0) return { echoes, pending, outside };
  const candidates = users.filter((index) => !recorded.has(index));
  const { claims, pendingIds } = matchedOptimisticEchoes(
    open.map((send) => ({
      id: send.id,
      content: send.content,
      segments: send.segments,
      sentAtMs: send.flowAtMs ?? send.sentAtMs,
      correlationId: send.correlationId,
    })),
    candidates.map((index) => rows[index]),
    (sendId, index) => appendedRow(sendId, candidates[index]),
  );
  const byId = new Map(open.map((send) => [send.id, send]));
  for (const { echoId, parsedIndex } of claims) {
    const send = byId.get(echoId);
    if (send) claim(send, candidates[parsedIndex]);
  }
  const waiting = new Set(pendingIds);
  for (const send of open) {
    if (!waiting.has(send.id)) continue;
    const ownBoundary = send.echoBoundary?.sourceSessionId === authority?.sourceSessionId ? send.echoBoundary : undefined;
    if (precedesCurrentWindow(send, ownBoundary)) outside.add(send.id);
    else pending.push(send);
  }
  return { echoes, pending, outside };
}

/** Reconciles un-echoed retained sends against deferred archived-epoch rows loaded on scroll-up.
 *  Reserves every row already owned by persisted echoes or exact claims first, and requires exact
 *  identity (`hostSendId`, `matchedRow`, `correlationId`) or a durable loaded `lastRowId` boundary
 *  with exact normalized text — never timestamp-only or fuzzy upgrades. */
export function reconcileArchivedSends(
  sends: readonly ChatSend[],
  archivedRows: readonly NormalizedChatMessage[],
  alreadyEchoed?: ReadonlyMap<string, SendEcho>,
): Map<string, SendEcho> {
  const echoes = new Map<string, SendEcho>();
  if (sends.length === 0 || archivedRows.length === 0) return echoes;
  const users = archivedRows.flatMap((row, index) => (isUserAuthored(row) ? [index] : []));
  if (users.length === 0) return echoes;
  const recorded = new Set<number>();
  const matchesArchivedSession = (row: NormalizedChatMessage, sendSession: string | null): boolean => {
    const rowSession = rowSessionId(row);
    if (rowSession == null) return false;
    return sendSession == null || rowSession === sendSession;
  };

  // Pass 1A: reserve every archived row already owned by a persisted echo or existing claim.
  for (const send of sends) {
    const existingEcho = send.echo ?? alreadyEchoed?.get(send.id);
    if (!existingEcho && !send.matchedRow) continue;
    const sendSession = send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId ?? null;
    if (send.matchedRow) {
      const matched = users.find((candidate) => !recorded.has(candidate) && matchesMatchedRow(archivedRows[candidate], send.matchedRow!));
      if (matched != null) {
        recorded.add(matched);
        if (!existingEcho) echoes.set(send.id, sendEchoOf(archivedRows[matched]));
        continue;
      }
    }
    if (!existingEcho) continue;
    const byHost = send.hostSendId == null ? undefined : users.find((candidate) => {
      if (recorded.has(candidate)) return false;
      const row = archivedRows[candidate];
      if (!matchesArchivedSession(row, sendSession)) return false;
      return row.id === send.hostSendId || rowArchivedItemId(row) === send.hostSendId;
    });
    if (byHost != null) { recorded.add(byHost); continue; }
    const byToken = send.correlationId == null ? undefined : users.find((candidate) => {
      if (recorded.has(candidate)) return false;
      const row = archivedRows[candidate];
      if (!matchesArchivedSession(row, sendSession)) return false;
      return row.correlationId === send.correlationId;
    });
    if (byToken != null) { recorded.add(byToken); continue; }
    const byEcho = users.find((candidate) => {
      if (recorded.has(candidate)) return false;
      const row = archivedRows[candidate];
      if (!matchesArchivedSession(row, sendSession)) return false;
      return isRecordedEcho(existingEcho, row);
    });
    if (byEcho != null) recorded.add(byEcho);
  }

  // Pass 1B: match remaining un-echoed sends by exact hostSendId or correlationId.
  const pendingBoundary: ChatSend[] = [];
  for (const send of sends) {
    if (send.echo || alreadyEchoed?.has(send.id) || echoes.has(send.id)
      || send.echoEligible === false || send.neverWritten) continue;
    const sendSession = send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId ?? null;
    const hostRow = send.hostSendId == null ? undefined : users.find((candidate) => {
      if (recorded.has(candidate)) return false;
      const row = archivedRows[candidate];
      if (!matchesArchivedSession(row, sendSession)) return false;
      return row.id === send.hostSendId || rowArchivedItemId(row) === send.hostSendId;
    });
    if (hostRow != null) {
      recorded.add(hostRow);
      echoes.set(send.id, sendEchoOf(archivedRows[hostRow]));
      continue;
    }
    if (send.matchedRow) continue;
    const byToken = send.correlationId == null ? undefined : users.find((candidate) => {
      if (recorded.has(candidate)) return false;
      const row = archivedRows[candidate];
      if (!matchesArchivedSession(row, sendSession)) return false;
      return row.correlationId === send.correlationId;
    });
    if (byToken != null) {
      recorded.add(byToken);
      echoes.set(send.id, sendEchoOf(archivedRows[byToken]));
      continue;
    }
    if ((send.uncertain || (send.delivered && !send.unconfirmed)) && send.echoBoundary?.lastRowId != null) {
      pendingBoundary.push(send);
    }
  }

  // Pass 2: durable loaded `lastRowId` append-window exact match against unreserved, session/epoch-proven archived rows only.
  if (pendingBoundary.length === 0) return echoes;
  const archivedBoundaryIndex = buildBoundaryIndex(archivedRows);
  for (const send of pendingBoundary) {
    const match = findBoundaryExactMatch(
      archivedRows, users, recorded, archivedBoundaryIndex, send, send.echoBoundary!.sourceSessionId,
    );
    if (match != null) {
      recorded.add(match);
      echoes.set(send.id, sendEchoOf(archivedRows[match]));
    }
  }
  return echoes;
}

export interface ArchivedPendingSlice {
  key: string;
  rows: readonly NormalizedChatMessage[];
}

export interface ArchivedPendingPlacement {
  send: ChatSend;
  /** Inclusive start and exclusive end indices of the owning visit inside `slice.rows`. */
  visitStart: number;
  visitEnd: number;
}

interface ArchivedVisitSpan {
  sliceKey: string;
  session: string | null;
  scope: string | null;
  start: number;
  end: number;
  oldestMs: number | null;
  newestMs: number | null;
  rowTimeById: Map<string, number | null>;
}

function collectArchivedVisits(slices: readonly ArchivedPendingSlice[]): ArchivedVisitSpan[] {
  const visits: ArchivedVisitSpan[] = [];
  for (const slice of slices) {
    let current: ArchivedVisitSpan | null = null;
    const flush = () => {
      if (current) visits.push(current);
      current = null;
    };
    for (let i = 0; i < slice.rows.length; i++) {
      const row = slice.rows[i];
      const inherited = row.inheritedFromSessionId != null;
      const scope: ArchivedVisitSpan["scope"] = inherited
        ? ((current as ArchivedVisitSpan | null)?.scope ?? null)
        : (rowArchiveScope(row) ?? null);
      const session: ArchivedVisitSpan["session"] = inherited
        ? ((current as ArchivedVisitSpan | null)?.session ?? null)
        : (rowSessionId(row) ?? null);
      const sameVisit = current != null && current.scope === scope
        && (current.session === session || session == null);
      if (!sameVisit) {
        flush();
        current = {
          sliceKey: slice.key,
          session,
          scope,
          start: i,
          end: i + 1,
          oldestMs: null,
          newestMs: null,
          rowTimeById: new Map(),
        };
      } else {
        current!.end = i + 1;
        if (current!.session == null && session != null) current!.session = session;
      }
      if (!inherited) {
        const at = timestampMs(row.timestamp);
        if (at != null) {
          if (current!.oldestMs == null || at < current!.oldestMs) current!.oldestMs = at;
          if (current!.newestMs == null || at > current!.newestMs) current!.newestMs = at;
        }
        if (!current!.rowTimeById.has(row.id)) current!.rowTimeById.set(row.id, at);
        const archivedId = rowArchivedItemId(row);
        if (archivedId && !current!.rowTimeById.has(archivedId)) current!.rowTimeById.set(archivedId, at);
      }
    }
    flush();
  }
  return visits;
}

/** Assigns each unresolved outside send to at most one owning archived visit across all loaded slices,
 *  using its exact source boundary first and a bounded visit interval `[oldestMs, newestMs]` otherwise. */
export function assignArchivedPendingSends(
  sends: readonly ChatSend[],
  slices: readonly ArchivedPendingSlice[],
  outside: ReadonlySet<string>,
  echoes: ReadonlyMap<string, SendEcho>,
  alreadyShownRows: readonly NormalizedChatMessage[] = [],
): Map<string, ArchivedPendingPlacement[]> {
  const placements = new Map<string, ArchivedPendingPlacement[]>();
  if (sends.length === 0 || slices.length === 0 || outside.size === 0) return placements;
  const visits = collectArchivedVisits(slices);
  if (visits.length === 0) return placements;
  const reservedIds = new Set<string>();
  const reservedCorrelations = new Set<string>();
  for (const row of alreadyShownRows) {
    reservedIds.add(row.id);
    if (row.correlationId) reservedCorrelations.add(row.correlationId);
  }
  for (const slice of slices) {
    for (const row of slice.rows) {
      reservedIds.add(row.id);
      if (row.correlationId) reservedCorrelations.add(row.correlationId);
    }
  }
  const pickTightestInterval = (candidates: readonly ArchivedVisitSpan[], sendAt: number): ArchivedVisitSpan | undefined => {
    const inside = candidates.filter((v) => v.oldestMs != null && v.newestMs != null && sendAt >= v.oldestMs && sendAt <= v.newestMs);
    if (inside.length === 0) return undefined;
    if (inside.length === 1) return inside[0];
    return inside.reduce((best, item) => ((item.newestMs! - item.oldestMs!) < (best.newestMs! - best.oldestMs!) ? item : best));
  };
  for (const send of sends) {
    if (!outside.has(send.id) || echoes.has(send.id)) continue;
    if (send.delivered === true && !send.unconfirmed) continue;
    if (reservedIds.has(send.id) || (send.correlationId != null && reservedCorrelations.has(send.correlationId))) continue;
    const sendSession = send.matchedRow?.source.source_session_id ?? send.echoBoundary?.sourceSessionId ?? null;
    const lastRowId = send.echoBoundary?.lastRowId ?? null;
    const sendAt = send.flowAtMs ?? send.sentAtMs;
    let owner: ArchivedVisitSpan | undefined;
    if (sendSession != null) {
      const sessionVisits = visits.filter((v) => v.session === sendSession);
      if (lastRowId != null) {
        const byBoundary = sessionVisits.filter((v) => v.rowTimeById.has(lastRowId));
        if (byBoundary.length === 1) {
          owner = byBoundary[0];
        } else if (byBoundary.length > 1) {
          owner = pickTightestInterval(byBoundary, sendAt) ?? byBoundary.reduce<ArchivedVisitSpan | undefined>((best, v) => {
            const rowAt = v.rowTimeById.get(lastRowId);
            if (rowAt == null || rowAt > sendAt) return best;
            if (!best) return v;
            const bestAt = best.rowTimeById.get(lastRowId);
            return bestAt == null || (sendAt - rowAt) < (sendAt - bestAt) ? v : best;
          }, undefined);
        }
      }
      if (!owner) owner = pickTightestInterval(sessionVisits, sendAt);
    } else {
      owner = pickTightestInterval(visits, sendAt);
    }
    if (!owner) continue;
    reservedIds.add(send.id);
    if (send.correlationId) reservedCorrelations.add(send.correlationId);
    const list = placements.get(owner.sliceKey) ?? [];
    list.push({ send, visitStart: owner.start, visitEnd: owner.end });
    placements.set(owner.sliceKey, list);
  }
  return placements;
}

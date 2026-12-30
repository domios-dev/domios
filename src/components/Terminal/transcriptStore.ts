import { useCallback, useMemo, useSyncExternalStore } from "react";
import { ChatStateWriter, recordChatWindowWrite } from "../../lib/chatStateJournal";
import {
  createTranscriptState,
  expandTranscriptGap,
  matchesMatchedRow,
  parseItemCountingCursor,
  reduceTranscript,
  releaseReadHistory,
  resolveLiveRowAppends,
  trimReadingHistory,
  type ItemCountingCursor,
  type LiveRowAppend,
  type LiveRowAppendResult,
  type LiveRowHashCache,
  type NormalizedChatMessage,
  type TranscriptAuthority,
  type TranscriptBatch,
  type TranscriptOutcome,
  type TranscriptRange,
  type TranscriptState,
} from "@codeterm/chat-core";
import type { ChatSendStatus } from "./chatSendStatus";
import { createPendingEchoStamps, echoStampOf, type EchoStamp, type PendingEchoStamps } from "./chatSendReconcileTrigger";
import { frameNotifications } from "./frameNotifications";
import { transcriptHoldsKnownTail, type KnownChatWindow } from "./chatSessionAuthority";

export interface TranscriptWindow {
  transcript: TranscriptState;
  anchorKey: string | null;
  snapshotBinding?: string;
}

/** The only committed-history store. It outlives the hook so a Terminal <-> Chat
 *  switch restores the same window instead of building a second copy. */
const windows = new Map<string, TranscriptWindow>();
const knownWindows = new Map<string, KnownChatWindow>();
const listeners = new Map<string, Set<() => void>>();
const pendingEchoStamps = new Map<string, PendingEchoStamps>();
const liveRowHashes = new Map<string, LiveRowHashCache>();
const MAX_TRANSCRIPT_WINDOWS = 8;
export const MAX_UNSUBSCRIBED_TRANSCRIPT_CHARS = 3_000_000;
const MAX_TRANSCRIPT_MEMOS = 256;
const MAX_PENDING_STAMP_WINDOWS = 32;

const segmentCharsCache = new WeakMap<readonly NormalizedChatMessage[], number>();

function estimateRowChars(row: NormalizedChatMessage): number {
  let chars = 96 + (row.content?.length ?? 0);
  if (row.toolInput && typeof row.toolInput === "object") {
    for (const value of Object.values(row.toolInput)) {
      if (typeof value === "string") chars += value.length;
    }
  }
  if (row.toolResult) chars += row.toolResult.length;
  if (row.toolEdits?.length) {
    for (const edit of row.toolEdits) chars += edit.old.length + edit.new.length;
  }
  if (row.fileDiffs?.length) {
    for (const diff of row.fileDiffs) {
      for (const hunk of diff.hunks) {
        for (const line of hunk.lines) chars += line.length;
      }
    }
  }
  return chars;
}

export function estimateTranscriptChars(state: TranscriptState): number {
  let total = 0;
  for (const segment of state.segments) {
    let chars = segmentCharsCache.get(segment.rows);
    if (chars === undefined) {
      chars = 0;
      for (let i = 0; i < segment.rows.length; i++) chars += estimateRowChars(segment.rows[i]);
      segmentCharsCache.set(segment.rows, chars);
    }
    total += chars;
  }
  return total;
}

export function estimateTabTranscriptChars(tabId: string): number {
  const prefix = `${tabId}:`;
  let total = 0;
  for (const [key, win] of windows) {
    if (key.startsWith(prefix)) total += estimateTranscriptChars(win.transcript);
  }
  return total;
}

const EMPTY_WINDOW: TranscriptWindow = { transcript: createTranscriptState(), anchorKey: null };
const notifications = frameNotifications((key) => {
  for (const listener of listeners.get(key) ?? []) listener();
}, {
  request: (callback) => globalThis.requestAnimationFrame(callback),
  cancel: (handle) => globalThis.cancelAnimationFrame(handle),
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  holdWhenHidden: true,
});

let boundDocument: Document | null = null;
const onDocumentInteraction = () => notifications.deferForInteraction();
const onDocumentVisibility = () => {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "hidden") notifications.pause();
  else notifications.flushAll();
};
const INTERACTION_EVENTS = ["keydown", "beforeinput", "compositionupdate", "pointerdown"] as const;

function detachDocumentListeners(): void {
  if (!boundDocument) return;
  for (const type of INTERACTION_EVENTS) boundDocument.removeEventListener(type, onDocumentInteraction, true);
  boundDocument.removeEventListener("visibilitychange", onDocumentVisibility);
  boundDocument = null;
}

function ensureDocumentListeners(): void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  if (boundDocument === document) return;
  detachDocumentListeners();
  boundDocument = document;
  for (const type of INTERACTION_EVENTS) document.addEventListener(type, onDocumentInteraction, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onDocumentVisibility);
}

/** Only pure assistant/thinking prose deltas are paced; tool calls, questions, approvals,
 *  errors, user echoes, and markers flush immediately with all pending text ahead of them. */
function isPaceableStreamRows(rows: readonly NormalizedChatMessage[]): boolean {
  if (rows.length === 0) return false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type !== "assistant" && row.type !== "thinking") return false;
    if (
      row.interactive?.length
      || row.toolId
      || row.toolName
      || row.toolError
      || row.timelineMarker
      || row.contextCompaction
      || row.sessionIntent
      || row.systemSubtype
      || row.level === "error"
      || row.isCompactSummary
    ) {
      return false;
    }
  }
  return true;
}

export function flushTranscriptWindow(key: string): void {
  notifications.flush(key);
}

export function deferTranscriptForInteraction(): void {
  notifications.deferForInteraction();
}

export function transcriptWindowKey(tabId: string, agentSessionId: string | null): string {
  return `${tabId}:${agentSessionId ?? ""}`;
}

export function readTranscriptWindow(key: string): TranscriptWindow {
  return windows.get(key) ?? EMPTY_WINDOW;
}

export function rememberTranscriptWindow(key: string, knownWindow: KnownChatWindow): void {
  knownWindows.delete(key);
  knownWindows.set(key, knownWindow);
  if (knownWindows.size > MAX_TRANSCRIPT_MEMOS) knownWindows.delete(knownWindows.keys().next().value!);
}

export function readTranscriptMemo(key: string): KnownChatWindow | undefined {
  const known = knownWindows.get(key);
  if (known) rememberTranscriptWindow(key, known);
  return known;
}

export function retainedTranscriptMemo(key: string): KnownChatWindow | undefined {
  const win = windows.get(key);
  if (!win?.snapshotBinding) return undefined;
  const known = readTranscriptMemo(key);
  return known && transcriptHoldsKnownTail(win.transcript, known) ? known : undefined;
}

export function forgetTranscriptWindowCursor(key: string): void {
  knownWindows.delete(key);
}

export function markTranscriptSnapshotReady(key: string, nonce: string | null | undefined): void {
  const current = readTranscriptWindow(key);
  const snapshotBinding = `${key}|${nonce ?? ""}`;
  if (current.snapshotBinding !== snapshotBinding) publish(key, { ...current, snapshotBinding });
}

export function transcriptStoreStats(): { windowCount: number; unsubscribedChars: number; totalChars: number } {
  let unsubscribedChars = 0;
  let totalChars = 0;
  for (const [key, win] of windows) {
    const chars = estimateTranscriptChars(win.transcript);
    totalChars += chars;
    if ((listeners.get(key)?.size ?? 0) === 0) unsubscribedChars += chars;
  }
  return { windowCount: windows.size, unsubscribedChars, totalChars };
}

function evictUnsubscribedWindows(protectedKey?: string): void {
  let unsubscribedChars = 0;
  for (const [key, win] of windows) {
    if ((listeners.get(key)?.size ?? 0) === 0) unsubscribedChars += estimateTranscriptChars(win.transcript);
  }
  for (const key of windows.keys()) {
    if (windows.size <= MAX_TRANSCRIPT_WINDOWS && unsubscribedChars <= MAX_UNSUBSCRIBED_TRANSCRIPT_CHARS) break;
    if (key === protectedKey || (listeners.get(key)?.size ?? 0) > 0) continue;
    const removed = windows.get(key);
    if (removed) unsubscribedChars -= estimateTranscriptChars(removed.transcript);
    windows.delete(key);
    pendingEchoStamps.delete(key);
    liveRowHashes.delete(key);
    notifications.remove(key);
  }
}

function publish(key: string, next: TranscriptWindow, coalesce = false): void {
  ensureDocumentListeners();
  windows.delete(key);
  windows.set(key, next);
  evictUnsubscribedWindows(key);
  if (coalesce && typeof globalThis.requestAnimationFrame === "function") notifications.enqueue(key);
  else notifications.immediate(key);
}

/** Reduce one batch into the stored window and report what the reducer decided;
 *  `recover_gap` / `rotated` are the recovery signals. */
export function commitTranscriptBatch(key: string, batch: TranscriptBatch, reading = false): TranscriptOutcome {
  const current = readTranscriptWindow(key);
  const { state, outcome } = reduceTranscript(current.transcript, batch, undefined, reading);
  if (state !== current.transcript) {
    const pace = batch.kind === "delta" && isPaceableStreamRows(batch.rows);
    publish(key, { ...current, transcript: state }, pace);
    stampLandedEchoes(key, batch.rows, batch.authority.sourceSessionId);
  }
  return outcome;
}

function updateTranscript(key: string, update: (state: TranscriptState) => TranscriptState): void {
  const current = readTranscriptWindow(key);
  const transcript = update(current.transcript);
  recordChatWindowWrite(key, ChatStateWriter.TranscriptTrim, transcript !== current.transcript);
  if (transcript !== current.transcript) publish(key, { ...current, transcript });
}

/** Bounds the pages loaded around a reader of older history; the far side is the one the reader moves away from. */
export function trimTranscriptReading(key: string, visibleIds: ReadonlySet<string>, side: "newer" | "older"): void {
  updateTranscript(key, (state) => trimReadingHistory(state, visibleIds, side));
}

/** The reader is back at the tail: older pages that no longer join it, or `all` of them, are forgotten. */
export function releaseTranscriptReading(key: string, all = false): void {
  updateTranscript(key, (state) => releaseReadHistory(state, all));
}

export interface LiveReplayEvent {
  authority: TranscriptAuthority;
  range: TranscriptRange | null;
  itemCursor?: ItemCountingCursor | null;
  cursor?: string | null;
  messages: NormalizedChatMessage[];
  appends?: readonly LiveRowAppend[];
}

export interface LiveReplayOutcome {
  cursorOutcome: TranscriptOutcome;
  outcome: TranscriptOutcome;
}

function resolveAppendsForTranscript(
  key: string,
  transcript: TranscriptState,
  authority: TranscriptAuthority,
  appends: readonly LiveRowAppend[],
  preview = false,
): LiveRowAppendResult {
  const owned = transcript.authority?.sourceSessionId === authority.sourceSessionId
    && transcript.authority?.sessionBindingNonce === authority.sessionBindingNonce;
  if (!owned) return resolveLiveRowAppends(() => undefined, appends);
  let cache = liveRowHashes.get(key);
  if (!cache) liveRowHashes.set(key, cache = new Map());
  return resolveLiveRowAppends((id) => {
    for (let segment = transcript.segments.length - 1; segment >= 0; segment--) {
      const rows = transcript.segments[segment].rows;
      for (let index = rows.length - 1; index >= 0; index--) if (rows[index].id === id) return rows[index];
    }
    return undefined;
  }, appends, preview ? new Map(cache) : cache);
}

/** Reduce a buffered sequence of live events in order and publish once at the end,
 *  preserving exact dedupe, append resolution, and gap/rotation outcomes. */
export function commitTranscriptReplay(
  key: string,
  events: readonly LiveReplayEvent[],
  options: { snapshotFirst?: boolean; reading?: boolean } = {},
): LiveReplayOutcome[] {
  if (events.length === 0) return [];
  const { snapshotFirst = false, reading = false } = options;
  const current = readTranscriptWindow(key);
  let state = current.transcript;
  let anchorKey = current.anchorKey;
  let publishedSnapshot = false;
  const outcomes: LiveReplayOutcome[] = [];
  const echoBatches: Array<{ rows: NormalizedChatMessage[]; ownerSessionId: string | null }> = [];

  let allPaceable = !publishedSnapshot;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const appended = event.appends?.length
      ? resolveAppendsForTranscript(key, state, event.authority, event.appends) : null;
    const kind = snapshotFirst && index === 0 ? "snapshot" : "delta";
    if (kind === "snapshot") {
      knownWindows.delete(key);
      publishedSnapshot = true;
      allPaceable = false;
    }
    const rows = appended ? [...event.messages, ...appended.rows] : event.messages;
    if (allPaceable && !isPaceableStreamRows(rows)) allPaceable = false;
    const prevState = state;
    const reduced = reduceTranscript(
      state,
      {
        kind,
        authority: event.authority,
        range: event.range,
        itemCursor: event.itemCursor ?? parseItemCountingCursor(event.cursor),
        rows,
      },
      undefined,
      kind === "snapshot" ? false : reading,
    );
    state = reduced.state;
    if (kind === "snapshot" && reduced.outcome === "rotated") anchorKey = null;
    if (state !== prevState || kind === "snapshot") {
      echoBatches.push({ rows, ownerSessionId: event.authority.sourceSessionId });
    }
    outcomes.push({
      cursorOutcome: reduced.outcome,
      outcome: appended?.verdicts.includes("mismatch") ? "recover_gap" : reduced.outcome,
    });
  }

  if (state !== current.transcript || anchorKey !== current.anchorKey || publishedSnapshot) {
    publish(key, { ...current, transcript: state, anchorKey }, allPaceable);
    for (const batch of echoBatches) stampLandedEchoes(key, batch.rows, batch.ownerSessionId);
  }
  return outcomes;
}

/** Resolves live row appends against this window's stored rows. Rows held under another
 *  authority never serve as a base, so their appends report `mismatch`. A `preview` leaves
 *  the remembered hashes as they are for the commit that follows it. */
export function resolveTranscriptAppends(
  key: string,
  authority: TranscriptAuthority,
  appends: readonly LiveRowAppend[],
  preview = false,
): LiveRowAppendResult {
  return resolveAppendsForTranscript(key, readTranscriptWindow(key).transcript, authority, appends, preview);
}

export function expandTranscriptWindowGap(
  key: string,
  gapId: string,
  page: readonly NormalizedChatMessage[],
): TranscriptOutcome {
  const current = readTranscriptWindow(key);
  const { state, outcome } = expandTranscriptGap(current.transcript, gapId, page);
  if (state !== current.transcript) {
    publish(key, { ...current, transcript: state });
    stampLandedEchoes(key, page, state.authority?.sourceSessionId ?? null);
  }
  return outcome;
}

function stampLandedEchoes(key: string, rows: readonly NormalizedChatMessage[], ownerSessionId: string | null): void {
  const pending = pendingEchoStamps.get(key);
  if (!pending?.size) return;
  for (const stamp of pending.landedIn(rows, ownerSessionId)) {
    if (stampEchoRow(key, stamp) !== "absent") pending.forget(stamp.send_id);
  }
}

/** Stamps the delivered send's echo row with its correlation token. With `rememberAbsent`, an echo row that has not
 *  landed in this window yet is remembered (slim and bounded) and stamped by the commit that carries it. */
export function stampConfirmedTranscriptRow(key: string, status: ChatSendStatus, rememberAbsent = false): boolean {
  const stamp = echoStampOf(status);
  if (!stamp) {
    pendingEchoStamps.get(key)?.forget(status.send_id);
    return false;
  }
  const outcome = stampEchoRow(key, stamp);
  if (outcome !== "absent") pendingEchoStamps.get(key)?.forget(stamp.send_id);
  else if (rememberAbsent && canLandInWindow(key, stamp)) rememberPendingEchoStamp(key, stamp);
  return outcome === "stamped";
}

/** A window bound to another session can never receive this row. */
function canLandInWindow(key: string, stamp: EchoStamp): boolean {
  const session = readTranscriptWindow(key).transcript.authority?.sourceSessionId;
  return session == null || session === stamp.matched_row.source.source_session_id;
}

export function forgetPendingEchoStamps(key: string): void {
  pendingEchoStamps.delete(key);
}

export function pendingEchoStampCount(key: string): number {
  return pendingEchoStamps.get(key)?.size ?? 0;
}

function rememberPendingEchoStamp(key: string, stamp: EchoStamp): void {
  const pending = pendingEchoStamps.get(key) ?? createPendingEchoStamps();
  pendingEchoStamps.delete(key);
  pendingEchoStamps.set(key, pending);
  if (pendingEchoStamps.size > MAX_PENDING_STAMP_WINDOWS) pendingEchoStamps.delete(pendingEchoStamps.keys().next().value!);
  pending.remember(stamp);
}

function stampEchoRow(key: string, stamp: EchoStamp): "stamped" | "claimed" | "absent" {
  const matchedRow = stamp.matched_row;
  const current = readTranscriptWindow(key);
  if (current.transcript.authority?.sourceSessionId !== matchedRow.source.source_session_id) return "absent";
  let found = false;
  let changed = false;
  const segments = current.transcript.segments.map((segment) => ({
    ...segment,
    rows: segment.rows.map((row) => {
      if (!matchesMatchedRow(row, matchedRow)) return row;
      found = true;
      if (row.correlationId != null && row.correlationId !== stamp.correlationId) return row;
      if (row.correlationId === stamp.correlationId) return row;
      changed = true;
      return { ...row, correlationId: stamp.correlationId };
    }),
  }));
  if (!found) return "absent";
  if (changed) publish(key, { ...current, transcript: { ...current.transcript, segments } });
  return changed || segments.some((segment) => segment.rows.some((row) =>
    matchesMatchedRow(row, matchedRow) && row.correlationId === stamp.correlationId)) ? "stamped" : "claimed";
}

export function setTranscriptAnchor(key: string, anchorKey: string | null): void {
  const current = readTranscriptWindow(key);
  recordChatWindowWrite(key, ChatStateWriter.TranscriptAnchor, current.anchorKey !== anchorKey);
  if (current.anchorKey === anchorKey) return;
  publish(key, { ...current, anchorKey });
}

export function resetTranscriptWindow(key: string, preserveAnchor = false): void {
  knownWindows.delete(key);
  pendingEchoStamps.delete(key);
  liveRowHashes.delete(key);
  if (!windows.has(key)) return;
  const current = readTranscriptWindow(key);
  publish(key, {
    transcript: createTranscriptState(),
    anchorKey: preserveAnchor ? current.anchorKey : null,
  });
}

export function reconcileTranscriptWindow(
  key: string,
  batch: TranscriptBatch,
): TranscriptOutcome {
  const current = readTranscriptWindow(key);
  if (batch.kind === "snapshot" && batch.placement !== "oldest") knownWindows.delete(key);
  const { state, outcome } = reduceTranscript(current.transcript, batch);
  publish(key, {
    ...current,
    transcript: state,
    anchorKey: outcome === "rotated" ? null : current.anchorKey,
  });
  stampLandedEchoes(key, batch.rows, batch.authority.sourceSessionId);
  return outcome;
}

export function reconcileArchivedWindow(
  key: string,
  authority: TranscriptAuthority,
  rows: readonly NormalizedChatMessage[] | undefined,
): void {
  if (!rows?.length) return;
  reconcileTranscriptWindow(key, {
    kind: "snapshot",
    authority,
    range: null,
    placement: "oldest",
    rows: [...rows],
  });
}

/** Carry materialized archived rows across a same-tab, same-nonce `null -> sessionId` bind
 *  so the pane stays populated while the newly bound session's first `chat_start` is in flight. */
export function carryPendingArchivedWindow(
  tabId: string,
  sessionId: string | null,
  nonce: string | null | undefined,
): void {
  if (sessionId == null || !nonce) return;
  const targetKey = transcriptWindowKey(tabId, sessionId);
  const existing = windows.get(targetKey);
  if (
    existing?.transcript.authority != null
    && existing.transcript.authority.sourceSessionId === sessionId
    && existing.transcript.authority.sessionBindingNonce === nonce
  ) {
    return;
  }
  const pending = windows.get(transcriptWindowKey(tabId, null));
  if (!pending) return;
  const authority = pending.transcript.authority;
  if (authority?.sourceSessionId !== null || authority.sessionBindingNonce !== nonce) return;
  const archived = pending.transcript.segments.filter(
    (segment) => segment.range == null && segment.placement === "oldest" && segment.rows.length > 0,
  );
  if (archived.length === 0 || archived.length !== pending.transcript.segments.length) return;
  const lastSegment = archived[archived.length - 1];
  const lastRow = lastSegment.rows[lastSegment.rows.length - 1];
  const carried = lastRow.type === "system"
    && (lastRow.systemSubtype === "provider_handoff" || lastRow.systemSubtype === "context_epoch_boundary")
    ? [
      ...archived.slice(0, -1),
      {
        ...lastSegment,
        rows: [
          ...lastSegment.rows.slice(0, -1),
          { ...lastRow, pendingBoundaryReplacementId: `${lastRow.id}${sessionId}` },
        ],
      },
    ]
    : archived;
  windows.set(targetKey, {
    transcript: {
      ...createTranscriptState(),
      authority: { sourceSessionId: sessionId, sessionBindingNonce: nonce },
      segments: carried,
      ...(pending.transcript.expandedGaps ? { expandedGaps: [...pending.transcript.expandedGaps] } : {}),
    },
    anchorKey: pending.anchorKey,
  });
}

export function clearTranscriptWindows(): void {
  knownWindows.clear();
  pendingEchoStamps.clear();
  liveRowHashes.clear();
  notifications.clear();
  detachDocumentListeners();
  for (const key of [...windows.keys()]) {
    windows.delete(key);
    for (const listener of listeners.get(key) ?? []) listener();
  }
}

function subscribe(key: string, onChange: () => void): () => void {
  const existing = listeners.get(key) ?? new Set<() => void>();
  existing.add(onChange);
  listeners.set(key, existing);
  return () => {
    existing.delete(onChange);
    if (existing.size === 0) {
      listeners.delete(key);
      notifications.remove(key);
      // Trim older backfilled pages on unmount when the reader is at the tail; keep the live tail for instant remount.
      const current = windows.get(key);
      if (current && current.anchorKey === null) {
        const trimmed = releaseReadHistory(current.transcript, true);
        if (trimmed !== current.transcript) windows.set(key, { ...current, transcript: trimmed });
      }
      evictUnsubscribedWindows();
    }
  };
}

const IGNORE_CHANGE = () => {};

/** A held view keeps its subscription, so the window is never evicted, but
 *  renders the window it last saw until it is live again. */
export function useTranscriptWindow(key: string, live = true, retained = true): TranscriptWindow {
  const held = useMemo(() => !retained ? EMPTY_WINDOW : live ? null : readTranscriptWindow(key), [key, live, retained]);
  const subscribeToKey = useCallback(
    (onChange: () => void) => retained ? subscribe(key, held ? IGNORE_CHANGE : onChange) : IGNORE_CHANGE,
    [key, held, retained],
  );
  const read = useCallback(() => held ?? readTranscriptWindow(key), [key, held]);
  return useSyncExternalStore(subscribeToKey, read, read);
}

/** Keeps the window retained like a live view, but re-renders only when the selected value changes. */
export function useTranscriptWindowSelector<T extends boolean | number | string | null>(key: string, select: (window: TranscriptWindow) => T): T {
  const subscribeToKey = useCallback((onChange: () => void) => subscribe(key, onChange), [key]);
  const read = () => select(readTranscriptWindow(key));
  return useSyncExternalStore(subscribeToKey, read, read);
}

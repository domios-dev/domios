import type { HostTranscriptChange, HostTranscriptOlder, HostTranscriptPage, HostTranscriptRow, HostTranscriptSourceUnavailable } from "./hostTranscript";
import { changeHostRows } from "./hostTranscriptChanges";
import { cutContains, hostPageCut, pageCutVersion, pruneHostPageCuts, rememberHostPageCut, type HostPageCut } from "./hostTranscriptCoverage";

export interface HostBackfillToken { readonly epoch: string; readonly generation: number; readonly revision: number; readonly request: number;
  readonly direction: "older" | "newer" | "around"; readonly before: number; readonly beforeId?: string; readonly afterId?: string; readonly targetId?: string; readonly edgeSeq?: number }
export interface HostRowTarget { readonly epoch: string; readonly id: string }
export interface HostFocusOptions { readonly keepFirst?: string; readonly keepLast?: string }
export interface HostListFailure { readonly reason: HostTranscriptSourceUnavailable | null; readonly detail: string | null }
export interface HostListState {
  readonly epoch: string | null;
  readonly revision: number;
  readonly generation: number;
  /** Local read-completion identity; history/jump tokens never advance it. */
  readonly attachIdentity?: object;
  readonly phase: "empty" | "attaching" | "pending" | "attached" | "resync" | "failed" | "closed";
  readonly failure: HostListFailure | null;
  readonly rows: readonly HostTranscriptRow[];
  readonly start: number;
  readonly end: number;
  readonly older: HostTranscriptOlder;
  readonly olderBoundarySeq: number | null;
  readonly versions: readonly number[];
  readonly pageCuts: readonly HostPageCut[];
  readonly index: ReadonlyMap<string, number>;
  readonly focus: { first: string; last: string; following: boolean; keepFirst?: string; keepLast?: string } | null;
  readonly beforeId: string | null;
  readonly afterId: string | null;
  readonly latestSeq: number | null;
  readonly latestRevision: number;
  readonly removals: ReadonlyMap<string, number>;
  readonly skippedChanges: ReadonlyMap<string, { seq: number; revision: number }>;
  readonly skippedOverflow: number;
  readonly buffered: readonly HostTranscriptChange[];
  readonly backfills: ReadonlyMap<number, HostBackfillToken>;
  readonly nextRequest: number;
  readonly followLimit?: number;
}
const MAX_BUFFERED_CHANGES = 256;
const MAX_BACKFILLS = 64;
const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;
const rowValid = (row: HostTranscriptRow) => Boolean(row.id) && Number.isSafeInteger(row.seq);

export function createHostList(): HostListState {
  return { epoch: null, revision: 0, generation: 0, phase: "empty", failure: null, rows: [], start: 0, end: 0, older: "complete", olderBoundarySeq: null,
    versions: [], pageCuts: [], index: new Map(), focus: null, beforeId: null, afterId: null, latestSeq: null, latestRevision: 0,
    removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1, buffered: [], backfills: new Map(), nextRequest: 0 };
}

export function beginHostAttach(state: HostListState): HostListState {
  return { ...state, generation: state.generation + 1, phase: "attaching", failure: null, buffered: [], backfills: new Map(), removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1 };
}

export function failHostAttach(state: HostListState, generation: number, failure: HostListFailure | null = null): HostListState {
  return state.phase === "attaching" && state.generation === generation ? failHostList(state, failure) : state;
}

export function failHostList(state: HostListState, failure: HostListFailure | null = null): HostListState {
  return { ...resync(state), phase: "failed", failure,
    ...(state.phase === "attaching" && failure?.reason ? { attachIdentity: {} } : {}) };
}

export function receiveHostPending(state: HostListState, generation: number, page: HostTranscriptPage): HostListState {
  if (state.phase !== "attaching" || state.generation !== generation) return state;
  if (!pageValid(page) || page.rows.length !== 0 || page.older !== "complete") return resync(state);
  return { ...state, attachIdentity: {}, phase: "pending", failure: null, buffered: [], backfills: new Map(), removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1 };
}

function resync(state: HostListState): HostListState {
  return state.phase === "resync" ? state : { ...state, phase: "resync", olderBoundarySeq: null, buffered: [], backfills: new Map(), removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1 };
}

function coherentRows(rows: readonly HostTranscriptRow[]): boolean {
  const ids = new Set<string>(), positions = new Set<number>();
  for (const row of rows) {
    if (!rowValid(row) || ids.has(row.id) || positions.has(row.seq)) return false;
    ids.add(row.id); positions.add(row.seq);
  }
  return true;
}

function pageValid(page: HostTranscriptPage): boolean {
  return Boolean(page.epoch) && integer(page.revision) && integer(page.start) && integer(page.end) && page.start <= page.end
    && (page.older === "available" || page.older === "complete" || page.older === "lost") && coherentRows(page.rows);
}

function ordered(rows: Iterable<HostTranscriptRow>): HostTranscriptRow[] {
  return Array.from(rows).sort((left, right) => left.seq - right.seq);
}

function pruneRemovals(removals: ReadonlyMap<string, number>, backfills: ReadonlyMap<number, HostBackfillToken>): ReadonlyMap<string, number> {
  if (!backfills.size) return new Map();
  const oldest = Math.min(...Array.from(backfills.values(), token => token.revision));
  return new Map(Array.from(removals).filter(([, revision]) => revision > oldest));
}

function pruneSkippedChanges(state: HostListState, backfills: ReadonlyMap<number, HostBackfillToken>) {
  const oldest = backfills.size ? Math.min(...Array.from(backfills.values(), token => token.revision)) : Infinity;
  return { skippedChanges: new Map(Array.from(state.skippedChanges).filter(([, value]) => value.revision > oldest)),
    skippedOverflow: state.skippedOverflow > oldest ? state.skippedOverflow : -1 };
}

/** A page must cover live mutations omitted outside the loaded reading window. */
export function hostPageNeedsRefresh(state: HostListState, token: HostBackfillToken, page: HostTranscriptPage): boolean {
  if (state.epoch !== page.epoch || state.backfills.get(token.request) !== token) return false;
  if (state.skippedOverflow > page.revision) return true;
  const cut = hostPageCut(page.rows, page.revision, token.direction === "around" ? undefined : token.direction, token.edgeSeq);
  const uncovered = (id: string, revision: number) => {
    const index = state.index.get(id);
    return index == null || state.versions[index] < revision;
  };
  return page.rows.some(row => {
    const revision = state.skippedChanges.get(row.id)?.revision ?? -1;
    return revision > page.revision && uncovered(row.id, revision);
  }) || Array.from(state.skippedChanges).some(([id, value]) => value.revision > page.revision && uncovered(id, value.revision) && (cut ? cutContains(cut, value.seq)
      : token.direction === "around" ? id === token.targetId : token.edgeSeq != null
        && (token.direction === "older" ? value.seq < token.edgeSeq : value.seq > token.edgeSeq)));
}

function applyChange(state: HostListState, change: HostTranscriptChange): HostListState {
  if (change.epoch !== state.epoch || change.revision <= state.revision) return state;
  if (!integer(change.revision) || change.revision !== state.revision + 1 || !coherentRows(change.upserts)) return resync(state);
  const removed = new Set(change.removals);
  if (removed.size !== change.removals.length || change.upserts.some(row => removed.has(row.id))) return resync(state);
  const next = changeHostRows(state, change);
  if (!next) return resync(state);
  const following = next.focus?.following ?? true;
  const ceiling = following
    ? Math.min(HOST_MAX_LOADED_ROWS, Math.max(HOST_LOADED_ROW_LIMIT, state.followLimit ?? HOST_LOADED_ROW_LIMIT, state.rows.length))
    : HOST_MAX_LOADED_ROWS;
  return retainHostList(next, following ? "top" : "focus", ceiling);
}

export function receiveHostChange(state: HostListState, change: HostTranscriptChange): HostListState {
  if (state.phase === "closed" || state.phase === "resync" || state.phase === "failed" || state.phase === "empty") return state;
  if (state.phase === "attaching") {
    if (state.buffered.length >= MAX_BUFFERED_CHANGES) return resync(state);
    return { ...state, buffered: [...state.buffered, change] };
  }
  return applyChange(state, change);
}

export function receiveHostPage(
  state: HostListState,
  generation: number,
  page: HostTranscriptPage,
  tailCut?: { latestSeq: number | null; latestRevision: number },
): HostListState {
  if (state.phase !== "attaching" || generation !== state.generation) return state;
  if (!pageValid(page) || (page.epoch === state.epoch && page.revision < state.revision)) return resync(state);
  const rows = ordered(page.rows);
  const pageLatestSeq = rows[rows.length - 1]?.seq ?? null;
  const latestSeq = tailCut?.latestSeq != null
    ? (pageLatestSeq == null ? tailCut.latestSeq : Math.max(pageLatestSeq, tailCut.latestSeq))
    : pageLatestSeq;
  const latestRevision = tailCut != null ? Math.max(page.revision, tailCut.latestRevision) : page.revision;
  const afterId = latestSeq != null && pageLatestSeq != null && pageLatestSeq < latestSeq
    ? rows[rows.length - 1].id : null;
  let next: HostListState = { ...state, epoch: page.epoch, revision: page.revision, phase: "attached", rows,
    start: page.start, end: page.end, older: page.older, olderBoundarySeq: rows[0]?.seq ?? null, versions: rows.map(() => page.revision),
    index: new Map(rows.map((row, index) => [row.id, index])), beforeId: null, afterId,
    latestSeq, latestRevision, followLimit: HOST_LOADED_ROW_LIMIT,
    focus: page.epoch === state.epoch ? state.focus : null,
    removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1, pageCuts: [], buffered: [], backfills: new Map() };
  for (const change of state.buffered) {
    next = applyChange(next, change);
    if (next.phase === "resync") return resync(state);
  }
  return retainHostList({ ...next, attachIdentity: {} }, (next.focus?.following ?? true) ? "top" : "focus");
}

export function receiveHostCatchup(state: HostListState, generation: number, epoch: string, revision: number,
  changes: readonly HostTranscriptChange[]): HostListState {
  if (state.phase !== "attaching" || generation !== state.generation) return state;
  if (state.epoch == null || epoch !== state.epoch || !integer(revision) || revision < state.revision) return resync(state);
  let next: HostListState = { ...state, phase: "attached", buffered: [] };
  for (const change of changes) {
    if (change.epoch !== epoch || change.revision > revision) return resync(state);
    next = applyChange(next, change);
    if (next.phase === "resync") return resync(state);
  }
  if (next.revision !== revision) return resync(state);
  for (const change of state.buffered) {
    next = applyChange(next, change);
    if (next.phase === "resync") return resync(state);
  }
  return { ...next, attachIdentity: {} };
}

export function beginHostBackfill(state: HostListState): { state: HostListState; token: HostBackfillToken | null } {
  if (state.phase !== "attached" || state.epoch == null || state.older !== "available" || !state.rows.length) return { state, token: null };
  if (state.backfills.size >= MAX_BACKFILLS) return { state, token: null };
  const token: HostBackfillToken = { epoch: state.epoch, generation: state.generation, revision: state.revision, request: state.nextRequest, direction: "older",
    before: state.start, edgeSeq: state.rows[0].seq, beforeId: state.rows[0].id };
  return { state: { ...state, backfills: new Map(state.backfills).set(token.request, token), nextRequest: state.nextRequest + 1 }, token };
}

export function receiveHostBackfill(state: HostListState, token: HostBackfillToken, page: HostTranscriptPage): HostListState {
  return token.direction === "older" ? receiveHistoryPage(state, token, page) : state;
}

export function beginHostNewer(state: HostListState): { state: HostListState; token: HostBackfillToken | null } {
  if (state.phase !== "attached" || state.epoch == null || state.afterId == null || state.backfills.size >= MAX_BACKFILLS) return { state, token: null };
  const token: HostBackfillToken = { epoch: state.epoch, generation: state.generation, revision: state.revision,
    request: state.nextRequest, direction: "newer", before: state.end, afterId: state.afterId, edgeSeq: state.rows[state.rows.length - 1]?.seq };
  return { state: { ...state, backfills: new Map(state.backfills).set(token.request, token), nextRequest: state.nextRequest + 1 }, token };
}

export function receiveHostNewer(state: HostListState, token: HostBackfillToken, page: HostTranscriptPage): HostListState {
  return token.direction === "newer" ? receiveHistoryPage(state, token, page) : state;
}

export function beginHostTarget(state: HostListState, target: HostRowTarget): { state: HostListState; token: HostBackfillToken | null } {
  if (state.phase !== "attached" || state.epoch !== target.epoch) return { state, token: null };
  const token: HostBackfillToken = { epoch: target.epoch, generation: state.generation + 1, revision: state.revision,
    request: state.nextRequest, direction: "around", before: state.start, targetId: target.id };
  return { state: { ...state, generation: token.generation, backfills: new Map([[token.request, token]]),
    removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1, nextRequest: state.nextRequest + 1 }, token };
}

export function receiveHostTarget(state: HostListState, token: HostBackfillToken, page: HostTranscriptPage): HostListState {
  if (state.phase !== "attached" || state.epoch !== token.epoch || state.generation !== token.generation
    || state.backfills.get(token.request) !== token || token.direction !== "around") return state;
  if (hostPageNeedsRefresh(state, token, page)) return state;
  const released = cancelHostBackfill(state, token);
  if (page.epoch !== state.epoch) return released;
  if (!pageValid(page) || page.revision < token.revision) return resync(state);
  const entries: { row: HostTranscriptRow; version: number }[] = [];
  const cut = hostPageCut(page.rows, page.revision);
  const ids = new Set(page.rows.map(row => row.id));
  for (const row of ordered(page.rows)) {
    if ((state.removals.get(row.id) ?? -1) > page.revision) continue;
    const index = state.index.get(row.id);
    if (index == null && pageCutVersion(state.pageCuts, row.seq) >= page.revision) continue;
    if (index != null && state.rows[index].seq !== row.seq) return resync(state);
    entries.push(index != null && state.versions[index] >= page.revision
      ? { row: state.rows[index], version: state.versions[index] } : { row, version: page.revision });
  }
  if (cut) for (let index = 0; index < state.rows.length; index++) {
    const row = state.rows[index];
    if (!ids.has(row.id) && state.versions[index] > page.revision && cutContains(cut, row.seq)) entries.push({ row, version: state.versions[index] });
  }
  entries.sort((left, right) => left.row.seq - right.row.seq);
  const rows = entries.map(value => value.row), index = new Map(rows.map((row, index) => [row.id, index]));
  if (!coherentRows(rows)) return resync(state);
  if (!token.targetId || !index.has(token.targetId)) return released;
  const latestSeq = Math.max(state.latestSeq ?? -Infinity, rows[rows.length - 1]?.seq ?? -Infinity);
  return retainHostList({ ...released, generation: state.generation + 1, backfills: new Map(), removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1,
    rows, versions: entries.map(value => value.version), index, start: page.start, end: page.end,
    beforeId: null, older: page.older, olderBoundarySeq: cut?.first ?? null, latestSeq,
    latestRevision: rows[rows.length - 1].seq >= (state.latestSeq ?? -Infinity) ? Math.max(state.latestRevision, page.revision) : state.latestRevision,
    pageCuts: rememberHostPageCut(state.pageCuts, cut, state.revision),
    afterId: page.revision <= state.revision && rows[rows.length - 1].seq === state.latestSeq ? null : rows[rows.length - 1].id,
    focus: { first: token.targetId, last: token.targetId, following: false } }, "both");
}

function receiveHistoryPage(state: HostListState, token: HostBackfillToken, page: HostTranscriptPage): HostListState {
  if (state.phase !== "attached" || state.epoch !== token.epoch || state.generation !== token.generation
    || state.backfills.get(token.request) !== token) return state;
  if (hostPageNeedsRefresh(state, token, page)) return state;
  const backfills = new Map(state.backfills); backfills.delete(token.request);
  const released = { ...state, backfills, removals: pruneRemovals(state.removals, backfills), ...pruneSkippedChanges(state, backfills) };
  if (page.epoch !== state.epoch) return released;
  if (!pageValid(page) || page.revision < token.revision
    || (token.direction === "older" && !token.beforeId && page.end > token.before)) return resync(state);
  const next = new Map(state.rows.map((row, index) => [row.id, { row, version: state.versions[index] }]));
  const cut = hostPageCut(page.rows, page.revision, token.direction === "older" ? "older" : "newer", token.edgeSeq);
  const ids = new Set(page.rows.map(row => row.id));
  if (cut) for (const [id, previous] of next) {
    if (!ids.has(id) && previous.version <= page.revision && cutContains(cut, previous.row.seq)) next.delete(id);
  }
  for (const row of page.rows) {
    const previous = next.get(row.id);
    if (!previous && pageCutVersion(state.pageCuts, row.seq) >= page.revision) continue;
    if ((previous?.version ?? -1) >= page.revision || (state.removals.get(row.id) ?? -1) > page.revision) continue;
    if (previous && previous.row.seq !== row.seq) return resync(state);
    next.set(row.id, { row, version: page.revision });
  }
  const entries = [...next.values()].sort((left, right) => left.row.seq - right.row.seq);
  const rows = entries.map(value => value.row);
  if (!coherentRows(rows)) return resync(state);
  const incomingLatest = page.rows.reduce((latest, row) => Math.max(latest, row.seq), -Infinity);
  let latestSeq = incomingLatest === -Infinity ? state.latestSeq : Math.max(state.latestSeq ?? -Infinity, incomingLatest);
  let latestRevision = incomingLatest >= (state.latestSeq ?? -Infinity) && incomingLatest !== -Infinity
    ? Math.max(state.latestRevision, page.revision) : state.latestRevision;
  const knownRevision = Math.max(state.revision, state.latestRevision,
    state.versions.reduce((revision, value) => Math.max(revision, value), 0),
    state.pageCuts.reduce((revision, cut) => Math.max(revision, cut.revision), 0));
  const emptyTail = token.direction === "newer" && page.rows.length === 0 && rows.length > 0
    && rows[rows.length - 1].id === token.afterId && page.revision >= knownRevision;
  const atTail = page.rows.length === 0 ? emptyTail
    : page.revision <= state.revision && state.latestSeq != null && incomingLatest <= state.latestSeq && (rows[rows.length - 1]?.seq ?? -Infinity) >= state.latestSeq;
  if (emptyTail) { latestSeq = rows[rows.length - 1].seq; latestRevision = page.revision; }
  const lowerSeq = page.rows.length ? page.rows.reduce((seq, row) => Math.min(seq, row.seq), Infinity)
    : token.direction === "older" ? token.edgeSeq : undefined;
  const coversLowerEdge = token.direction === "older" && lowerSeq != null && (state.olderBoundarySeq == null || lowerSeq <= state.olderBoundarySeq);
  const followLimit = token.direction === "older" && (state.focus?.following ?? true)
    ? Math.min(HOST_MAX_LOADED_ROWS, Math.max(state.followLimit ?? HOST_LOADED_ROW_LIMIT, rows.length))
    : state.followLimit;
  return retainHostList({ ...released, rows, versions: entries.map(value => value.version), index: new Map(rows.map((row, index) => [row.id, index])),
    pageCuts: rememberHostPageCut(state.pageCuts, cut, state.revision), latestSeq, latestRevision, followLimit,
    beforeId: token.direction === "older" ? null : state.beforeId,
    afterId: token.direction === "newer" ? atTail ? null : rows[rows.length - 1]?.id ?? state.afterId : state.afterId,
    start: coversLowerEdge ? page.start : state.start, end: Math.max(state.end, page.end),
    olderBoundarySeq: coversLowerEdge ? lowerSeq ?? null : state.olderBoundarySeq,
    older: coversLowerEdge ? page.older : state.older }, token.direction === "older" ? "bottom" : "top");
}

export function cancelHostBackfill(state: HostListState, token: HostBackfillToken): HostListState {
  if (state.backfills.get(token.request) !== token) return state;
  const backfills = new Map(state.backfills); backfills.delete(token.request);
  return { ...state, backfills, removals: pruneRemovals(state.removals, backfills), ...pruneSkippedChanges(state, backfills) };
}

export function resolveHostRowTarget(state: HostListState, target: HostRowTarget): HostTranscriptRow | "host-required" | "gone" {
  if (target.epoch !== state.epoch || state.phase === "closed") return "gone";
  const index = state.index.get(target.id);
  return index == null ? "host-required" : state.rows[index];
}

const READING_MARGIN_ROWS = 240;
const READING_ROWS = 300;
export const HOST_LOADED_ROW_LIMIT = READING_ROWS + 2 * READING_MARGIN_ROWS;
export const HOST_MAX_LOADED_ROWS = 2000;

type HostRetainSide = "top" | "bottom" | "both" | "focus";

function sameHostFocus(
  left: HostListState["focus"],
  right: NonNullable<HostListState["focus"]>,
): boolean {
  return left != null
    && left.first === right.first
    && left.last === right.last
    && left.following === right.following
    && left.keepFirst === right.keepFirst
    && left.keepLast === right.keepLast;
}

export function focusHostList(
  state: HostListState,
  first: string,
  last: string,
  following: boolean,
  options?: HostFocusOptions,
): HostListState {
  const rawStart = state.index.get(first);
  const rawEnd = state.index.get(last);
  const rawKeepStart = options?.keepFirst != null ? state.index.get(options.keepFirst) : undefined;
  const rawKeepEnd = options?.keepLast != null ? state.index.get(options.keepLast) : undefined;
  let start = rawStart ?? rawEnd ?? rawKeepStart ?? rawKeepEnd;
  let end = rawEnd ?? rawStart ?? rawKeepEnd ?? rawKeepStart;
  if (start == null || end == null) return state;
  if (end < start) [start, end] = [end, start];
  const keepStart = rawKeepStart != null ? Math.min(rawKeepStart, start) : undefined;
  const keepEnd = rawKeepEnd != null ? Math.max(rawKeepEnd, end) : undefined;
  const resolvedFirst = state.rows[start].id;
  const resolvedLast = state.rows[end].id;
  const resolvedKeepFirst = keepStart != null && keepStart < start ? state.rows[keepStart].id : undefined;
  const resolvedKeepLast = keepEnd != null && keepEnd > end ? state.rows[keepEnd].id : undefined;
  const nextFocus: NonNullable<HostListState["focus"]> = {
    first: resolvedFirst,
    last: resolvedLast,
    following,
    ...(resolvedKeepFirst != null ? { keepFirst: resolvedKeepFirst } : {}),
    ...(resolvedKeepLast != null ? { keepLast: resolvedKeepLast } : {}),
  };
  if (sameHostFocus(state.focus, nextFocus) && state.rows.length <= HOST_LOADED_ROW_LIMIT) return state;
  return retainHostList({ ...state, focus: nextFocus }, following ? "top" : "focus");
}

function isFoldableToolRow(row: HostTranscriptRow | undefined): boolean {
  return row?.type === "tool_call" || row?.type === "tool_result";
}

function retainHostList(state: HostListState, side: HostRetainSide = "both", ceiling = HOST_MAX_LOADED_ROWS): HostListState {
  const cuts = pruneHostPageCuts(state.pageCuts, state.rows, state.revision);
  if (cuts.length > HOST_MAX_LOADED_ROWS * 2) return resync(state);
  if (state.rows.length <= HOST_LOADED_ROW_LIMIT) return cuts === state.pageCuts ? state : { ...state, pageCuts: cuts };
  const focusFirst = state.focus ? state.index.get(state.focus.first) : undefined;
  const focusLast = state.focus ? state.index.get(state.focus.last) : undefined;
  const marginFirst = state.focus?.keepFirst != null ? state.index.get(state.focus.keepFirst) : undefined;
  const marginLast = state.focus?.keepLast != null ? state.index.get(state.focus.keepLast) : undefined;
  const keepStart = focusFirst != null && marginFirst != null
    ? Math.min(focusFirst, marginFirst)
    : focusFirst ?? marginFirst;
  const keepEnd = focusLast != null && marginLast != null
    ? Math.max(focusLast, marginLast)
    : focusLast ?? marginLast;
  const minStart = keepStart == null
    ? 0
    : Math.max(0, Math.min(keepStart, (focusFirst ?? keepStart) - READING_MARGIN_ROWS));
  const minEnd = keepEnd == null
    ? state.rows.length
    : Math.min(state.rows.length, Math.max(keepEnd + 1, (focusLast ?? keepEnd) + 1 + READING_MARGIN_ROWS));
  const following = state.focus?.following ?? true;
  let start = 0;
  let end = state.rows.length;
  if (following) {
    const limit = Math.min(ceiling, HOST_MAX_LOADED_ROWS, Math.max(HOST_LOADED_ROW_LIMIT, state.followLimit ?? HOST_LOADED_ROW_LIMIT));
    start = Math.max(0, state.rows.length - limit);
  } else if (side === "top") {
    const wantStart = state.rows.length - HOST_LOADED_ROW_LIMIT;
    start = keepStart == null ? wantStart : Math.min(wantStart, minStart);
  } else if (side === "bottom") {
    end = keepEnd == null
      ? HOST_LOADED_ROW_LIMIT
      : Math.min(state.rows.length, Math.max(HOST_LOADED_ROW_LIMIT, minEnd));
  } else if (side === "focus") {
    end = keepEnd == null
      ? HOST_LOADED_ROW_LIMIT
      : Math.min(state.rows.length, Math.max(HOST_LOADED_ROW_LIMIT, minEnd));
    const wantStart = Math.max(0, end - HOST_LOADED_ROW_LIMIT);
    start = keepStart == null ? wantStart : Math.min(wantStart, minStart);
  } else {
    start = keepStart == null ? state.rows.length - HOST_LOADED_ROW_LIMIT : minStart;
    end = keepEnd == null ? state.rows.length : minEnd;
  }
  const maxRows = Math.min(ceiling, HOST_MAX_LOADED_ROWS);
  if (end - start > maxRows) {
    if (following) {
      start = Math.max(0, end - maxRows);
    } else if (focusFirst != null && focusLast != null && focusLast + 1 - focusFirst > maxRows) {
      // Focus itself exceeds the ceiling (a single huge folded card): cut inside the foldable card, never ordinary visible rows.
      if (!isFoldableToolRow(state.rows[focusFirst]) && isFoldableToolRow(state.rows[focusLast])) {
        start = focusFirst;
        end = Math.min(state.rows.length, start + maxRows);
      } else if (isFoldableToolRow(state.rows[focusFirst]) && !isFoldableToolRow(state.rows[focusLast])) {
        end = Math.min(state.rows.length, focusLast + 1);
        start = Math.max(0, end - maxRows);
      } else if (side === "top") {
        end = Math.min(state.rows.length, focusLast + 1);
        start = Math.max(0, end - maxRows);
      } else {
        start = focusFirst;
        end = Math.min(state.rows.length, start + maxRows);
      }
    } else if (side === "top") {
      start = Math.max(0, end - maxRows);
      if (focusFirst != null && start > focusFirst) {
        start = focusFirst;
        end = Math.min(state.rows.length, start + maxRows);
      }
    } else {
      end = focusLast != null
        ? Math.min(state.rows.length, Math.max(start + maxRows, focusLast + 1))
        : Math.min(state.rows.length, start + maxRows);
      start = Math.max(0, end - maxRows);
    }
  }
  if (start === 0 && end === state.rows.length) return cuts === state.pageCuts ? state : { ...state, pageCuts: cuts };
  const rows = state.rows.slice(start, end);
  return { ...state, rows, versions: state.versions.slice(start, end), index: new Map(rows.map((row, index) => [row.id, index])),
    pageCuts: pruneHostPageCuts(cuts, rows, state.revision),
    beforeId: start > 0 ? rows[0]?.id ?? state.beforeId : state.beforeId,
    afterId: end < state.rows.length ? rows[rows.length - 1]?.id ?? state.afterId : state.afterId,
    older: start > 0 ? "available" : state.older, olderBoundarySeq: start > 0 ? null : state.olderBoundarySeq };
}

export function closeHostList(state: HostListState): HostListState {
  return { ...createHostList(), generation: state.generation + 1, phase: "closed" };
}

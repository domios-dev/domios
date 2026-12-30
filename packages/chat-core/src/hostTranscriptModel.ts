import type { HostTranscriptChange, HostTranscriptOlder, HostTranscriptPage, HostTranscriptRow } from "./hostTranscript";
import { extendLiveRowHash, liveRowHash, liveRowHashHex, type LiveRowHash } from "./liveRowAppend";

export interface HostBackfillToken { readonly epoch: string; readonly generation: number; readonly revision: number; readonly request: number; readonly before: number }
export interface HostRowTarget { readonly epoch: string; readonly id: string }
export interface HostListState {
  readonly epoch: string | null;
  readonly revision: number;
  readonly generation: number;
  readonly phase: "empty" | "attaching" | "attached" | "resync" | "closed";
  readonly rows: readonly HostTranscriptRow[];
  readonly start: number;
  readonly end: number;
  readonly older: HostTranscriptOlder;
  readonly versions: ReadonlyMap<string, number>;
  readonly removals: ReadonlyMap<string, number>;
  readonly buffered: readonly HostTranscriptChange[];
  readonly backfills: ReadonlyMap<number, HostBackfillToken>;
  readonly nextRequest: number;
}
const MAX_BUFFERED_CHANGES = 256;
const MAX_BACKFILLS = 64;
type Field = "content" | "toolResult";
const hashes = new WeakMap<HostTranscriptRow, Partial<Record<Field, { value: string; hash: LiveRowHash }>>>();
const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;
const rowValid = (row: HostTranscriptRow) => Boolean(row.id) && Number.isSafeInteger(row.seq);

export function createHostList(): HostListState {
  return { epoch: null, revision: 0, generation: 0, phase: "empty", rows: [], start: 0, end: 0, older: "complete",
    versions: new Map(), removals: new Map(), buffered: [], backfills: new Map(), nextRequest: 0 };
}

export function beginHostAttach(state: HostListState): HostListState {
  return { ...state, generation: state.generation + 1, phase: "attaching", buffered: [], backfills: new Map(), removals: new Map() };
}

export function failHostAttach(state: HostListState, generation: number): HostListState {
  return state.phase === "attaching" && state.generation === generation ? resync(state) : state;
}

function resync(state: HostListState): HostListState {
  return state.phase === "resync" ? state : { ...state, phase: "resync", buffered: [], backfills: new Map(), removals: new Map() };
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

function applyChange(state: HostListState, change: HostTranscriptChange): HostListState {
  if (change.epoch !== state.epoch || change.revision <= state.revision) return state;
  if (!integer(change.revision) || change.revision !== state.revision + 1 || !coherentRows(change.upserts)) return resync(state);
  const removed = new Set(change.removals);
  if (removed.size !== change.removals.length || change.upserts.some(row => removed.has(row.id))) return resync(state);
  const next = new Map(state.rows.map(row => [row.id, row]));
  const versions = new Map(state.versions), removals = new Map(state.removals);
  for (const id of removed) { next.delete(id); versions.delete(id); removals.set(id, change.revision); }
  for (const row of change.upserts) {
    const previous = next.get(row.id);
    if (previous && previous.seq !== row.seq) return resync(state);
    next.set(row.id, row); versions.set(row.id, change.revision); removals.delete(row.id);
  }
  for (const append of change.appends) {
    const row = next.get(append.id);
    if (!row || row.seq !== append.seq || removed.has(append.id) || !integer(append.base_len)
      || (append.field !== "content" && append.field !== "tool_result")) return resync(state);
    const field = append.field === "tool_result" ? "toolResult" : "content";
    const value = row[field];
    if (typeof value !== "string" || value.length !== append.base_len) return resync(state);
    const cache = hashes.get(row), known = cache?.[field];
    const hash = known?.value === value ? known.hash : liveRowHash(value);
    if (liveRowHashHex(hash) !== append.base_hash) return resync(state);
    const appended = value + append.append;
    const updated = { ...row, [field]: appended };
    hashes.set(updated, { ...cache, [field]: { value: appended, hash: extendLiveRowHash(hash, append.append) } });
    next.set(row.id, updated); versions.set(row.id, change.revision);
  }
  const rows = ordered(next.values());
  if (!coherentRows(rows)) return resync(state);
  return { ...state, revision: change.revision, rows, versions, removals: pruneRemovals(removals, state.backfills) };
}

export function receiveHostChange(state: HostListState, change: HostTranscriptChange): HostListState {
  if (state.phase === "closed" || state.phase === "resync" || state.phase === "empty") return state;
  if (state.phase === "attaching") {
    if (state.buffered.length >= MAX_BUFFERED_CHANGES) return resync(state);
    return { ...state, buffered: [...state.buffered, change] };
  }
  return applyChange(state, change);
}

export function receiveHostPage(state: HostListState, generation: number, page: HostTranscriptPage): HostListState {
  if (state.phase !== "attaching" || generation !== state.generation) return state;
  if (!pageValid(page) || (page.epoch === state.epoch && page.revision < state.revision)) return resync(state);
  let next: HostListState = { ...state, epoch: page.epoch, revision: page.revision, phase: "attached", rows: ordered(page.rows),
    start: page.start, end: page.end, older: page.older, versions: new Map(page.rows.map(row => [row.id, page.revision])),
    removals: new Map(), buffered: [], backfills: new Map() };
  for (const change of state.buffered) {
    next = applyChange(next, change);
    if (next.phase === "resync") return resync(state);
  }
  return next;
}

export function beginHostBackfill(state: HostListState): { state: HostListState; token: HostBackfillToken | null } {
  if (state.phase !== "attached" || state.epoch == null || state.older !== "available") return { state, token: null };
  if (state.backfills.size >= MAX_BACKFILLS) return { state: resync(state), token: null };
  const token = { epoch: state.epoch, generation: state.generation, revision: state.revision, request: state.nextRequest, before: state.start };
  return { state: { ...state, backfills: new Map(state.backfills).set(token.request, token), nextRequest: state.nextRequest + 1 }, token };
}

export function receiveHostBackfill(state: HostListState, token: HostBackfillToken, page: HostTranscriptPage): HostListState {
  if (state.phase !== "attached" || state.epoch !== token.epoch || state.generation !== token.generation
    || state.backfills.get(token.request) !== token) return state;
  const backfills = new Map(state.backfills); backfills.delete(token.request);
  const released = { ...state, backfills, removals: pruneRemovals(state.removals, backfills) };
  if (page.epoch !== state.epoch) return released;
  if (!pageValid(page) || page.revision < token.revision || page.revision > state.revision || page.end > token.before) return resync(state);
  const next = new Map(state.rows.map(row => [row.id, row])), versions = new Map(state.versions);
  for (const row of page.rows) {
    if ((state.versions.get(row.id) ?? -1) > page.revision || (state.removals.get(row.id) ?? -1) > page.revision) continue;
    const previous = next.get(row.id);
    if (previous && previous.seq !== row.seq) return resync(state);
    next.set(row.id, previous && (state.versions.get(row.id) ?? -1) === page.revision ? previous : row);
    versions.set(row.id, Math.max(state.versions.get(row.id) ?? -1, page.revision));
  }
  const rows = ordered(next.values());
  if (!coherentRows(rows)) return resync(state);
  return { ...released, rows, versions, start: Math.min(state.start, page.start), older: page.start <= state.start ? page.older : state.older };
}

export function cancelHostBackfill(state: HostListState, token: HostBackfillToken): HostListState {
  if (state.backfills.get(token.request) !== token) return state;
  const backfills = new Map(state.backfills); backfills.delete(token.request);
  return { ...state, backfills, removals: pruneRemovals(state.removals, backfills) };
}

export function resolveHostRowTarget(state: HostListState, target: HostRowTarget): HostTranscriptRow | "host-required" | "gone" {
  if (target.epoch !== state.epoch || state.phase === "closed") return "gone";
  return state.rows.find(row => row.id === target.id) ?? "host-required";
}

export function closeHostList(state: HostListState): HostListState {
  return { ...createHostList(), generation: state.generation + 1, phase: "closed" };
}

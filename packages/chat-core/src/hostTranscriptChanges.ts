import type { HostTranscriptChange, HostTranscriptRow } from "./hostTranscript";
import type { HostListState } from "./hostTranscriptModel";
import { pageCutVersion } from "./hostTranscriptCoverage";
import { extendLiveRowHash, liveRowHash, liveRowHashHex, type LiveRowHash, type LiveRowAppend } from "./liveRowAppend";

type Field = "content" | "toolResult";
const hashes = new WeakMap<HostTranscriptRow, Partial<Record<Field, { value: string; hash: LiveRowHash }>>>();
const version = (state: HostListState, id: string, seq?: number) => {
  const index = state.index.get(id);
  return Math.max(index == null ? -1 : state.versions[index], seq == null ? -1 : pageCutVersion(state.pageCuts, seq));
};
const detached = (state: HostListState) => (state.focus ? !state.focus.following : state.detached === true);
const outside = (state: HostListState, seq: number) => state.rows.length > 0 && (seq < state.rows[0].seq
  || (detached(state) && seq > state.rows[state.rows.length - 1].seq));

function appendRow(row: HostTranscriptRow, append: LiveRowAppend): HostTranscriptRow | null {
  if (row.seq !== append.seq || !Number.isSafeInteger(append.base_len) || append.base_len < 0
    || (append.field !== "content" && append.field !== "tool_result")) return null;
  const field = append.field === "tool_result" ? "toolResult" : "content";
  const value = row[field];
  if (typeof value !== "string" || value.length !== append.base_len) return null;
  const cache = hashes.get(row), known = cache?.[field];
  const hash = known?.value === value ? known.hash : liveRowHash(value);
  if (liveRowHashHex(hash) !== append.base_hash) return null;
  const text = value + append.append, next = { ...row, [field]: text };
  hashes.set(next, { ...cache, [field]: { value: text, hash: extendLiveRowHash(hash, append.append) } });
  return next;
}

export function changeHostRows(state: HostListState, change: HostTranscriptChange): HostListState | null {
  let latestSeq = state.latestSeq;
  let latestRevision = state.latestRevision;
  for (const row of change.upserts) {
    latestSeq = Math.max(latestSeq ?? -Infinity, row.seq);
    if (row.seq >= (state.latestSeq ?? -Infinity)) latestRevision = Math.max(latestRevision, change.revision);
  }
  for (const append of change.appends) {
    latestSeq = Math.max(latestSeq ?? -Infinity, append.seq);
    if (append.seq >= (state.latestSeq ?? -Infinity)) latestRevision = Math.max(latestRevision, change.revision);
  }
  const newer = Boolean(detached(state) && state.rows.length > 0 && latestSeq != null
    && latestSeq > state.rows[state.rows.length - 1].seq);
  const afterId = newer ? state.rows[state.rows.length - 1].id : state.afterId;
  const structural = change.removals.some(id => state.index.has(id) && version(state, id) < change.revision)
    || change.upserts.some(row => !state.index.has(row.id) && version(state, row.id, row.seq) < change.revision && !outside(state, row.seq));
  let removals = state.removals;
  let skippedChanges = state.skippedChanges, skippedOverflow = state.skippedOverflow;
  const rememberMutation = (id: string, seq: number) => {
    if (!state.backfills.size) return;
    if (skippedChanges === state.skippedChanges) skippedChanges = new Map(skippedChanges);
    if (skippedChanges.has(id) || skippedChanges.size < 1024) {
      (skippedChanges as Map<string, { seq: number; revision: number }>).set(id, { seq, revision: change.revision });
    } else skippedOverflow = Math.max(skippedOverflow, change.revision);
  };
  // Loaded rows can be evicted before an outstanding page returns, so retain their mutation cut too.
  for (const row of change.upserts) if (version(state, row.id, row.seq) < change.revision) rememberMutation(row.id, row.seq);
  for (const append of change.appends) if (version(state, append.id, append.seq) < change.revision) rememberMutation(append.id, append.seq);
  const rememberRemoval = (id: string) => {
    if (!state.backfills.size) return;
    if (removals === state.removals) removals = new Map(removals);
    (removals as Map<string, number>).set(id, change.revision);
  };
  if (!structural) {
    let rows: HostTranscriptRow[] | null = null, versions: number[] | null = null;
    const update = (index: number, row: HostTranscriptRow) => {
      rows ??= [...state.rows]; versions ??= [...state.versions];
      rows[index] = row; versions[index] = change.revision;
    };
    for (const id of change.removals) if (version(state, id) < change.revision) rememberRemoval(id);
    for (const row of change.upserts) {
      const index = state.index.get(row.id);
      if (index == null || state.versions[index] >= change.revision) continue;
      if (state.rows[index].seq !== row.seq) return null;
      update(index, row);
    }
    for (const append of change.appends) {
      const index = state.index.get(append.id);
      if (index == null) { if (pageCutVersion(state.pageCuts, append.seq) >= change.revision || outside(state, append.seq)) continue; return null; }
      if (state.versions[index] >= change.revision) continue;
      const next = appendRow(rows?.[index] ?? state.rows[index], append);
      if (!next) return null;
      update(index, next);
    }
    return { ...state, revision: change.revision, rows: rows ?? state.rows, versions: versions ?? state.versions, removals, skippedChanges, skippedOverflow, latestSeq, latestRevision, afterId };
  }
  const next = new Map(state.rows.map((row, index) => [row.id, { row, version: state.versions[index] }]));
  for (const id of change.removals) {
    if (version(state, id) >= change.revision) continue;
    next.delete(id); rememberRemoval(id);
  }
  for (const row of change.upserts) {
    if (version(state, row.id, row.seq) >= change.revision || (!next.has(row.id) && outside(state, row.seq))) continue;
    const previous = next.get(row.id);
    if (previous && previous.row.seq !== row.seq) return null;
    next.set(row.id, { row, version: change.revision });
  }
  for (const append of change.appends) {
    if (version(state, append.id, append.seq) >= change.revision) continue;
    const previous = next.get(append.id);
    if (!previous) { if (outside(state, append.seq)) continue; return null; }
    const row = appendRow(previous.row, append);
    if (!row) return null;
    next.set(append.id, { row, version: change.revision });
  }
  const entries = [...next.values()].sort((left, right) => left.row.seq - right.row.seq);
  if (entries.some((value, index) => index > 0 && entries[index - 1].row.seq === value.row.seq)) return null;
  return { ...state, revision: change.revision, rows: entries.map(value => value.row), versions: entries.map(value => value.version),
    index: new Map(entries.map((value, index) => [value.row.id, index])), removals, skippedChanges, skippedOverflow, latestSeq, latestRevision,
    afterId: afterId != null && entries.length ? entries[entries.length - 1].row.id : afterId };
}

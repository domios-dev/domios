import type { Tab, TabAgentState } from "../../lib/types";
import { sameJson } from "../../lib/sameJson";
import type { ExtendedState } from "./tree";

type MuxStateSlice =
  | "shell"
  | "sidebar"
  | "titles"
  | "agentTypes"
  | "surfaces"
  | "remoteControllers";

type MuxLineageCacheSlot =
  | "titleMap"
  | "commNameMap"
  | "agentTypes"
  | "remoteControllers";

interface StepChange {
  step: number;
  changedTabIds: readonly string[];
}

interface CacheEntry {
  rev: number;
  value: unknown;
}

interface MuxStateLineage {
  step: number;
  /** Bounded ring of recent tab-scoped delta steps so batched React dispatches never drop a tab notification. */
  history: StepChange[];
  caches: Partial<Record<MuxLineageCacheSlot, CacheEntry>>;
}

interface MuxStateRevisions {
  lineage: MuxStateLineage;
  step: number;
  changedTabIds: readonly string[] | null;
  shell: number;
  sidebar: number;
  titles: number;
  agentTypes: number;
  surfaces: number;
  remoteControllers: number;
}

interface StatusDeltaFlags {
  changedTabIds: readonly string[];
  shell?: boolean;
  sidebar?: boolean;
  titles?: boolean;
  agentTypes?: boolean;
  surfaces?: boolean;
  remoteControllers?: boolean;
}

const MAX_HISTORY_STEPS = 32;
const revisionsByState = new WeakMap<ExtendedState, MuxStateRevisions>();
const preLineageCaches = new WeakMap<ExtendedState, Partial<Record<MuxLineageCacheSlot, unknown>>>();

const ROW_LIVE_FIELDS: ReadonlySet<string> = new Set([
  "status_line",
  "phase",
  "elapsed_ms",
  "last_turn_summary",
]);

function sameAgentFieldsExcept(
  a: TabAgentState | null | undefined,
  b: TabAgentState | null | undefined,
  ignored: ReadonlySet<string>,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  for (const key of Object.keys(left)) {
    if (ignored.has(key)) continue;
    if (!sameJson(left[key], right[key])) return false;
  }
  for (const key of Object.keys(right)) {
    if (ignored.has(key) || key in left) continue;
    if (right[key] !== undefined) return false;
  }
  return true;
}

const ELAPSED_ONLY: ReadonlySet<string> = new Set(["elapsed_ms"]);

export function sameSidebarAgentState(
  a: Tab["agent_state"],
  b: Tab["agent_state"],
): boolean {
  if (a?.state === "working" && b?.state === "working") {
    return sameAgentFieldsExcept(a, b, ROW_LIVE_FIELDS);
  }
  return sameAgentFieldsExcept(a, b, ELAPSED_ONLY);
}

function ensurePrevRevision(prev: ExtendedState): MuxStateRevisions {
  const existing = revisionsByState.get(prev);
  if (existing) return existing;
  const seededCaches: Partial<Record<MuxLineageCacheSlot, CacheEntry>> = {};
  const prior = preLineageCaches.get(prev);
  if (prior) {
    for (const [slot, value] of Object.entries(prior)) {
      seededCaches[slot as MuxLineageCacheSlot] = { rev: 0, value };
    }
  }
  const lineage: MuxStateLineage = { step: 0, history: [], caches: seededCaches };
  const initial: MuxStateRevisions = {
    lineage,
    step: 0,
    changedTabIds: null,
    shell: 0,
    sidebar: 0,
    titles: 0,
    agentTypes: 0,
    surfaces: 0,
    remoteControllers: 0,
  };
  revisionsByState.set(prev, initial);
  return initial;
}

export function recordStatusDelta(
  prev: ExtendedState,
  next: ExtendedState,
  flags: StatusDeltaFlags,
): ExtendedState {
  if (prev === next) return next;
  const base = ensurePrevRevision(prev);
  const nextStep = base.lineage.step + 1;
  base.lineage.step = nextStep;
  base.lineage.history.push({ step: nextStep, changedTabIds: flags.changedTabIds });
  if (base.lineage.history.length > MAX_HISTORY_STEPS) {
    base.lineage.history.shift();
  }
  const rev: MuxStateRevisions = {
    lineage: base.lineage,
    step: nextStep,
    changedTabIds: flags.changedTabIds,
    shell: base.shell + (flags.shell ? 1 : 0),
    sidebar: base.sidebar + (flags.sidebar ? 1 : 0),
    titles: base.titles + (flags.titles ? 1 : 0),
    agentTypes: base.agentTypes + (flags.agentTypes ? 1 : 0),
    surfaces: base.surfaces + (flags.surfaces ? 1 : 0),
    remoteControllers: base.remoteControllers + (flags.remoteControllers ? 1 : 0),
  };
  revisionsByState.set(next, rev);
  return next;
}

export function sameStateSlice(
  a: ExtendedState | undefined,
  b: ExtendedState | undefined,
  slice: MuxStateSlice,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const revA = revisionsByState.get(a);
  const revB = revisionsByState.get(b);
  return revA !== undefined && revB !== undefined && revA.lineage === revB.lineage && revA[slice] === revB[slice];
}

/** Returns the exact set of tab IDs modified between `prevState` and `nextState`, or `null`
 *  when a non-delta snapshot or >32 batched steps require notifying every tab subscriber. */
export function collectChangedTabIdsSince(
  prevState: ExtendedState | null,
  nextState: ExtendedState,
): ReadonlySet<string> | null {
  if (!prevState) return null;
  if (prevState === nextState) return new Set();
  const prevRev = revisionsByState.get(prevState);
  const nextRev = revisionsByState.get(nextState);
  if (!prevRev || !nextRev || prevRev.lineage !== nextRev.lineage || nextRev.step < prevRev.step) {
    return null;
  }
  if (nextRev.step === prevRev.step) {
    return new Set();
  }
  const history = nextRev.lineage.history;
  if (history.length === 0 || history[0].step > prevRev.step + 1) {
    return null;
  }
  const changed = new Set<string>();
  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i];
    if (entry.step <= prevRev.step) continue;
    if (entry.step > nextRev.step) break;
    for (let j = 0; j < entry.changedTabIds.length; j += 1) {
      changed.add(entry.changedTabIds[j]);
    }
  }
  return changed;
}

export function cachedLineageValue<T>(
  state: ExtendedState,
  slice: MuxStateSlice,
  slot: MuxLineageCacheSlot,
  compute: () => T,
): T {
  const rev = revisionsByState.get(state);
  if (rev) {
    const sliceRev = rev[slice];
    const cached = rev.lineage.caches[slot];
    if (cached && cached.rev === sliceRev) {
      return cached.value as T;
    }
    const value = compute();
    rev.lineage.caches[slot] = { rev: sliceRev, value };
    return value;
  }
  let prior = preLineageCaches.get(state);
  if (prior && Object.prototype.hasOwnProperty.call(prior, slot)) {
    return prior[slot] as T;
  }
  const value = compute();
  if (!prior) {
    prior = {};
    preLineageCaches.set(state, prior);
  }
  prior[slot] = value;
  return value;
}

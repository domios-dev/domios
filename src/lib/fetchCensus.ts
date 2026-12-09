import { DEV_BUILD } from "./devBuild";

// DEV-only census of daemon fetch traffic and the lifetime of what each call allocates.
// Read it live with `__domiosFetchCensus()` in the page console; a summary is logged with console.debug every minute.

type FetchCensusKind = "native" | "mux";

interface FetchCensusSnapshot {
  windowSeconds: number;
  perSecond: Record<FetchCensusKind, number>;
  topRoutes: Array<{ route: string; perSecond: number; count: number }>;
  totals: Record<FetchCensusKind, number>;
  /**
   * Synthesized mux responses: `alive` counts those not yet collected, `unreadAlive` those alive whose body nobody read.
   * A native pin also keeps the JS wrapper, so growing `alive` means pinned (JS or engine), not JS retention alone.
   */
  responses: { created: number; read: number; alive: number | null; unreadAlive: number | null; collectedUnread: number | null };
  /** Per-request signal links: `active` are still attached to a source, `alive` not yet collected. */
  signals: { links: number; active: number; alive: number | null };
}

const REPORT_MS = 60_000;
const NOOP = () => {};
const NOOP_BODY = { attach: NOOP as (response: object) => void, read: NOOP };

interface ResponseState { unread: boolean }

const state = {
  windowStart: 0,
  window: new Map<string, number>(),
  windowTotals: { native: 0, mux: 0 } as Record<FetchCensusKind, number>,
  totals: { native: 0, mux: 0 } as Record<FetchCensusKind, number>,
  responsesCreated: 0, responsesRead: 0, responsesCollected: 0, unreadAlive: 0, collectedUnread: 0,
  links: 0, linksActive: 0, signalsCollected: 0,
};
let timer: ReturnType<typeof setInterval> | undefined;
let responseRegistry: FinalizationRegistry<ResponseState> | null | undefined;
let signalRegistry: FinalizationRegistry<number> | null | undefined;

/** Route key with id-like path segments folded, so per-tab calls aggregate. */
function fetchCensusRoute(method: string, url: string): string {
  let pathname: string;
  try { pathname = new URL(url, "http://daemon").pathname; } catch { pathname = "?"; }
  const folded = pathname.split("/").map(segment => /\d/.test(segment) || segment.length > 24 ? ":id" : segment).join("/");
  return `${method.toUpperCase()} ${folded}`;
}

function finalizers(): boolean {
  if (responseRegistry === undefined) {
    const Registry = typeof FinalizationRegistry === "undefined" ? null : FinalizationRegistry;
    responseRegistry = Registry ? new Registry<ResponseState>((held) => {
      state.responsesCollected++;
      if (held.unread) { state.unreadAlive--; state.collectedUnread++; }
    }) : null;
    signalRegistry = Registry ? new Registry<number>(() => { state.signalsCollected++; }) : null;
  }
  return responseRegistry !== null;
}

function ensureReporter(): void {
  if (timer !== undefined) return;
  state.windowStart = performance.now();
  if (typeof window !== "undefined") {
    (window as unknown as { __domiosFetchCensus?: () => FetchCensusSnapshot }).__domiosFetchCensus = fetchCensusSnapshot;
  }
  timer = setInterval(() => {
    if (state.windowTotals.native + state.windowTotals.mux === 0) return;
    console.debug("[fetch-census]", fetchCensusSnapshot());
    state.window.clear();
    state.windowTotals = { native: 0, mux: 0 };
    state.windowStart = performance.now();
  }, REPORT_MS);
}

export function recordFetchCensus(kind: FetchCensusKind, method: string, url: string): void {
  if (!DEV_BUILD) return;
  ensureReporter();
  const route = `${kind} ${fetchCensusRoute(method, url)}`;
  state.window.set(route, (state.window.get(route) ?? 0) + 1);
  state.windowTotals[kind]++;
  state.totals[kind]++;
}

/** Tracks one synthesized request response (not a long-lived stream); `read` marks its body consumed or cancelled. */
export function censusSynthesizedBody(track: boolean): { attach: (response: object) => void; read: () => void } {
  if (!DEV_BUILD || !track) return NOOP_BODY;
  ensureReporter();
  const held: ResponseState = { unread: true };
  state.responsesCreated++;
  state.unreadAlive++;
  return {
    attach(response) { if (finalizers()) responseRegistry!.register(response, held); },
    read() {
      if (!held.unread) return;
      held.unread = false;
      state.unreadAlive--;
      state.responsesRead++;
    },
  };
}

/** Tracks one signal link; the returned function marks it detached from its sources. */
export function censusSignalLink(signal: AbortSignal): () => void {
  if (!DEV_BUILD) return NOOP;
  ensureReporter();
  state.links++;
  state.linksActive++;
  if (finalizers()) signalRegistry!.register(signal, 0);
  let active = true;
  return () => { if (active) { active = false; state.linksActive--; } };
}

function fetchCensusSnapshot(): FetchCensusSnapshot {
  const seconds = Math.max(0.001, (performance.now() - state.windowStart) / 1000);
  const tracked = DEV_BUILD && finalizers();
  return {
    windowSeconds: Math.round(seconds),
    perSecond: { native: +(state.windowTotals.native / seconds).toFixed(2), mux: +(state.windowTotals.mux / seconds).toFixed(2) },
    topRoutes: [...state.window].sort((a, b) => b[1] - a[1]).slice(0, 20)
      .map(([route, count]) => ({ route, count, perSecond: +(count / seconds).toFixed(2) })),
    totals: { ...state.totals },
    responses: {
      created: state.responsesCreated, read: state.responsesRead,
      alive: tracked ? state.responsesCreated - state.responsesCollected : null,
      unreadAlive: tracked ? state.unreadAlive : null,
      collectedUnread: tracked ? state.collectedUnread : null,
    },
    signals: { links: state.links, active: state.linksActive, alive: tracked ? state.links - state.signalsCollected : null },
  };
}

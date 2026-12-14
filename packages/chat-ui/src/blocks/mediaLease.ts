import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";

export type MediaLeaseLoader = (
  tabId: string | undefined,
  path: string,
  signal?: AbortSignal,
) => Promise<string>;

const LEASE_TTL_MS = 10 * 60 * 1000;
const LEASE_CACHE_LIMIT = 256;
const LOADS_AT_ONCE = 4;

interface CacheEntry {
  url: string;
  expiresAt: number;
}

/** One request shared by every card that shows the file; it ends early only when all are gone. */
interface PendingLease {
  request: Promise<string>;
  controller: AbortController;
  cards: number;
}

function join(pending: PendingLease, signal: AbortSignal | undefined): Promise<string> {
  pending.cards += 1;
  signal?.addEventListener("abort", () => {
    pending.cards -= 1;
    // A replaced card leaves just before its successor joins.
    queueMicrotask(() => { if (pending.cards === 0) pending.controller.abort(); });
  }, { once: true });
  return pending.request;
}

interface LoadQueue {
  active: number;
  waiting: Set<() => void>;
}

/** Per tab, so a slow remote tab never holds up another one. */
const queues = new Map<string | undefined, LoadQueue>();

/** Starts a load once fewer than `LOADS_AT_ONCE` run; an abandoned one gives up its place. */
function inTurn(tabId: string | undefined, signal: AbortSignal | undefined, load: () => Promise<string>): Promise<string> {
  let queue = queues.get(tabId);
  if (!queue) queues.set(tabId, queue = { active: 0, waiting: new Set() });
  const { waiting } = queue;
  const turns = queue;
  return new Promise((resolve, reject) => {
    const start = () => {
      waiting.delete(start);
      turns.active += 1;
      let running = true;
      const release = () => {
        if (!running) return;
        running = false;
        signal?.removeEventListener("abort", release);
        turns.active -= 1;
        const next = waiting.values().next().value;
        if (next) next();
        else if (turns.active === 0 && queues.get(tabId) === turns) queues.delete(tabId);
      };
      signal?.addEventListener("abort", release, { once: true });
      void new Promise<string>(settle => settle(load())).then(resolve, reject).finally(release);
    };
    if (turns.active < LOADS_AT_ONCE) {
      start();
      return;
    }
    waiting.add(start);
    signal?.addEventListener("abort", () => {
      if (waiting.delete(start)) reject(signal.reason);
    }, { once: true });
  });
}

let configuredLoader: MediaLeaseLoader | null = null;
const leaseCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, PendingLease>();

const MediaLeaseContext = createContext<MediaLeaseLoader | null>(null);
export const MediaLeaseProvider = MediaLeaseContext.Provider;

export function configureMediaLeaseLoader(next: MediaLeaseLoader | null): void {
  configuredLoader = next;
  leaseCache.clear();
  inFlight.clear();
  queues.clear();
}

export function clearMediaLeaseCache(): void {
  leaseCache.clear();
  inFlight.clear();
  queues.clear();
}

function cacheKey(tabId: string | undefined, path: string): string {
  return `${tabId ?? ""}\u0000${path}`;
}

export async function leaseLocalMedia(
  tabId: string | undefined,
  path: string,
  signal?: AbortSignal,
  loaderOverride?: MediaLeaseLoader | null,
): Promise<string> {
  const loader = loaderOverride ?? configuredLoader;
  if (!loader) throw new Error("Media streaming is unavailable");
  if (loaderOverride) return inTurn(tabId, signal, () => loader(tabId, path, signal));

  const key = cacheKey(tabId, path);
  const now = Date.now();
  const cached = leaseCache.get(key);
  if (cached && cached.expiresAt > now) return cached.url;
  if (cached) leaseCache.delete(key);

  const existing = inFlight.get(key);
  if (existing && !existing.controller.signal.aborted) return join(existing, signal);

  const controller = new AbortController();
  const request = inTurn(tabId, controller.signal, () => loader(tabId, path, controller.signal))
    .then((url) => {
      leaseCache.set(key, { url, expiresAt: Date.now() + LEASE_TTL_MS });
      if (leaseCache.size > LEASE_CACHE_LIMIT) {
        const oldest = leaseCache.keys().next().value;
        if (oldest !== undefined) leaseCache.delete(oldest);
      }
      return url;
    })
    .finally(() => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    });
  const pending: PendingLease = { request, controller, cards: 0 };
  inFlight.set(key, pending);
  return join(pending, signal);
}

export type MediaLeaseState =
  | { status: "idle"; url: null; error: "" }
  | { status: "loading"; url: null; error: "" }
  | { status: "ready"; url: string; error: "" }
  | { status: "error"; url: null; error: string };

const IDLE: MediaLeaseState = { status: "idle", url: null, error: "" };
const LOADING: MediaLeaseState = { status: "loading", url: null, error: "" };

export interface MediaLeaseControls {
  retry: () => void;
  /** The element could not load its address: leases a new one, or returns false if that was tried already. */
  renew: () => boolean;
  /** The whole file loaded, so a later failure may renew again; a media header alone proves nothing. */
  loaded: () => void;
}

export function useMediaLease(path: string | undefined, enabled = true): MediaLeaseState & MediaLeaseControls {
  const tabId = useLocalArtifactTabId();
  const contextLoader = useContext(MediaLeaseContext);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<MediaLeaseState>(() => (path && enabled ? LOADING : IDLE));
  const generation = useRef(0);
  const renewed = useRef(new Set<string>());

  useEffect(() => {
    if (!path || !enabled) {
      setState(IDLE);
      return;
    }
    const id = generation.current + 1;
    generation.current = id;
    const controller = new AbortController();
    setState((current) => (current.status === "ready" ? current : LOADING));
    void leaseLocalMedia(tabId, path, controller.signal, contextLoader).then(
      (url) => {
        if (generation.current === id && !controller.signal.aborted) {
          setState({ status: "ready", url, error: "" });
        }
      },
      (error: unknown) => {
        if (generation.current === id && !controller.signal.aborted) {
          setState({
            status: "error",
            url: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => {
      generation.current += 1;
      controller.abort();
    };
  }, [tabId, path, enabled, contextLoader, attempt]);

  return {
    ...state,
    retry: () => {
      if (path) renewed.current.delete(path);
      if (path) leaseCache.delete(cacheKey(tabId, path));
      setAttempt((value) => value + 1);
    },
    renew: () => {
      if (!path || renewed.current.has(path)) return false;
      renewed.current.add(path);
      // Another card may have renewed the same file already.
      const key = cacheKey(tabId, path);
      if (leaseCache.get(key)?.url === state.url) leaseCache.delete(key);
      setState(LOADING);
      setAttempt((value) => value + 1);
      return true;
    },
    loaded: () => { if (path) renewed.current.delete(path); },
  };
}

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";

export type MediaLeaseLoader = (
  tabId: string | undefined,
  path: string,
  signal?: AbortSignal,
) => Promise<string>;

const LEASE_TTL_MS = 10 * 60 * 1000;
const LEASE_CACHE_LIMIT = 256;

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

let configuredLoader: MediaLeaseLoader | null = null;
const leaseCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, PendingLease>();

const MediaLeaseContext = createContext<MediaLeaseLoader | null>(null);
export const MediaLeaseProvider = MediaLeaseContext.Provider;

export function configureMediaLeaseLoader(next: MediaLeaseLoader | null): void {
  configuredLoader = next;
  leaseCache.clear();
  inFlight.clear();
}

export function clearMediaLeaseCache(): void {
  leaseCache.clear();
  inFlight.clear();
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
  if (loaderOverride) return loader(tabId, path, signal);

  const key = cacheKey(tabId, path);
  const now = Date.now();
  const cached = leaseCache.get(key);
  if (cached && cached.expiresAt > now) return cached.url;
  if (cached) leaseCache.delete(key);

  const existing = inFlight.get(key);
  if (existing && !existing.controller.signal.aborted) return join(existing, signal);

  const controller = new AbortController();
  const request = loader(tabId, path, controller.signal)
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

export function useMediaLease(path: string | undefined, enabled = true): MediaLeaseState & { retry: () => void } {
  const tabId = useLocalArtifactTabId();
  const contextLoader = useContext(MediaLeaseContext);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<MediaLeaseState>(() => (path && enabled ? LOADING : IDLE));
  const generation = useRef(0);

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
      if (path) leaseCache.delete(cacheKey(tabId, path));
      setAttempt((value) => value + 1);
    },
  };
}

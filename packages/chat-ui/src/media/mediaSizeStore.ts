import { useEffect, useRef, useState } from "react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { servedSize, type MediaSize, type MediaVariant, type ProbedMedia } from "./mediaSizeModel";

/** Reads picture and video sizes without their bytes. */
export type MediaSizeProbe = (tabId: string, paths: string[]) => Promise<ProbedMedia[]>;

const STORAGE_KEY = "ct-media-sizes-v1";
const REMEMBERED_LIMIT = 500;
const PATHS_PER_PROBE = 64;

let probe: MediaSizeProbe | null = null;
let remembered: Map<string, [number, number]> | null = null;
let saving = false;
type Waiters = Map<string, ((found: ProbedMedia | null) => void)[]>;
const queued = new Map<string, Waiters>();

export function configureMediaSizeProbe(next: MediaSizeProbe | null): void {
  probe = next;
  queued.clear();
}

export function clearMediaSizes(): void {
  remembered = null;
  queued.clear();
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* storage is optional */ }
}

function sizes(): Map<string, [number, number]> {
  if (remembered) return remembered;
  remembered = new Map();
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(stored)) {
      for (const [key, width, height] of stored as [string, number, number][]) {
        if (typeof key === "string" && width > 0 && height > 0) remembered.set(key, [width, height]);
      }
    }
  } catch { /* a damaged record only means sizes are read again */ }
  return remembered;
}

function sizeKey(variant: MediaVariant, tabId: string | undefined, path: string): string {
  return `${variant}\u0000${tabId ?? ""}\u0000${path}`;
}

export function knownMediaSize(variant: MediaVariant, tabId: string | undefined, path: string): MediaSize | null {
  const found = sizes().get(sizeKey(variant, tabId, path));
  return found ? { width: found[0], height: found[1] } : null;
}

export function rememberMediaSize(variant: MediaVariant, tabId: string | undefined, path: string, size: MediaSize): void {
  if (!(size.width > 0 && size.height > 0)) return;
  const map = sizes();
  const key = sizeKey(variant, tabId, path);
  const before = map.get(key);
  if (before?.[0] === size.width && before[1] === size.height) return;
  map.delete(key);
  map.set(key, [size.width, size.height]);
  if (map.size > REMEMBERED_LIMIT) map.delete(map.keys().next().value!);
  if (saving) return;
  saving = true;
  queueMicrotask(() => {
    saving = false;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...sizes()].map(([entry, [width, height]]) => [entry, width, height])));
    } catch { /* storage is optional */ }
  });
}

function flush(tabId: string): void {
  const waiters = queued.get(tabId);
  queued.delete(tabId);
  const ask = probe;
  if (!waiters || !ask) return;
  const paths = [...waiters.keys()];
  for (let start = 0; start < paths.length; start += PATHS_PER_PROBE) {
    const batch = paths.slice(start, start + PATHS_PER_PROBE);
    const answer = (found: ProbedMedia[]) => {
      for (const path of batch) {
        const entry = found.find((item) => item.path === path) ?? null;
        if (entry) {
          rememberMediaSize("preview", tabId, path, servedSize(entry, "preview"));
          rememberMediaSize("original", tabId, path, servedSize(entry, "original"));
        }
        waiters.get(path)!.forEach((resolve) => resolve(entry));
      }
    };
    void new Promise<ProbedMedia[]>((settle) => settle(ask(tabId, batch))).then(answer, () => answer([]));
  }
}

/** Every card mounted in one commit shares one request per tab. */
function probeMediaSize(tabId: string, path: string): Promise<ProbedMedia | null> {
  let waiters = queued.get(tabId);
  if (!waiters) {
    queued.set(tabId, waiters = new Map());
    queueMicrotask(() => flush(tabId));
  }
  const list = waiters.get(path) ?? [];
  waiters.set(path, list);
  return new Promise((resolve) => list.push(resolve));
}

const LOCAL_PATH = /^(?:[a-z]:[\\/]|\/(?!\/))/i;

/**
 * The size to reserve for `path`. It only changes while `settled` is false, so media revealed
 * after that never resizes its box. `hold` keeps the first-paint size for the whole view (video);
 * the answer is then only remembered. `unsized` says nothing was known at first paint.
 */
export function useMediaSize(path: string | undefined, variant: MediaVariant, hold = false): { size: MediaSize | null; settled: boolean; unsized: boolean } {
  const tabId = useLocalArtifactTabId();
  const probing = Boolean(probe && tabId && path && LOCAL_PATH.test(path));
  const key = sizeKey(variant, tabId, path ?? "");
  const first = useRef<{ key: string; size: MediaSize | null } | null>(null);
  if (first.current?.key !== key) first.current = { key, size: path ? knownMediaSize(variant, tabId, path) : null };
  const [answer, setAnswer] = useState<{ key: string; size: MediaSize | null } | null>(null);
  useEffect(() => {
    if (!probing || !tabId || !path) return;
    let current = true;
    void probeMediaSize(tabId, path).then((found) => {
      if (current) setAnswer({ key, size: found ? servedSize(found, variant) : null });
    });
    return () => { current = false; };
  }, [key, probing, tabId, path, variant]);
  const answered = answer?.key === key ? answer : null;
  return {
    size: hold ? first.current.size : answered?.size ?? first.current.size,
    settled: hold || !probing || answered !== null,
    unsized: first.current.size === null,
  };
}

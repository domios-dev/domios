import { useEffect, useRef, useState } from "react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { servedSize, type MediaSize, type MediaVariant, type ProbedMedia } from "./mediaSizeModel";

/** Reads picture and video sizes without their bytes. */
export type MediaSizeProbe = (tabId: string, paths: string[]) => Promise<ProbedMedia[]>;

const STORAGE_KEY = "ct-media-sizes-v1";
const REMEMBERED_LIMIT = 500;
const ASKED_LIMIT = 2000;
const PATHS_PER_PROBE = 64;

let probe: MediaSizeProbe | null = null;
let remembered: Map<string, [number, number]> | null = null;
let saving = false;
type Waiters = Map<string, ((found: ProbedMedia | null) => void)[]>;
const queued = new Map<string, Waiters>();
/** This session's probes per tab and path, in flight or answered (empty answers too). */
const asked = new Map<string, Promise<ProbedMedia | null>>();

/** Starts a fresh session: queued cards are told there is no answer. */
export function configureMediaSizeProbe(next: MediaSizeProbe | null): void {
  probe = next;
  for (const waiters of queued.values()) {
    for (const list of waiters.values()) list.forEach((resolve) => resolve(null));
  }
  queued.clear();
  asked.clear();
  remembered = null;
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
  const map = sizes();
  const key = sizeKey(variant, tabId, path);
  const found = map.get(key);
  if (!found) return null;
  // Eviction is by last use, so a read moves the entry to the young end.
  map.delete(key);
  map.set(key, found);
  return { width: found[0], height: found[1] };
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
function queueProbe(tabId: string, path: string): Promise<ProbedMedia | null> {
  let waiters = queued.get(tabId);
  if (!waiters) {
    queued.set(tabId, waiters = new Map());
    queueMicrotask(() => flush(tabId));
  }
  const list = waiters.get(path) ?? [];
  waiters.set(path, list);
  return new Promise((resolve) => list.push(resolve));
}

/** Asks about a file once per session: remounts and twin cards reuse the request and its answer. */
function probeMediaSize(tabId: string, path: string): Promise<ProbedMedia | null> {
  const key = `${tabId}\u0000${path}`;
  let answer = asked.get(key);
  if (!answer) {
    asked.set(key, answer = queueProbe(tabId, path));
    if (asked.size > ASKED_LIMIT) asked.delete(asked.keys().next().value!);
  }
  return answer;
}

const LOCAL_PATH = /^(?:[a-z]:[\\/]|\/(?!\/))/i;

/**
 * The size to reserve for `path`: the remembered one, or the host's answer when there is none.
 * `hold` keeps the first-paint size for the whole view (video), so the answer is only remembered.
 * `unsized` says nothing was known at first paint.
 */
export function useMediaSize(path: string | undefined, variant: MediaVariant, hold = false): { size: MediaSize | null; unsized: boolean } {
  const tabId = useLocalArtifactTabId();
  const key = sizeKey(variant, tabId, path ?? "");
  const first = useRef<{ key: string; size: MediaSize | null } | null>(null);
  if (first.current?.key !== key) first.current = { key, size: path ? knownMediaSize(variant, tabId, path) : null };
  const unsized = first.current.size === null;
  const probing = Boolean(probe && unsized && tabId && path && LOCAL_PATH.test(path));
  const [answer, setAnswer] = useState<{ key: string; size: MediaSize | null } | null>(null);
  useEffect(() => {
    if (!probing || !tabId || !path) return;
    let current = true;
    void probeMediaSize(tabId, path).then((found) => {
      if (current) setAnswer({ key, size: found ? servedSize(found, variant) : null });
    });
    return () => { current = false; };
  }, [key, probing, tabId, path, variant]);
  const answered = !hold && answer?.key === key ? answer.size : null;
  return { size: first.current.size ?? answered, unsized };
}

/** The size a box is laid out with: once its media is on screen it never changes. */
export function useShownSize(size: MediaSize | null, shown: boolean): MediaSize | null {
  const held = useRef(size);
  if (!shown) held.current = size;
  return held.current;
}

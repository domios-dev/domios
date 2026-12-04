import type { ViewportTransform } from "@codeterm/canvas-camera";

export interface CanvasStageMemory { transform: ViewportTransform | null; userMoved: boolean; revision?: string }
const memories = new Map<string, CanvasStageMemory>();
const LIMIT = 24;
const STORAGE_KEY = "codeterm.canvasCamera.v1";
export type CanvasStageStorage = Pick<Storage, "getItem" | "setItem">;

export function sessionCanvasStorage(): CanvasStageStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

function readStored(storage: CanvasStageStorage): Array<[string, CanvasStageMemory]> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is [string, CanvasStageMemory] => {
      const t = Array.isArray(entry) ? (entry[1] as CanvasStageMemory | null)?.transform : null;
      return !!t && [t.x, t.y, t.scale].every(Number.isFinite) && t.scale > 0;
    });
  } catch {
    return [];
  }
}

/** `storage` also carries a keyed camera across a page or frame reload; it is written only by `persist`. */
export function createCanvasStageMemory(key?: string, external?: CanvasStageMemory, store = memories, storage?: CanvasStageStorage) {
  const saved = () => (storage && key !== undefined ? readStored(storage).find((entry) => entry[0] === key)?.[1] : undefined);
  const memory = external ?? (key === undefined ? null : store.get(key) ?? saved() ?? { transform: null, userMoved: false });
  return {
    read: () => memory,
    remember(transform: ViewportTransform, userMoved: boolean, revision?: string) {
      if (!memory) return;
      memory.transform = { ...transform };
      memory.userMoved = userMoved;
      if (revision !== undefined) memory.revision = revision;
      if (key === undefined) return;
      store.delete(key);
      store.set(key, memory);
      if (store.size > LIMIT) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
    },
    persist() {
      if (!storage || key === undefined || !memory?.transform) return;
      const others = readStored(storage).filter((entry) => entry[0] !== key);
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify([...others, [key, memory]].slice(-LIMIT)));
      } catch {
        // Quota or a denied frame: the in-memory camera still serves remounts.
      }
    },
  };
}

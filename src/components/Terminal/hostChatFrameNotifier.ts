import { frameNotifications } from "./frameNotifications";

/** Matches HostTranscriptNotifier without pulling browser globals into chat-core. */
export interface HostChatFrameNotifier {
  enqueue(deliver: () => void): void;
  enqueueNextFrame(deliver: () => void): void;
  immediate(deliver: () => void): void;
  flush(): void;
  dispose(): void;
}

const INTERACTION_EVENTS = ["keydown", "beforeinput", "compositionupdate", "pointerdown"] as const;
const deliveries = new Map<string, () => void>();
let activeReaders = 0;
let nextKey = 0;

const notifications = frameNotifications((key) => {
  deliveries.get(key)?.();
}, {
  request: (callback) => globalThis.requestAnimationFrame(callback),
  cancel: (handle) => globalThis.cancelAnimationFrame(handle),
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  holdWhenHidden: true,
});

let boundDocument: Document | null = null;
const onDocumentInteraction = () => notifications.deferForInteraction();
const onDocumentVisibility = () => {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "hidden") notifications.pause();
  else notifications.flushAll();
};

function attachDocumentListeners(): void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  if (boundDocument === document) return;
  detachDocumentListeners();
  boundDocument = document;
  for (const type of INTERACTION_EVENTS) document.addEventListener(type, onDocumentInteraction, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onDocumentVisibility);
}

function detachDocumentListeners(): void {
  if (!boundDocument) return;
  for (const type of INTERACTION_EVENTS) boundDocument.removeEventListener(type, onDocumentInteraction, true);
  boundDocument.removeEventListener("visibilitychange", onDocumentVisibility);
  boundDocument = null;
}

export function createHostChatFrameNotifier(scope: string): HostChatFrameNotifier {
  const key = `${scope}#${++nextKey}`;
  let disposed = false;
  activeReaders += 1;
  attachDocumentListeners();
  return {
    enqueue(deliver) {
      if (disposed) return;
      attachDocumentListeners();
      deliveries.set(key, deliver);
      if (typeof globalThis.requestAnimationFrame === "function") notifications.enqueue(key);
      else notifications.immediate(key);
    },
    enqueueNextFrame(deliver) {
      if (disposed) return;
      attachDocumentListeners();
      deliveries.set(key, deliver);
      if (typeof globalThis.requestAnimationFrame === "function") notifications.enqueueNextFrame(key);
      else notifications.immediate(key);
    },
    immediate(deliver) {
      if (disposed) return;
      attachDocumentListeners();
      deliveries.set(key, deliver);
      notifications.immediate(key);
    },
    flush() {
      if (disposed) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      notifications.flush(key);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      notifications.remove(key);
      deliveries.delete(key);
      activeReaders = Math.max(0, activeReaders - 1);
      if (activeReaders === 0) detachDocumentListeners();
    },
  };
}

export function resetHostChatFrameNotifierForTest(): void {
  activeReaders = 0;
  deliveries.clear();
  notifications.clear();
  detachDocumentListeners();
}

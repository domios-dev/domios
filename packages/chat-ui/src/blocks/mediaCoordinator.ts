export interface PlaybackHandle {
  id: string;
  kind: "audio" | "video";
  pause(): void;
}

export interface WebGlSlot {
  id: string;
  suspend(): void;
}

interface OffscreenObserverLike {
  observe(element: Element): void;
  unobserve(element: Element): void;
  disconnect(): void;
}

export type IntersectionObserverFactory = (
  callback: (entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>) => void,
) => OffscreenObserverLike;

export function createMediaCoordinator(observerFactory?: IntersectionObserverFactory) {
  const players = new Map<string, PlaybackHandle>();
  const offscreenHandlers = new Map<Element, () => void>();
  let activeWebGl: WebGlSlot | null = null;
  let observer: OffscreenObserverLike | null = null;

  function ensureObserver(): OffscreenObserverLike | null {
    if (observer) return observer;
    const onEntries = (entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) {
          offscreenHandlers.get(entry.target)?.();
        }
      }
    };
    if (observerFactory) {
      observer = observerFactory(onEntries);
      return observer;
    }
    if (typeof IntersectionObserver === "undefined") return null;
    observer = new IntersectionObserver((entries) => onEntries(entries), { threshold: 0 });
    return observer;
  }

  return {
    registerPlayback(handle: PlaybackHandle): () => void {
      players.set(handle.id, handle);
      return () => {
        if (players.get(handle.id) === handle) players.delete(handle.id);
      };
    },

    notifyPlay(activeId: string): void {
      for (const [id, handle] of players) {
        if (id !== activeId) {
          try { handle.pause(); } catch {}
        }
      }
    },

    observeOffscreen(element: Element, onOffscreen: () => void): () => void {
      const obs = ensureObserver();
      if (!obs) return () => {};
      offscreenHandlers.set(element, onOffscreen);
      obs.observe(element);
      return () => {
        offscreenHandlers.delete(element);
        obs.unobserve(element);
      };
    },

    claimWebGl(id: string, suspend: () => void): void {
      if (activeWebGl && activeWebGl.id !== id) {
        const previous = activeWebGl;
        activeWebGl = null;
        try { previous.suspend(); } catch {}
      }
      activeWebGl = { id, suspend };
    },

    releaseWebGl(id: string): void {
      if (activeWebGl?.id === id) activeWebGl = null;
    },

    getActiveWebGlId(): string | null {
      return activeWebGl?.id ?? null;
    },

    suspendActiveWebGl(): void {
      if (!activeWebGl) return;
      const previous = activeWebGl;
      activeWebGl = null;
      try { previous.suspend(); } catch {}
    },

    reset(): void {
      players.clear();
      offscreenHandlers.clear();
      activeWebGl = null;
      observer?.disconnect();
      observer = null;
    },
  };
}

export type MediaCoordinator = ReturnType<typeof createMediaCoordinator>;

export const mediaCoordinator: MediaCoordinator = createMediaCoordinator();

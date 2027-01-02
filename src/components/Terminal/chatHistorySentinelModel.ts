/** Older rows are asked for while the top of the loaded ones is still two screens above the reader. */
export const HISTORY_SENTINEL_ROOT_MARGIN = "200% 0px 0px 0px";

export interface ChatHistorySentinelConfig {
  active: boolean;
  hasMore: boolean;
  loading: boolean;
  paused: boolean;
  focusSuspended?: boolean;
  stalled: boolean;
}

export interface HistorySentinelObserverOptions {
  root: Element | null;
  rootMargin: string;
  threshold: number;
}

export interface HistorySentinelObserver {
  observe(target: Element): void;
  disconnect(): void;
}

export type HistorySentinelObserverFactory = (
  callback: (isIntersecting: boolean) => void,
  options: HistorySentinelObserverOptions,
) => HistorySentinelObserver;

export function browserHistorySentinelObserverFactory(
  callback: (isIntersecting: boolean) => void,
  options: HistorySentinelObserverOptions,
): HistorySentinelObserver {
  if (typeof IntersectionObserver === "undefined") {
    return { observe() {}, disconnect() {} };
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) callback(entry.isIntersecting);
  }, options);
  return {
    observe: (target) => observer.observe(target),
    disconnect: () => observer.disconnect(),
  };
}

export interface HistorySentinelController {
  update(config: ChatHistorySentinelConfig): void;
  /** Asks for a step if the top is near and the last reach has not had one. */
  ask(source?: "scroll", forceNear?: boolean): void;
  /** Resets intersection tracking after a fold moves scrollTop well away from the top edge. */
  reobserve(): void;
  dispose(): void;
}

/** One step per reach of the top. `onLoad` answers false when it started nothing, and the reach then still counts. */
export function createHistorySentinelController({
  root,
  target,
  config,
  onLoad,
  createObserver = browserHistorySentinelObserverFactory,
}: {
  root: Element | null;
  target: Element;
  config: ChatHistorySentinelConfig;
  onLoad: (source?: "scroll") => boolean | void;
  createObserver?: HistorySentinelObserverFactory;
}): HistorySentinelController {
  let current = config;
  let observer: HistorySentinelObserver | null = null;
  let near = false;
  let asked = false;

  const detach = () => {
    observer?.disconnect();
    observer = null;
    near = asked = false;
  };
  const ask = (source?: "scroll", forceNear = false) => {
    if (!current.active || !current.hasMore) return;
    if (!near && !forceNear && !(source === "scroll" && root && root.scrollTop <= 1)) return;
    if (current.focusSuspended) asked = true;
    if (asked || current.loading || current.paused || current.stalled) return;
    asked = onLoad(source) !== false;
  };
  const attach = () => {
    const instance = createObserver((isIntersecting) => {
      if (observer !== instance) return;
      near = isIntersecting;
      asked &&= near;
      ask();
    }, { root, rootMargin: HISTORY_SENTINEL_ROOT_MARGIN, threshold: 0 });
    observer = instance;
    instance.observe(target);
  };
  const reobserve = () => {
    if (!current.active || !current.hasMore) return;
    detach();
    attach();
  };
  const update = (next: ChatHistorySentinelConfig) => {
    // A finished load moved the rows: a new observer reports where the top is now, and the next step follows if it is still near.
    if (!next.active || !next.hasMore || (current.loading && !next.loading)) detach();
    current = next;
    if (!next.active || !next.hasMore) return;
    if (observer) ask();
    else attach();
  };
  update(config);

  return { update, ask, reobserve, dispose: detach };
}

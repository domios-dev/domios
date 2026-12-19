export const TAB_PREWARM_HOVER_DWELL_MS = 100;

const listeners = new Set<(tabId: string) => void>();

/** Signals real user intent (hover dwell or keyboard focus) to prewarm a tab backend. */
export function requestTabPrewarm(tabId: string): void {
  for (const listener of listeners) listener(tabId);
}

export function subscribeTabPrewarmIntent(listener: (tabId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

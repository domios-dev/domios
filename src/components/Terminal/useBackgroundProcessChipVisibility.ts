import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isRunningWork, type ComposerBackgroundWorkItem } from "./composerBackgroundWorkModel";

export const BACKGROUND_WORK_SHOW_DELAY_MS = 5_000;

const MAX_FUTURE_CLOCK_SKEW_MS = 5_000;

export function backgroundRunKey(item: Pick<ComposerBackgroundWorkItem, "id" | "runKey" | "rawId">): string {
  return item.runKey ?? item.id;
}

export function trustedRunStartMs(
  item: Pick<ComposerBackgroundWorkItem, "startedAtMs">,
  nowMs: number,
): number | undefined {
  const started = item.startedAtMs;
  if (typeof started !== "number" || !Number.isFinite(started) || started <= 0) return undefined;
  if (started > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) return undefined;
  return started;
}

export interface EligibleBackgroundWorkResult {
  visibleItems: ComposerBackgroundWorkItem[];
  nextRevealInMs: number | null;
  nextRevealAtMs: number | null;
  nextRevealKeys: string[];
}

export function reconcileEligibleBackgroundWork(
  items: readonly ComposerBackgroundWorkItem[],
  firstObservedByRun: Map<string, number>,
  nowMs: number,
  delayMs = BACKGROUND_WORK_SHOW_DELAY_MS,
  revealedRuns?: Set<string>,
): EligibleBackgroundWorkResult {
  const activeRunKeys = new Set<string>();
  const visibleItems: ComposerBackgroundWorkItem[] = [];
  let nextRevealInMs: number | null = null;
  let nextRevealAtMs: number | null = null;
  let nextRevealKeys: string[] = [];

  for (const item of items) {
    // The agent itself put a "shell" command in the background; only observed work can be short-lived noise.
    if (!isRunningWork(item) || item.kind === "shell") {
      visibleItems.push(item);
      continue;
    }
    const key = backgroundRunKey(item);
    activeRunKeys.add(key);
    const trustedStart = trustedRunStartMs(item, nowMs);
    let effectiveStart: number;
    if (trustedStart !== undefined) {
      const existing = firstObservedByRun.get(key);
      const bounded = trustedStart > nowMs ? (existing ?? nowMs) : trustedStart;
      effectiveStart = bounded;
      firstObservedByRun.set(key, bounded);
    } else {
      const existing = firstObservedByRun.get(key);
      if (existing !== undefined) {
        effectiveStart = existing;
      } else {
        effectiveStart = nowMs;
        firstObservedByRun.set(key, nowMs);
      }
    }
    const elapsedMs = Math.max(0, nowMs - effectiveStart);
    if (revealedRuns?.has(key) || elapsedMs >= delayMs) {
      revealedRuns?.add(key);
      visibleItems.push(item);
    } else {
      const remaining = delayMs - elapsedMs;
      const revealAt = effectiveStart + delayMs;
      if (nextRevealAtMs === null || revealAt < nextRevealAtMs) {
        nextRevealAtMs = revealAt;
        nextRevealInMs = remaining;
        nextRevealKeys = [key];
      } else if (revealAt === nextRevealAtMs) {
        nextRevealKeys.push(key);
      }
    }
  }

  for (const key of [...firstObservedByRun.keys()]) {
    if (!activeRunKeys.has(key)) {
      firstObservedByRun.delete(key);
    }
  }
  if (revealedRuns) {
    for (const key of [...revealedRuns]) {
      if (!activeRunKeys.has(key)) {
        revealedRuns.delete(key);
      }
    }
  }

  return { visibleItems, nextRevealInMs, nextRevealAtMs, nextRevealKeys };
}

export function useVisibleBackgroundWork(
  tabId: string,
  bindingKey: string,
  items: readonly ComposerBackgroundWorkItem[],
  delayMs = BACKGROUND_WORK_SHOW_DELAY_MS,
): ComposerBackgroundWorkItem[] {
  const scope = `${tabId}:${bindingKey}`;
  const scopeRef = useRef(scope);
  const firstObservedRef = useRef<Map<string, number>>(new Map());
  const revealedRunsRef = useRef<Set<string>>(new Set());
  const [, setTick] = useState(0);

  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    firstObservedRef.current.clear();
    revealedRunsRef.current.clear();
  }

  const nowMs = Date.now();
  const { visibleItems, nextRevealInMs, nextRevealAtMs, nextRevealKeys } = reconcileEligibleBackgroundWork(
    items,
    firstObservedRef.current,
    nowMs,
    delayMs,
    revealedRunsRef.current,
  );
  const nextRevealKey = nextRevealKeys.join("\0");
  const nextRevealDelayRef = useRef<number | null>(null);
  nextRevealDelayRef.current = nextRevealInMs;

  useEffect(() => {
    if (nextRevealAtMs === null) return;
    const dueKeys = nextRevealKey ? nextRevealKey.split("\0") : [];
    const waitMs = Math.max(1, Math.ceil(nextRevealDelayRef.current ?? (nextRevealAtMs - Date.now())));
    const timer = window.setTimeout(() => {
      for (const key of dueKeys) revealedRunsRef.current.add(key);
      setTick((value) => value + 1);
    }, waitMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setTick((value) => value + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [nextRevealAtMs, nextRevealKey, scope]);

  return visibleItems;
}

export function useBackgroundProcessChipVisibility(tabId: string, operationKey: string | null): boolean {
  const key = operationKey === null ? null : JSON.stringify([tabId, operationKey]);
  const [visibleFor, setVisibleFor] = useState<string | null>(null);
  useLayoutEffect(() => {
    setVisibleFor(null);
    if (key === null) return;
    const timer = window.setTimeout(() => setVisibleFor(key), BACKGROUND_WORK_SHOW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [key]);
  return key !== null && visibleFor === key;
}

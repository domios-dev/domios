import { useEffect, useMemo, useRef, useState } from "react";
import { clearTabUnloadPins, isTabPinnedMounted, subscribeTabUnloadPins } from "./tabUnloadPins";
import { subscribeTabPrewarmIntent } from "./tabPrewarmIntent";

export const TAB_PREWARM_LIMIT = 2;
/** Keep up to 6 light recent tabs mounted; hidden memory pressure trims down to the 3-tab floor, and idle unload clears the rest. */
export const MOUNTED_TAB_CAPACITY = 6;
export const MOUNTED_TAB_MEMORY_FLOOR = 3;
/** Character budget across hidden mounted tabs (~3 MB UTF-16 raw transcript text). */
export const MOUNTED_TAB_MEMORY_BUDGET = 1_500_000;
/** Unload hidden unpinned tabs after 3 minutes away so memory drops on idle desks. */
export const IDLE_TAB_UNLOAD_MS = 3 * 60_000;

export function recordRecentTab(
  recent: readonly string[],
  activeTabId: string,
  capacity = TAB_PREWARM_LIMIT + 1,
): string[] {
  return [activeTabId, ...recent.filter((id) => id !== activeTabId)].slice(0, capacity);
}

export function selectPrewarmTabIds(
  tabIds: readonly string[],
  activeTabId: string,
  recent: readonly string[],
  limit = TAB_PREWARM_LIMIT,
): string[] {
  if (limit <= 0) return [];
  const eligible = new Set(tabIds);
  const selected: string[] = [];
  const add = (id: string | undefined) => {
    if (!id || id === activeTabId || !eligible.has(id) || selected.includes(id)) return;
    selected.push(id);
  };

  for (const id of recent) {
    add(id);
    if (selected.length === limit) return selected;
  }

  const activeIndex = tabIds.indexOf(activeTabId);
  for (let distance = 1; activeIndex >= 0 && selected.length < limit; distance += 1) {
    add(tabIds[activeIndex - distance]);
    if (selected.length < limit) add(tabIds[activeIndex + distance]);
    if (activeIndex - distance < 0 && activeIndex + distance >= tabIds.length) break;
  }
  return selected;
}

export interface TabMemoryBudget {
  weight: (tabId: string) => number;
  budget: number;
  floor?: number;
}

interface TabPrewarmInput {
  workspaceId: string | null;
  activeTabId: string | null;
  tabIds: readonly string[];
  liveTabIds: readonly string[];
  prewarmTab: (tabId: string) => Promise<void>;
  /** `"intent"` prewarms only on explicit hover dwell / keyboard focus; `"auto"` keeps eager adjacent prewarm. */
  prewarmMode?: "auto" | "intent";
  /** Optional hidden-tab memory estimator (e.g. transcript char count). */
  tabMemoryWeight?: (tabId: string) => number;
  memoryBudget?: number;
  /** Unload hidden unpinned tabs idle longer than this (ms); 0 disables timed unload. */
  idleUnloadMs?: number;
  /** Called whenever a tab drops from the mounted set (eviction, idle timeout, or close). */
  onUnloadTab?: (tabId: string) => void;
  now?: () => number;
}

interface FrameScheduler {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

const browserFrameScheduler: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

export function scheduleSequentialPrewarm(
  tabIds: readonly string[],
  prewarm: (tabId: string) => Promise<void>,
  scheduler: FrameScheduler = browserFrameScheduler,
): () => void {
  let cancelled = false;
  let index = 0;
  let handle = 0;
  const next = async () => {
    if (cancelled) return;
    const id = tabIds[index];
    if (!id) return;
    await prewarm(id);
    if (cancelled) return;
    index += 1;
    if (index < tabIds.length) handle = scheduler.request(next);
  };
  if (tabIds.length > 0) handle = scheduler.request(next);
  return () => {
    cancelled = true;
    if (handle) scheduler.cancel(handle);
  };
}

/** Most recently active first. Tabs past the capacity or hidden memory budget
 *  unmount unless `keepWarm` holds them, and closed tabs always drop. */
export function retainMountedTabs(
  mounted: readonly string[],
  activeTabId: string | null,
  liveTabIds: readonly string[],
  keepWarm: (tabId: string) => boolean = isTabPinnedMounted,
  capacity = MOUNTED_TAB_CAPACITY,
  memory?: TabMemoryBudget,
): readonly string[] {
  const live = new Set(liveTabIds);
  const ordered = activeTabId ? [activeTabId, ...mounted.filter((id) => id !== activeTabId)] : mounted;
  const kept: string[] = [];
  let budget = capacity;
  let hiddenWeight = 0;
  for (const id of ordered) {
    if (!live.has(id)) continue;
    const isActive = activeTabId !== null && id === activeTabId;
    if (isActive) {
      if (budget > 0) budget -= 1;
      kept.push(id);
      continue;
    }
    if (keepWarm(id)) {
      if (budget > 0) budget -= 1;
      kept.push(id);
      continue;
    }
    if (budget <= 0) continue;
    if (memory) {
      const weight = Math.max(0, memory.weight(id));
      const floor = memory.floor ?? MOUNTED_TAB_MEMORY_FLOOR;
      if (kept.length >= floor && hiddenWeight + weight > memory.budget) continue;
      hiddenWeight += weight;
    }
    budget -= 1;
    kept.push(id);
  }
  return kept.length === mounted.length && kept.every((id, index) => id === mounted[index]) ? mounted : kept;
}

export function evictIdleMountedTabs(
  mounted: readonly string[],
  activeTabId: string | null,
  lastActiveAt: ReadonlyMap<string, number>,
  nowMs: number,
  idleUnloadMs: number,
  keepWarm: (tabId: string) => boolean = isTabPinnedMounted,
): readonly string[] {
  if (idleUnloadMs <= 0) return mounted;
  const kept = mounted.filter((id) => {
    if (id === activeTabId || keepWarm(id)) return true;
    const seenAt = lastActiveAt.get(id);
    return seenAt === undefined || nowMs - seenAt < idleUnloadMs;
  });
  return kept.length === mounted.length ? mounted : kept;
}

export function useTabPrewarm({
  workspaceId,
  activeTabId,
  tabIds,
  liveTabIds,
  prewarmTab,
  prewarmMode = "auto",
  tabMemoryWeight,
  memoryBudget = MOUNTED_TAB_MEMORY_BUDGET,
  idleUnloadMs = IDLE_TAB_UNLOAD_MS,
  onUnloadTab,
  now = Date.now,
}: TabPrewarmInput): ReadonlySet<string> {
  const recentByWorkspace = useRef(new Map<string, string[]>());
  const [mountedTabIds, setMountedTabIds] = useState<readonly string[]>([]);
  const mountedRef = useRef(mountedTabIds);
  mountedRef.current = mountedTabIds;
  const prevMountedRef = useRef<readonly string[]>([]);
  const liveTabIdsRef = useRef(liveTabIds);
  liveTabIdsRef.current = liveTabIds;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const prevActiveTabIdRef = useRef<string | null>(null);
  const lastActiveAtRef = useRef(new Map<string, number>());
  const prewarmedIntentRef = useRef(new Set<string>());
  const onUnloadTabRef = useRef(onUnloadTab);
  onUnloadTabRef.current = onUnloadTab;
  const tabMemoryWeightRef = useRef(tabMemoryWeight);
  tabMemoryWeightRef.current = tabMemoryWeight;
  const nowRef = useRef(now);
  nowRef.current = now;
  const tabKey = tabIds.join("\u0000");
  const liveTabKey = liveTabIds.join("\u0000");

  const memoryOption = useMemo<TabMemoryBudget | undefined>(
    () => (tabMemoryWeight ? { weight: (id) => tabMemoryWeightRef.current?.(id) ?? 0, budget: memoryBudget } : undefined),
    [Boolean(tabMemoryWeight), memoryBudget],
  );

  // Track the exact moment a tab stops being active so idle unload counts hidden duration accurately.
  useEffect(() => {
    const stamp = nowRef.current();
    const previous = prevActiveTabIdRef.current;
    if (previous && previous !== activeTabId) lastActiveAtRef.current.set(previous, stamp);
    if (activeTabId) lastActiveAtRef.current.set(activeTabId, stamp);
    prevActiveTabIdRef.current = activeTabId;
  }, [activeTabId]);

  useEffect(() => {
    if (!workspaceId || !activeTabId) return;

    const recent = recordRecentTab(recentByWorkspace.current.get(workspaceId) ?? [], activeTabId);
    recentByWorkspace.current.set(workspaceId, recent.filter((id) => tabIds.includes(id)));
    if (tabIds.includes(activeTabId)) {
      setMountedTabIds((current) => retainMountedTabs(current, activeTabId, liveTabIdsRef.current, isTabPinnedMounted, MOUNTED_TAB_CAPACITY, memoryOption));
    }
    if (prewarmMode === "intent") return;
    const candidates = selectPrewarmTabIds(tabIds, activeTabId, recent);
    return scheduleSequentialPrewarm(candidates, prewarmTab);
  }, [workspaceId, activeTabId, tabKey, prewarmTab, prewarmMode, memoryOption]);

  useEffect(() => {
    if (prewarmMode !== "intent") return;
    return subscribeTabPrewarmIntent((tabId) => {
      if (tabId === activeTabIdRef.current) return;
      if (mountedRef.current.includes(tabId)) return;
      if (!liveTabIdsRef.current.includes(tabId)) return;
      if (prewarmedIntentRef.current.has(tabId)) return;
      prewarmedIntentRef.current.add(tabId);
      void prewarmTab(tabId);
    });
  }, [prewarmMode, prewarmTab]);

  useEffect(() => {
    setMountedTabIds((current) => {
      const currentActive = activeTabIdRef.current;
      const keepActive = currentActive && current.includes(currentActive) ? currentActive : null;
      return retainMountedTabs(current, keepActive, liveTabIdsRef.current, isTabPinnedMounted, MOUNTED_TAB_CAPACITY, memoryOption);
    });
    const live = new Set(liveTabIdsRef.current);
    for (const id of [...lastActiveAtRef.current.keys()]) {
      if (!live.has(id)) {
        lastActiveAtRef.current.delete(id);
        prewarmedIntentRef.current.delete(id);
        clearTabUnloadPins(id);
      }
    }
  }, [liveTabKey, memoryOption]);

  // Re-evaluate retention & idle expiry when a pin releases or a hidden tab ages past idleUnloadMs.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleNextSweep = (ids: readonly string[]) => {
      clearTimer();
      if (idleUnloadMs <= 0) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const stamp = nowRef.current();
      let nextDelay = Infinity;
      for (const id of ids) {
        if (id === activeTabIdRef.current || isTabPinnedMounted(id)) continue;
        const seenAt = lastActiveAtRef.current.get(id) ?? stamp;
        const remaining = idleUnloadMs - (stamp - seenAt);
        if (remaining < nextDelay) nextDelay = remaining;
      }
      if (!Number.isFinite(nextDelay)) return;
      timer = setTimeout(runSweep, Math.max(0, nextDelay));
    };

    const runSweep = () => {
      clearTimer();
      const stamp = nowRef.current();
      const current = mountedRef.current;
      const afterCapacity = retainMountedTabs(
        current,
        activeTabIdRef.current,
        liveTabIdsRef.current,
        isTabPinnedMounted,
        MOUNTED_TAB_CAPACITY,
        memoryOption,
      );
      const afterIdle = evictIdleMountedTabs(
        afterCapacity,
        activeTabIdRef.current,
        lastActiveAtRef.current,
        stamp,
        idleUnloadMs,
        isTabPinnedMounted,
      );
      if (afterIdle !== current) {
        setMountedTabIds(afterIdle);
      } else {
        scheduleNextSweep(afterIdle);
      }
    };

    scheduleNextSweep(mountedTabIds);
    const stopPins = subscribeTabUnloadPins(() => {
      runSweep();
    });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") clearTimer();
      else runSweep();
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      clearTimer();
      stopPins();
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [mountedTabIds, activeTabId, idleUnloadMs, memoryOption]);

  // Notify caller whenever a tab drops from the mounted set so per-tab secondary caches evict.
  useEffect(() => {
    const prev = prevMountedRef.current;
    prevMountedRef.current = mountedTabIds;
    if (prev.length === 0) return;
    const currentSet = new Set(mountedTabIds);
    for (const id of prev) {
      if (!currentSet.has(id)) {
        prewarmedIntentRef.current.delete(id);
        onUnloadTabRef.current?.(id);
      }
    }
  }, [mountedTabIds]);

  return useMemo(() => new Set(mountedTabIds), [mountedTabIds]);
}

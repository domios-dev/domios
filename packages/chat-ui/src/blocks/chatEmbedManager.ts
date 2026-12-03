import {
  clampEmbedHeight,
  computeReservedEmbedHeight,
  resolveEmbedThrottleMs,
  sanitizeEmbedSnapshot,
  type AppEmbedHeightBounds,
  type AppEmbedSnapshot,
} from "./chatEmbedParams";

export const DEFAULT_MAX_LIVE_EMBEDS = 6;
export const MAX_REMEMBERED_EMBED_HEIGHTS = 2048;
export const DEFAULT_EMBED_READY_TIMEOUT_MS = 10_000;
const RESIZE_EPSILON_PX = 2;

export type EmbedLifecycle = "placeholder" | "live";
export type EmbedEvictionReason = null | "offscreen" | "background_tab" | "scrolling" | "cap_lru" | "ready_timeout";

export interface EmbedSlotState {
  slotKey: string;
  tabId: string;
  lifecycle: EmbedLifecycle;
  evictionReason: EmbedEvictionReason;
  visible: boolean;
  tabActive: boolean;
  reservedHeightPx: number;
  heightLocked: boolean;
  snapshot: AppEmbedSnapshot | null;
  frozen: boolean;
}

export interface RegisterEmbedSlotInput {
  slotKey: string;
  tabId: string;
  bounds: AppEmbedHeightBounds;
  requestedHeight?: number | null;
  live?: boolean;
  throttleMs?: number | null;
}

export interface ChatEmbedManagerStats {
  maxLive: number;
  liveCount: number;
  registeredCount: number;
  mountCount: number;
  unloadCount: number;
  evictionCount: number;
  readyTimeoutCount: number;
  acceptedSnapshotCount: number;
  throttledSnapshotCount: number;
  droppedOffscreenSnapshotCount: number;
  rememberedHeightCount: number;
}

export interface ChatEmbedManagerOptions {
  maxLive?: number;
  maxRememberedHeights?: number;
  now?: () => number;
}

interface InternalSlot {
  slotKey: string;
  tabId: string;
  bounds: AppEmbedHeightBounds;
  requestedHeight: number | null;
  liveView: boolean;
  throttleMs: number;
  visible: boolean;
  lifecycle: EmbedLifecycle;
  evictionReason: EmbedEvictionReason;
  reservedHeightPx: number;
  heightLocked: boolean;
  snapshot: AppEmbedSnapshot | null;
  lastSnapshotAt: number | null;
  lastUsedSeq: number;
  priority: number;
  readyReceived: boolean;
  failedReadyTimeout: boolean;
  publicState: EmbedSlotState;
}

export function createChatEmbedManager(options?: ChatEmbedManagerOptions) {
  const maxLive = Math.max(1, options?.maxLive ?? DEFAULT_MAX_LIVE_EMBEDS);
  const maxRememberedHeights = Math.max(16, options?.maxRememberedHeights ?? MAX_REMEMBERED_EMBED_HEIGHTS);
  const now = options?.now ?? (() => Date.now());

  const slots = new Map<string, InternalSlot>();
  const slotListeners = new Map<string, Set<() => void>>();
  const globalListeners = new Set<() => void>();
  const activeTabs = new Map<string, boolean>();
  const scrollingTabs = new Map<string, boolean>();
  const rememberedHeights = new Map<string, number>();

  let useSeq = 0;
  let mountCount = 0;
  let unloadCount = 0;
  let evictionCount = 0;
  let readyTimeoutCount = 0;
  let acceptedSnapshotCount = 0;
  let throttledSnapshotCount = 0;
  let droppedOffscreenSnapshotCount = 0;

  function isTabActive(tabId: string): boolean {
    return activeTabs.get(tabId) ?? true;
  }

  function isTabScrolling(tabId: string): boolean {
    return scrollingTabs.get(tabId) ?? false;
  }

  function rememberHeight(slotKey: string, heightPx: number): void {
    if (rememberedHeights.has(slotKey)) {
      rememberedHeights.delete(slotKey);
    }
    rememberedHeights.set(slotKey, heightPx);
    while (rememberedHeights.size > maxRememberedHeights) {
      const oldestKey = rememberedHeights.keys().next().value;
      if (oldestKey === undefined) break;
      rememberedHeights.delete(oldestKey);
    }
  }

  function refreshPublicState(slot: InternalSlot): boolean {
    const tabActive = isTabActive(slot.tabId);
    const frozen = slot.snapshot !== null && slot.lifecycle !== "live";
    const prev = slot.publicState;
    if (
      prev.lifecycle === slot.lifecycle
      && prev.evictionReason === slot.evictionReason
      && prev.visible === slot.visible
      && prev.tabActive === tabActive
      && prev.reservedHeightPx === slot.reservedHeightPx
      && prev.heightLocked === slot.heightLocked
      && prev.snapshot === slot.snapshot
      && prev.frozen === frozen
    ) {
      return false;
    }
    slot.publicState = {
      slotKey: slot.slotKey,
      tabId: slot.tabId,
      lifecycle: slot.lifecycle,
      evictionReason: slot.evictionReason,
      visible: slot.visible,
      tabActive,
      reservedHeightPx: slot.reservedHeightPx,
      heightLocked: slot.heightLocked,
      snapshot: slot.snapshot,
      frozen,
    };
    return true;
  }

  function notifySlot(slotKey: string): void {
    const listeners = slotListeners.get(slotKey);
    if (listeners) {
      for (const listener of listeners) listener();
    }
  }

  function notifyGlobal(): void {
    for (const listener of globalListeners) listener();
  }

  function liveSlots(): InternalSlot[] {
    const live: InternalSlot[] = [];
    for (const slot of slots.values()) {
      if (slot.lifecycle === "live") live.push(slot);
    }
    return live;
  }

  function reconcile(changedKeys: Set<string>): void {
    // 1. Immediately tear down any live embed that is offscreen or in a background tab.
    for (const slot of slots.values()) {
      const tabActive = isTabActive(slot.tabId);
      if (slot.lifecycle === "live" && (!tabActive || !slot.visible)) {
        slot.lifecycle = "placeholder";
        slot.readyReceived = false;
        slot.evictionReason = !tabActive ? "background_tab" : "offscreen";
        unloadCount += 1;
        if (refreshPublicState(slot)) changedKeys.add(slot.slotKey);
      } else if (slot.lifecycle === "placeholder") {
        const scrolling = isTabScrolling(slot.tabId);
        // Preserve ready_timeout so a hung embed never auto-retries on scroll or focus changes.
        const nextReason: EmbedEvictionReason = slot.failedReadyTimeout
          ? "ready_timeout"
          : !tabActive
            ? "background_tab"
            : !slot.visible
              ? "offscreen"
              : scrolling
                ? "scrolling"
                : slot.evictionReason;
        if (slot.evictionReason !== nextReason) {
          slot.evictionReason = nextReason;
          if (refreshPublicState(slot)) changedKeys.add(slot.slotKey);
        }
      }
    }

    // 2. Enforce global live cap via LRU eviction if somehow over cap.
    let currentLive = liveSlots();
    if (currentLive.length > maxLive) {
      currentLive.sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);
      while (currentLive.length > maxLive) {
        const victim = currentLive.shift()!;
        victim.lifecycle = "placeholder";
        victim.evictionReason = "cap_lru";
        unloadCount += 1;
        evictionCount += 1;
        if (refreshPublicState(victim)) changedKeys.add(victim.slotKey);
      }
    }

    // 3. Promote eligible visible embeds in active, scroll-idle tabs up to maxLive.
    //    Timed-out embeds stay paused until an explicit user retry (never auto-retry).
    const candidates: InternalSlot[] = [];
    for (const slot of slots.values()) {
      if (
        slot.lifecycle === "placeholder"
        && !slot.failedReadyTimeout
        && slot.visible
        && isTabActive(slot.tabId)
        && !isTabScrolling(slot.tabId)
      ) {
        candidates.push(slot);
      }
    }
    candidates.sort((a, b) => (b.priority - a.priority) || (b.lastUsedSeq - a.lastUsedSeq));

    for (const candidate of candidates) {
      if (currentLive.length < maxLive) {
        candidate.lifecycle = "live";
        candidate.readyReceived = false;
        candidate.evictionReason = null;
        candidate.priority = 0;
        candidate.lastUsedSeq = ++useSeq;
        mountCount += 1;
        currentLive.push(candidate);
        if (refreshPublicState(candidate)) changedKeys.add(candidate.slotKey);
      } else if (candidate.priority > 0) {
        // Explicit user request promotes candidate and LRU-evicts the least-recently-used live embed.
        currentLive.sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);
        const victim = currentLive.shift();
        if (victim) {
          victim.lifecycle = "placeholder";
          victim.readyReceived = false;
          victim.evictionReason = "cap_lru";
          unloadCount += 1;
          evictionCount += 1;
          if (refreshPublicState(victim)) changedKeys.add(victim.slotKey);
        }
        candidate.lifecycle = "live";
        candidate.readyReceived = false;
        candidate.evictionReason = null;
        candidate.priority = 0;
        candidate.lastUsedSeq = ++useSeq;
        mountCount += 1;
        currentLive.push(candidate);
        if (refreshPublicState(candidate)) changedKeys.add(candidate.slotKey);
      } else {
        candidate.evictionReason = "cap_lru";
        if (refreshPublicState(candidate)) changedKeys.add(candidate.slotKey);
      }
    }
  }

  function flushChanges(changedKeys: Set<string>): void {
    if (changedKeys.size === 0) return;
    for (const key of changedKeys) notifySlot(key);
    notifyGlobal();
  }

  return {
    maxLive,

    register(input: RegisterEmbedSlotInput): EmbedSlotState {
      const existing = slots.get(input.slotKey);
      const remembered = rememberedHeights.get(input.slotKey) ?? null;
      const reservedHeightPx = computeReservedEmbedHeight(input.bounds, input.requestedHeight, remembered);
      const throttleMs = resolveEmbedThrottleMs(input.throttleMs);
      if (existing) {
        existing.tabId = input.tabId;
        existing.bounds = input.bounds;
        existing.requestedHeight = input.requestedHeight ?? null;
        existing.liveView = Boolean(input.live);
        existing.throttleMs = throttleMs;
        // Preserve already-locked height across updates so reload/re-register never jumps.
        if (!existing.heightLocked) {
          existing.reservedHeightPx = reservedHeightPx;
        }
        const changed = new Set<string>();
        if (refreshPublicState(existing)) changed.add(existing.slotKey);
        reconcile(changed);
        flushChanges(changed);
        return existing.publicState;
      }

      const tabActive = isTabActive(input.tabId);
      const initialState: EmbedSlotState = {
        slotKey: input.slotKey,
        tabId: input.tabId,
        lifecycle: "placeholder",
        evictionReason: tabActive ? "offscreen" : "background_tab",
        visible: false,
        tabActive,
        reservedHeightPx,
        heightLocked: remembered !== null,
        snapshot: null,
        frozen: false,
      };
      const slot: InternalSlot = {
        slotKey: input.slotKey,
        tabId: input.tabId,
        bounds: input.bounds,
        requestedHeight: input.requestedHeight ?? null,
        liveView: Boolean(input.live),
        throttleMs,
        visible: false,
        lifecycle: "placeholder",
        evictionReason: initialState.evictionReason,
        reservedHeightPx,
        heightLocked: remembered !== null,
        snapshot: null,
        lastSnapshotAt: null,
        lastUsedSeq: ++useSeq,
        priority: 0,
        readyReceived: false,
        failedReadyTimeout: false,
        publicState: initialState,
      };
      slots.set(input.slotKey, slot);
      notifyGlobal();
      return slot.publicState;
    },

    unregister(slotKey: string): void {
      const existing = slots.get(slotKey);
      if (!existing) return;
      const wasLive = existing.lifecycle === "live";
      slots.delete(slotKey);
      slotListeners.delete(slotKey);
      if (wasLive) unloadCount += 1;
      const changed = new Set<string>();
      reconcile(changed);
      flushChanges(changed);
      if (changed.size === 0) notifyGlobal();
    },

    setVisible(slotKey: string, visible: boolean): void {
      const slot = slots.get(slotKey);
      if (!slot || slot.visible === visible) return;
      slot.visible = visible;
      if (visible) slot.lastUsedSeq = ++useSeq;
      const changed = new Set<string>();
      if (refreshPublicState(slot)) changed.add(slotKey);
      reconcile(changed);
      flushChanges(changed);
    },

    setTabActive(tabId: string, active: boolean): void {
      if (isTabActive(tabId) === active) return;
      activeTabs.set(tabId, active);
      const changed = new Set<string>();
      for (const slot of slots.values()) {
        if (slot.tabId === tabId && refreshPublicState(slot)) {
          changed.add(slot.slotKey);
        }
      }
      reconcile(changed);
      flushChanges(changed);
    },

    setTabScrolling(tabId: string, scrolling: boolean): void {
      if (isTabScrolling(tabId) === scrolling) return;
      scrollingTabs.set(tabId, scrolling);
      const changed = new Set<string>();
      reconcile(changed);
      flushChanges(changed);
    },

    requestLoad(slotKey: string): void {
      const slot = slots.get(slotKey);
      if (!slot) return;
      slot.failedReadyTimeout = false;
      slot.visible = true;
      slot.priority = 1;
      slot.lastUsedSeq = ++useSeq;
      const changed = new Set<string>();
      reconcile(changed);
      flushChanges(changed);
    },

    markReady(slotKey: string): void {
      const slot = slots.get(slotKey);
      if (!slot || slot.lifecycle !== "live") return;
      slot.readyReceived = true;
      slot.failedReadyTimeout = false;
    },

    /**
     * Tears down a live embed that failed to call `ready()` within the failure bound,
     * frees its live slot, and pauses it until explicit user Retry (never auto-retries).
     */
    markReadyTimeout(slotKey: string): boolean {
      const slot = slots.get(slotKey);
      if (!slot || slot.lifecycle !== "live" || slot.readyReceived) return false;
      slot.lifecycle = "placeholder";
      slot.readyReceived = false;
      slot.failedReadyTimeout = true;
      slot.evictionReason = "ready_timeout";
      unloadCount += 1;
      readyTimeoutCount += 1;
      const changed = new Set<string>();
      if (refreshPublicState(slot)) changed.add(slotKey);
      reconcile(changed);
      flushChanges(changed);
      return true;
    },

    retryLoad(slotKey: string): void {
      const slot = slots.get(slotKey);
      if (!slot) return;
      slot.failedReadyTimeout = false;
      slot.visible = true;
      slot.priority = 1;
      slot.lastUsedSeq = ++useSeq;
      const changed = new Set<string>();
      reconcile(changed);
      flushChanges(changed);
    },

    touch(slotKey: string): void {
      const slot = slots.get(slotKey);
      if (!slot) return;
      slot.lastUsedSeq = ++useSeq;
    },

    /**
     * Accepts a one-time initial fit height from a mounted embed while scroll is idle.
     * Once accepted, the height is locked and remembered so unload/reload produces 0px delta.
     */
    acceptResize(slotKey: string, requestedHeightPx: number): boolean {
      const slot = slots.get(slotKey);
      if (!slot || slot.lifecycle !== "live" || !slot.visible) return false;
      if (slot.heightLocked || isTabScrolling(slot.tabId)) return false;
      const clamped = clampEmbedHeight(requestedHeightPx, slot.bounds.min, slot.bounds.max);
      slot.heightLocked = true;
      if (Math.abs(clamped - slot.reservedHeightPx) <= RESIZE_EPSILON_PX) {
        rememberHeight(slotKey, slot.reservedHeightPx);
        const changed = new Set<string>();
        if (refreshPublicState(slot)) changed.add(slotKey);
        flushChanges(changed);
        return false;
      }
      slot.reservedHeightPx = clamped;
      rememberHeight(slotKey, clamped);
      const changed = new Set<string>();
      if (refreshPublicState(slot)) changed.add(slotKey);
      flushChanges(changed);
      return true;
    },

    /**
     * Publishes a live status snapshot (`window.domios.embedState(...)`) with host-enforced
     * rate limiting (max ~1–2 Hz) and offscreen freeze. Height never changes on a tick.
     */
    publishSnapshot(
      slotKey: string,
      rawSnapshot: unknown,
      allowedOrigin: string | null,
    ): "accepted" | "throttled" | "frozen_offscreen" | "invalid" {
      const slot = slots.get(slotKey);
      if (!slot) return "invalid";
      if (slot.lifecycle !== "live" || !slot.visible || !isTabActive(slot.tabId)) {
        droppedOffscreenSnapshotCount += 1;
        return "frozen_offscreen";
      }
      const timestamp = now();
      if (slot.lastSnapshotAt !== null && timestamp - slot.lastSnapshotAt < slot.throttleMs) {
        throttledSnapshotCount += 1;
        return "throttled";
      }
      const clean = sanitizeEmbedSnapshot(rawSnapshot, allowedOrigin, timestamp);
      if (!clean) return "invalid";
      slot.snapshot = clean;
      slot.lastSnapshotAt = timestamp;
      acceptedSnapshotCount += 1;
      const changed = new Set<string>();
      if (refreshPublicState(slot)) changed.add(slotKey);
      flushChanges(changed);
      return "accepted";
    },

    getSlot(slotKey: string): EmbedSlotState | null {
      return slots.get(slotKey)?.publicState ?? null;
    },

    getRememberedHeight(slotKey: string): number | null {
      return rememberedHeights.get(slotKey) ?? null;
    },

    getLiveSlotKeys(): string[] {
      return liveSlots().map((slot) => slot.slotKey);
    },

    subscribeSlot(slotKey: string, listener: () => void): () => void {
      let set = slotListeners.get(slotKey);
      if (!set) {
        set = new Set();
        slotListeners.set(slotKey, set);
      }
      set.add(listener);
      return () => {
        const current = slotListeners.get(slotKey);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) slotListeners.delete(slotKey);
      };
    },

    subscribeGlobal(listener: () => void): () => void {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },

    getStats(): ChatEmbedManagerStats {
      return {
        maxLive,
        liveCount: liveSlots().length,
        registeredCount: slots.size,
        mountCount,
        unloadCount,
        evictionCount,
        readyTimeoutCount,
        acceptedSnapshotCount,
        throttledSnapshotCount,
        droppedOffscreenSnapshotCount,
        rememberedHeightCount: rememberedHeights.size,
      };
    },

    reset(): void {
      slots.clear();
      slotListeners.clear();
      globalListeners.clear();
      activeTabs.clear();
      scrollingTabs.clear();
      rememberedHeights.clear();
      useSeq = 0;
      mountCount = 0;
      unloadCount = 0;
      evictionCount = 0;
      readyTimeoutCount = 0;
      acceptedSnapshotCount = 0;
      throttledSnapshotCount = 0;
      droppedOffscreenSnapshotCount = 0;
    },
  };
}

export type ChatEmbedManager = ReturnType<typeof createChatEmbedManager>;

export const chatEmbedManager: ChatEmbedManager = createChatEmbedManager();

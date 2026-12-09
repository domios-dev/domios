/** Events that may arrive between app placement/mount and the surface subscribing. */
export const REPLAYED_APP_EVENTS = [
  "workspace-app-message",
  "workspace-app-inspect-request",
] as const;
export type ReplayedAppEvent = (typeof REPLAYED_APP_EVENTS)[number];

export function isReplayedAppEvent(event: string): event is ReplayedAppEvent {
  return (REPLAYED_APP_EVENTS as readonly string[]).includes(event);
}

export const DEFAULT_MAX_PENDING_PER_BUCKET = 32;
export const DEFAULT_MAX_PENDING_BUCKETS = 64;
export const DEFAULT_PENDING_MAX_AGE_MS = 30_000;

export interface BoundedAppEventReplayConfig {
  maxPerBucket?: number;
  maxBuckets?: number;
  maxAgeMs?: number;
}

interface BufferedEvent {
  payload: unknown;
  recordedAt: number;
}

function bucketKey(scopeKey: string, event: string): string {
  return `${scopeKey}\u0000${event}`;
}

/**
 * Pure bounded FIFO buffer for app events arriving before a surface subscribes.
 * Expiry is checked lazily on record/drain using an injected clock — no timers.
 */
export class BoundedAppEventReplay {
  private readonly maxPerBucket: number;
  private readonly maxBuckets: number;
  private readonly maxAgeMs: number;
  private readonly buckets = new Map<string, BufferedEvent[]>();

  constructor(config: BoundedAppEventReplayConfig = {}) {
    this.maxPerBucket = Math.max(1, config.maxPerBucket ?? DEFAULT_MAX_PENDING_PER_BUCKET);
    this.maxBuckets = Math.max(1, config.maxBuckets ?? DEFAULT_MAX_PENDING_BUCKETS);
    this.maxAgeMs = Math.max(0, config.maxAgeMs ?? DEFAULT_PENDING_MAX_AGE_MS);
  }

  private pruneExpired(items: BufferedEvent[], nowMs: number): BufferedEvent[] {
    if (this.maxAgeMs <= 0) return items;
    const cutoff = nowMs - this.maxAgeMs;
    let firstFresh = 0;
    while (firstFresh < items.length && items[firstFresh].recordedAt < cutoff) {
      firstFresh += 1;
    }
    return firstFresh > 0 ? items.slice(firstFresh) : items;
  }

  record(scopeKey: string, event: string, payload: unknown, nowMs: number): void {
    const key = bucketKey(scopeKey, event);
    const existing = this.buckets.get(key);
    let items = existing ? this.pruneExpired(existing, nowMs) : [];
    items.push({ payload, recordedAt: nowMs });
    if (items.length > this.maxPerBucket) {
      items = items.slice(items.length - this.maxPerBucket);
    }
    if (existing) this.buckets.delete(key);
    this.buckets.set(key, items);
    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  drain(scopeKey: string, event: string, nowMs: number): unknown[] {
    const key = bucketKey(scopeKey, event);
    const existing = this.buckets.get(key);
    if (!existing) return [];
    this.buckets.delete(key);
    return this.pruneExpired(existing, nowMs).map((item) => item.payload);
  }

  clearScope(scopeKey: string): void {
    const prefix = `${scopeKey}\u0000`;
    for (const key of Array.from(this.buckets.keys())) {
      if (key.startsWith(prefix)) this.buckets.delete(key);
    }
  }

  clear(): void {
    this.buckets.clear();
  }

  pendingCount(scopeKey?: string): number {
    let total = 0;
    const prefix = scopeKey === undefined ? null : `${scopeKey}\u0000`;
    for (const [key, items] of this.buckets.entries()) {
      if (prefix === null || key.startsWith(prefix)) total += items.length;
    }
    return total;
  }
}

/** Bounded FIFO push for messages arriving before an app iframe reports ready. */
export function pushBoundedQueue<T>(
  queue: T[],
  item: T,
  limit = DEFAULT_MAX_PENDING_PER_BUCKET,
): void {
  queue.push(item);
  if (queue.length > limit) {
    queue.splice(0, queue.length - limit);
  }
}

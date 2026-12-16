/** Shared character budget across chat-ui parse, parts, markdown-render, and Mermaid caches (~2.4 MB UTF-16 source/SVG). */
export const SHARED_CACHE_BUDGET_CHARS = 1_200_000;

export interface BudgetedCachePool {
  readonly name: string;
  /** Monotonic tick of the oldest entry in this pool, or Infinity when empty. */
  oldestTick(): number;
  /** Evict the single oldest entry in this pool and return chars freed (0 when empty). */
  evictOldest(): number;
  /** Current chars accounted to this pool. */
  chars(): number;
  /** Optional full clear for test isolation. */
  clear?(): void;
}

export interface SharedCacheBudget {
  readonly budgetChars: number;
  nextTick(): number;
  register(pool: BudgetedCachePool): () => void;
  charge(chars: number): void;
  release(chars: number): void;
  totalChars(): number;
  breakdown(): Record<string, number>;
  clearAll(): void;
}

export function createSharedCacheBudget(budgetChars = SHARED_CACHE_BUDGET_CHARS): SharedCacheBudget {
  const pools = new Set<BudgetedCachePool>();
  let total = 0;
  let tick = 0;

  const enforce = () => {
    while (total > budgetChars) {
      let victim: BudgetedCachePool | null = null;
      let oldest = Infinity;
      for (const pool of pools) {
        const candidate = pool.oldestTick();
        if (candidate < oldest) {
          oldest = candidate;
          victim = pool;
        }
      }
      if (!victim || !Number.isFinite(oldest)) break;
      const freed = victim.evictOldest();
      if (freed <= 0 && victim.oldestTick() === oldest) break;
    }
  };

  return {
    budgetChars,
    nextTick() {
      tick += 1;
      return tick;
    },
    register(pool) {
      pools.add(pool);
      return () => { pools.delete(pool); };
    },
    charge(chars) {
      if (chars <= 0) return;
      total += chars;
      enforce();
    },
    release(chars) {
      if (chars <= 0) return;
      total = Math.max(0, total - chars);
    },
    totalChars() {
      return total;
    },
    breakdown() {
      const out: Record<string, number> = {};
      for (const pool of pools) out[pool.name] = pool.chars();
      return out;
    },
    clearAll() {
      for (const pool of pools) pool.clear?.();
      total = 0;
    },
  };
}

export const sharedCacheBudget = createSharedCacheBudget();

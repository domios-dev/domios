import { createContext, createElement, useCallback, useContext, useState, type ReactNode } from "react";

export type RowUiPrimitive = boolean | string | number | null;

const ROW_UI_STORAGE_KEY = "codeterm.chatRowUiState.v1";
const ROW_UI_MEMORY_CAPACITY = 2048;
const ROW_UI_PERSIST_CAPACITY = 256;
const ROW_MEASUREMENT_CAPACITY = 4096;

function isRowUiPrimitive(value: unknown): value is RowUiPrimitive {
  return value === null
    || typeof value === "boolean"
    || typeof value === "string"
    || (typeof value === "number" && Number.isFinite(value));
}

export function decodeChatRowUiState(raw: string | null): Array<[string, RowUiPrimitive]> {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: Array<[string, RowUiPrimitive]> = [];
  for (const item of parsed) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [key, value] = item;
    if (typeof key === "string" && key.length > 0 && isRowUiPrimitive(value)) {
      entries.push([key, value]);
    }
  }
  return entries;
}

export function encodeChatRowUiState(
  entries: ReadonlyArray<readonly [string, RowUiPrimitive]>,
  limit = ROW_UI_PERSIST_CAPACITY,
): string {
  const slice = entries.length > limit ? entries.slice(entries.length - limit) : entries;
  return JSON.stringify(slice);
}

export interface RowUiPersistence {
  storage: Pick<Storage, "getItem" | "setItem">;
  key: string;
}

/** Bounded LRU store for per-row UI state (expanded/collapsed, disclosure tabs).
 *  Reads never serialize; storage writes happen only on explicit user state changes. */
export class ChatRowUiStateStore {
  private readonly values = new Map<string, RowUiPrimitive>();
  private hydrated = false;

  constructor(
    private readonly capacity = ROW_UI_MEMORY_CAPACITY,
    private readonly persistCapacity = ROW_UI_PERSIST_CAPACITY,
    private readonly persistence?: RowUiPersistence,
  ) {}

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!this.persistence) return;
    try {
      const entries = decodeChatRowUiState(this.persistence.storage.getItem(this.persistence.key));
      for (const [key, value] of entries) {
        this.values.delete(key);
        this.values.set(key, value);
      }
      this.trim();
    } catch {
      // Storage may be unavailable or denied; stay in-memory.
    }
  }

  read<T extends RowUiPrimitive>(key: string): T | undefined {
    this.ensureHydrated();
    if (!this.values.has(key)) return undefined;
    return this.values.get(key) as T;
  }

  write(key: string, value: RowUiPrimitive): void {
    this.ensureHydrated();
    this.values.delete(key);
    this.values.set(key, value);
    this.trim();
    this.persist();
  }

  delete(key: string): void {
    this.ensureHydrated();
    if (!this.values.delete(key)) return;
    this.persist();
  }

  clear(): void {
    this.hydrated = true;
    this.values.clear();
    this.persist();
  }

  size(): number {
    this.ensureHydrated();
    return this.values.size;
  }

  private trim(): void {
    while (this.values.size > this.capacity) {
      const oldest = this.values.keys().next().value;
      if (oldest == null) break;
      this.values.delete(oldest);
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    try {
      this.persistence.storage.setItem(
        this.persistence.key,
        encodeChatRowUiState([...this.values], this.persistCapacity),
      );
    } catch {
      // Ignore quota/private-mode errors; in-memory state stays intact.
    }
  }
}

/** Bounded in-memory-only cache for measured layout booleans (overflowing/clipped) so remounted rows paint at final height on commit 1. */
export class ChatRowMeasurementCache {
  private readonly hints = new Map<string, boolean>();

  constructor(private readonly capacity = ROW_MEASUREMENT_CAPACITY) {}

  read(key: string): boolean | undefined {
    return this.hints.get(key);
  }

  write(key: string, value: boolean): void {
    this.hints.delete(key);
    this.hints.set(key, value);
    while (this.hints.size > this.capacity) {
      const oldest = this.hints.keys().next().value;
      if (oldest == null) break;
      this.hints.delete(oldest);
    }
  }

  clear(): void {
    this.hints.clear();
  }
}

function defaultSessionPersistence(): RowUiPersistence | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.sessionStorage ? { storage: window.sessionStorage, key: ROW_UI_STORAGE_KEY } : undefined;
  } catch {
    return undefined;
  }
}

const defaultRowUiStore = new ChatRowUiStateStore(
  ROW_UI_MEMORY_CAPACITY,
  ROW_UI_PERSIST_CAPACITY,
  defaultSessionPersistence(),
);
const defaultMeasurementCache = new ChatRowMeasurementCache(ROW_MEASUREMENT_CAPACITY);

export function resetChatRowUiState(): void {
  defaultRowUiStore.clear();
  defaultMeasurementCache.clear();
}

export function readChatRowUiValue<T extends RowUiPrimitive>(key: string): T | undefined {
  return defaultRowUiStore.read<T>(key);
}

export function writeChatRowUiValue(key: string, value: RowUiPrimitive): void {
  defaultRowUiStore.write(key, value);
}

export function readChatRowMeasurementHint(key: string): boolean | undefined {
  return defaultMeasurementCache.read(key);
}

export function writeChatRowMeasurementHint(key: string, value: boolean): void {
  defaultMeasurementCache.write(key, value);
}

const ChatRowUiScopeContext = createContext<string | null>(null);

export function ChatRowUiScopeProvider({ rowKey, children }: { rowKey: string | null; children: ReactNode }) {
  return createElement(ChatRowUiScopeContext.Provider, { value: rowKey }, children);
}

export function useChatRowUiScope(): string | null {
  return useContext(ChatRowUiScopeContext);
}

export function resolveChatRowUiKey(
  scope: string | null,
  slot: string | null | undefined,
  explicitKey?: string,
): string | null {
  if (explicitKey) return explicitKey;
  if (!scope || !slot) return null;
  return `${scope}\0${slot}`;
}

export function usePersistedRowUiState<T extends RowUiPrimitive>(
  slot: string | null | undefined,
  initialValue: T,
  explicitKey?: string,
): [T, (next: T | ((previous: T) => T)) => void] {
  const scope = useChatRowUiScope();
  const fullKey = resolveChatRowUiKey(scope, slot, explicitKey);
  const readInitial = (key: string | null): T => {
    if (key == null) return initialValue;
    const stored = defaultRowUiStore.read<T>(key);
    return stored !== undefined ? stored : initialValue;
  };
  const [entry, setEntry] = useState<{ key: string | null; value: T }>(() => ({
    key: fullKey,
    value: readInitial(fullKey),
  }));
  const currentValue = entry.key === fullKey ? entry.value : readInitial(fullKey);
  if (entry.key !== fullKey) {
    setEntry({ key: fullKey, value: currentValue });
  }
  const setValue = useCallback((next: T | ((previous: T) => T)) => {
    setEntry((previous) => {
      const base = previous.key === fullKey ? previous.value : readInitial(fullKey);
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(base) : next;
      if (previous.key === fullKey && Object.is(previous.value, resolved)) return previous;
      if (fullKey != null) defaultRowUiStore.write(fullKey, resolved);
      return { key: fullKey, value: resolved };
    });
  }, [fullKey, initialValue]);
  return [currentValue, setValue];
}

export function stableContentHash(text: string): string {
  let hash = 2166136261;
  const sample = text.length <= 256 ? text : `${text.slice(0, 128)}${text.length}${text.slice(-128)}`;
  for (let index = 0; index < sample.length; index += 1) {
    hash = Math.imul(hash ^ sample.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(36);
}

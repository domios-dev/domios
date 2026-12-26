import { DEV_BUILD } from "../devBuild";
import { createDraftStorage, type DraftStorage } from "./draftStorage";

export const REPEATED_DRAFT_FAILURE_THRESHOLD = 3;

interface PendingDraft {
  value: string | null;
  running?: Promise<void>;
  pending: boolean;
  revision: number;
}

export class DraftPersistence {
  readonly records = new Map<string, string>();
  private readonly writes = new Map<string, PendingDraft>();
  private readonly errors = new Map<string, Error>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly scopedListeners = new Map<string, Set<() => void>>();
  private readonly unsaved = new Map<string, { holds: number; edited: boolean }>();
  private loading?: Promise<void>;
  private loaded = false;
  private pruneRevision = 0;

  constructor(private readonly storage: DraftStorage) {}

  subscribe = (listener: () => void, scope?: string): (() => void) => {
    if (scope !== undefined) {
      let bucket = this.scopedListeners.get(scope);
      if (!bucket) {
        bucket = new Set();
        this.scopedListeners.set(scope, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket!.delete(listener);
        if (bucket!.size === 0) this.scopedListeners.delete(scope);
      };
    }
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  error(scope: string): Error | undefined { return this.errors.get(scope) ?? this.errors.get(""); }

  failureCount(scope: string): number { return this.consecutiveFailures.get(scope) ?? 0; }

  repeatedlyFailed(scope: string): boolean { return this.failureCount(scope) >= REPEATED_DRAFT_FAILURE_THRESHOLD; }

  private emit(scope?: string): void {
    for (const listener of this.listeners) listener();
    if (scope !== undefined) {
      const bucket = this.scopedListeners.get(scope);
      if (bucket) for (const listener of bucket) listener();
      return;
    }
    for (const bucket of this.scopedListeners.values()) {
      for (const listener of bucket) listener();
    }
  }

  initialize(): Promise<void> {
    this.loading ??= this.storage.read().then(records => {
      for (const [scope, value] of records) if (!this.records.has(scope)) this.records.set(scope, value);
      this.loaded = true;
      this.errors.delete("");
      this.emit();
    }).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.errors.set("", failure);
      if (DEV_BUILD) console.debug("[draft-persistence] Draft restore failed", failure);
      this.emit();
    });
    return this.loading;
  }

  edit(scope: string, value: string): void {
    if (this.records.get(scope) === value && !this.errors.has(scope)) return;
    this.records.set(scope, value);
    const unsaved = this.unsaved.get(scope);
    if (unsaved) unsaved.edited = value !== "";
    if (!unsaved?.edited) this.enqueue(scope, value);
    this.settle(scope);
    this.emit(scope);
  }

  /** Whether the next text of this draft must not be written anywhere. */
  staysInMemory(scope: string): boolean { return this.unsaved.has(scope); }

  /** True while this draft may contain a secret: its text then lives here only. */
  isUnsaved(scope: string): boolean { return this.unsaved.get(scope)?.edited === true; }

  /** Text typed from now on is not saved, until the release and until that text is gone. */
  keepInMemory(scope: string): () => void {
    const entry = this.unsaved.get(scope) ?? { holds: 0, edited: false };
    entry.holds += 1;
    this.unsaved.set(scope, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.holds -= 1;
      this.settle(scope);
    };
  }

  private settle(scope: string): void {
    const entry = this.unsaved.get(scope);
    if (entry && entry.holds === 0 && !entry.edited) this.unsaved.delete(scope);
  }

  private enqueue(scope: string, value: string | null): void {
    const write = this.writes.get(scope) ?? { value, pending: false, revision: 0 };
    write.value = value;
    write.pending = true;
    write.revision += 1;
    this.writes.set(scope, write);
    this.start(scope, write);
  }

  private start(scope: string, write: PendingDraft): void {
    if (write.running) return;
    let failedRevision: number | undefined;
    write.running = Promise.resolve().then(async () => {
      while (write.pending) {
        const value = write.value;
        const revision = write.revision;
        write.pending = false;
        try {
          await this.storage.write(scope, value);
          const hadError = this.errors.delete(scope);
          const hadFailures = this.consecutiveFailures.delete(scope);
          if (hadError || hadFailures) this.emit(scope);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          this.errors.set(scope, failure);
          const failures = (this.consecutiveFailures.get(scope) ?? 0) + 1;
          this.consecutiveFailures.set(scope, failures);
          if (DEV_BUILD) console.debug("[draft-persistence] Draft save failed", { scope, failures, error: failure });
          write.pending = true;
          failedRevision = revision;
          this.emit(scope);
          if (write.revision !== revision) continue;
          break;
        }
      }
    }).finally(() => {
      write.running = undefined;
      if (!write.pending) this.writes.delete(scope);
      else if (failedRevision !== write.revision) this.start(scope, write);
    });
  }

  async flush(): Promise<void> {
    await this.initialize();
    for (const [scope, write] of this.writes) this.start(scope, write);
    while ([...this.writes.values()].some(write => write.running)) {
      await Promise.all([...this.writes.values()].map(write => write.running));
    }
    if (this.errors.size) throw this.errors.values().next().value;
  }

  async prune(liveTabIds: ReadonlySet<string>): Promise<void> {
    const revision = ++this.pruneRevision;
    if (!liveTabIds.size) return;
    await this.initialize();
    if (!this.loaded || revision !== this.pruneRevision) return;
    for (const scope of this.records.keys()) {
      const match = /^(?:tab-session-chat(?:-capsules|-reply|-takeback)?|chat-view):(.+)$/.exec(scope);
      if (match && !liveTabIds.has(match[1])) {
        this.records.delete(scope);
        this.unsaved.delete(scope);
        this.enqueue(scope, null);
      }
    }
  }
}

export const composerDraftPersistence = new DraftPersistence(createDraftStorage());

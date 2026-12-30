import type { HostTranscriptChange, HostTranscriptPage, HostTranscriptRead, HostTranscriptPageResult } from "./hostTranscript";
import { beginHostAttach, beginHostBackfill, beginHostNewer, beginHostTarget, cancelHostBackfill, closeHostList, createHostList, failHostAttach, failHostList, focusHostList,
  receiveHostBackfill, receiveHostNewer, receiveHostTarget, receiveHostCatchup, receiveHostChange, receiveHostPage, type HostListState, type HostRowTarget } from "./hostTranscriptModel";

export interface HostTranscriptPort {
  subscribe(changed: (change: HostTranscriptChange) => void, signal: AbortSignal, recover: () => void): Promise<() => void>;
  page(signal: AbortSignal, known: { epoch: string; revision: number } | null): Promise<HostTranscriptRead>;
  backfill(before: number, epoch: string, signal: AbortSignal, beforeId?: string): Promise<HostTranscriptPage>;
  newer(afterId: string, epoch: string, signal: AbortSignal): Promise<HostTranscriptPage>;
  around(id: string, epoch: string, signal: AbortSignal): Promise<HostTranscriptPageResult>;
}

export class HostTranscriptUnavailableError extends Error {
  constructor(readonly reason: Extract<HostTranscriptPageResult, { kind: "unavailable" }>["reason"]) {
    super("Chat history is unavailable");
  }
}

export class HostTranscriptReader {
  private current = createHostList();
  private painted = this.current;
  private readonly listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly reads = new Set<AbortController>();
  private closed = false;
  private replacements = 0;

  constructor(private readonly port: HostTranscriptPort, picture?: HostListState) {
    if (picture?.epoch != null && picture.phase !== "closed") {
      this.current = { ...picture, generation: 0, phase: "empty", focus: null,
        buffered: [], backfills: new Map(), removals: new Map(), nextRequest: 0 };
      this.painted = this.current;
    }
  }

  snapshot = (): HostListState => this.painted;
  subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => { this.listeners.delete(changed); };
  };

  private publish(next: HostListState): void {
    if (next === this.current) return;
    this.current = next;
    if (next.rows === this.painted.rows && next.phase === this.painted.phase && next.epoch === this.painted.epoch
      && next.start === this.painted.start && next.end === this.painted.end && next.older === this.painted.older
      && next.afterId === this.painted.afterId
      && Boolean(next.backfills.size) === Boolean(this.painted.backfills.size)) return;
    this.painted = next;
    for (const listener of this.listeners) listener();
  }

  attach(): Promise<void> { this.replacements = 0; return this.startAttach(false); }

  private async replace(cut?: Pick<HostTranscriptChange, "epoch" | "revision">): Promise<void> {
    if (this.closed) return;
    if (this.replacements === 3) {
      this.controller?.abort(); this.unsubscribe?.(); this.unsubscribe = null;
      this.publish(failHostList(this.current));
      return;
    }
    this.replacements++;
    await this.startAttach(true, cut);
  }

  private async startAttach(full: boolean, cut?: Pick<HostTranscriptChange, "epoch" | "revision">): Promise<void> {
    if (this.closed) return;
    const known = !full && this.current.afterId == null && this.current.phase === "attached" && this.current.epoch != null
      ? { epoch: this.current.epoch, revision: this.current.revision } : null;
    this.controller?.abort();
    this.unsubscribe?.(); this.unsubscribe = null;
    for (const read of this.reads) read.abort();
    this.reads.clear();
    const controller = new AbortController(); this.controller = controller;
    this.publish(beginHostAttach(this.current));
    const generation = this.current.generation;
    const unknownEpochs = new Map<string, number>();
    if (cut) unknownEpochs.set(cut.epoch, cut.revision);
    let unknownOverflow = false;
    let invalidated = false;
    let pageRequested = false;
    try {
      const unsubscribe = await this.port.subscribe(change => {
        if (controller.signal.aborted || this.closed) return;
        const previous = this.current;
        if (previous.phase === "attaching") {
          if (unknownEpochs.size === 8 && !unknownEpochs.has(change.epoch)) unknownOverflow = true;
          else unknownEpochs.set(change.epoch, Math.max(unknownEpochs.get(change.epoch) ?? -1, change.revision));
        }
        if (previous.epoch != null && previous.epoch !== change.epoch) {
          if (previous.phase === "attached") void this.replace(change);
          return;
        }
        const next = receiveHostChange(previous, change);
        this.publish(next);
        if (next !== previous && next.phase === "resync") void this.replace(change);
      }, controller.signal, () => {
        if (controller.signal.aborted || this.closed) return;
        if (this.current.phase === "attaching" && pageRequested) invalidated = true;
        else if (this.current.phase === "attached") void this.replace();
      });
      if (controller.signal.aborted || this.closed) { unsubscribe(); return; }
      this.unsubscribe = unsubscribe;
      pageRequested = true;
      const read = await this.port.page(controller.signal, known);
      if (!controller.signal.aborted && !this.closed) {
        if (read.kind === "changes" && known == null) { await this.replace(); return; }
        const next = read.kind === "page" ? receiveHostPage(this.current, generation, read.page)
          : receiveHostCatchup(this.current, generation, read.epoch, read.revision, read.changes);
        if (next.phase === "attached" && (invalidated || unknownOverflow || [...unknownEpochs].some(([epoch, revision]) =>
          epoch !== next.epoch || revision > next.revision))) { await this.replace(); return; }
        if (next.phase === "attached") this.replacements = 0;
        this.publish(next);
        if (next.phase === "resync") await this.replace();
      }
    } catch {
      if (!controller.signal.aborted && !this.closed) {
        controller.abort(); this.unsubscribe?.(); this.unsubscribe = null;
        this.publish(failHostAttach(this.current, generation));
      }
    }
  }

  older(): Promise<void> { return this.history("older"); }
  newer(): Promise<void> { return this.history("newer"); }

  async locate(target: HostRowTarget, signal?: AbortSignal): Promise<"found" | Extract<HostTranscriptPageResult, { kind: "unavailable" }>["reason"]> {
    signal?.throwIfAborted();
    if (this.closed || this.current.epoch !== target.epoch) return "epoch_changed";
    if (this.current.phase !== "attached") return "history_unavailable";
    if (this.current.index.has(target.id)) return "found";
    for (const read of this.reads) read.abort();
    this.reads.clear();
    const { state, token } = beginHostTarget(this.current, target);
    if (!token) return "not_found";
    this.publish(state);
    const controller = new AbortController(); this.reads.add(controller);
    const abort = () => {
      controller.abort(signal?.reason);
      if (!this.closed) this.publish(cancelHostBackfill(this.current, token));
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      controller.signal.throwIfAborted();
      const result = await this.port.around(target.id, target.epoch, controller.signal);
      if (controller.signal.aborted || this.closed || this.current.generation !== token.generation) return "epoch_changed";
      if (result.kind === "unavailable") {
        this.publish(cancelHostBackfill(this.current, token));
        if (result.reason === "epoch_changed") await this.replace();
        return result.reason;
      }
      const next = receiveHostTarget(this.current, token, result.page);
      this.publish(next);
      if (next.phase === "resync") await this.replace();
      return this.current.epoch === target.epoch && this.current.index.has(target.id) ? "found" : "not_found";
    } catch (error) {
      if (!this.closed) this.publish(cancelHostBackfill(this.current, token));
      throw error;
    } finally { signal?.removeEventListener("abort", abort); this.reads.delete(controller); }
  }

  private async history(direction: "older" | "newer"): Promise<void> {
    if (this.closed) return;
    const { state, token } = direction === "older" ? beginHostBackfill(this.current) : beginHostNewer(this.current);
    this.publish(state);
    if (!token) return;
    const controller = new AbortController(); this.reads.add(controller);
    try {
      const page = direction === "older" ? await this.port.backfill(token.before, token.epoch, controller.signal, token.beforeId)
        : await this.port.newer(token.afterId!, token.epoch, controller.signal);
      if (!controller.signal.aborted && !this.closed) {
        const next = direction === "older" ? receiveHostBackfill(this.current, token, page) : receiveHostNewer(this.current, token, page);
        this.publish(next);
        if (next.phase === "resync") await this.replace();
      }
    } catch (error) {
      if (!controller.signal.aborted && !this.closed) {
        this.publish(cancelHostBackfill(this.current, token));
        if (error instanceof HostTranscriptUnavailableError) {
          if (error.reason === "epoch_changed" || error.reason === "not_found") await this.replace();
          else if (direction === "older") this.publish({ ...this.current, older: "lost" });
        } else throw error;
      }
    } finally { this.reads.delete(controller); }
  }

  async focus(first: string, last: string, following: boolean): Promise<void> {
    if (this.closed || this.current.phase !== "attached") return;
    this.publish(focusHostList(this.current, first, last, following));
    if (following && this.current.afterId != null) await this.tail();
  }

  tail(): Promise<void> {
    this.replacements = 0;
    this.publish({ ...this.current, focus: null });
    return this.startAttach(true);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller?.abort();
    this.unsubscribe?.(); this.unsubscribe = null;
    for (const read of this.reads) read.abort();
    this.reads.clear();
    this.publish(closeHostList(this.current));
    this.listeners.clear();
  }
}

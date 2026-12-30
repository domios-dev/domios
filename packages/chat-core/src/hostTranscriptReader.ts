import type { HostTranscriptChange, HostTranscriptPage } from "./hostTranscript";
import { beginHostAttach, beginHostBackfill, cancelHostBackfill, closeHostList, createHostList, failHostAttach, failHostList, focusHostList,
  receiveHostBackfill, receiveHostCatchup, receiveHostChange, receiveHostPage, type HostListState } from "./hostTranscriptModel";

export type HostTranscriptRead = { kind: "page"; page: HostTranscriptPage }
  | { kind: "changes"; epoch: string; revision: number; changes: HostTranscriptChange[] };

export interface HostTranscriptPort {
  subscribe(changed: (change: HostTranscriptChange) => void, signal: AbortSignal): Promise<() => void>;
  page(signal: AbortSignal, known: { epoch: string; revision: number } | null): Promise<HostTranscriptRead>;
  backfill(before: number, epoch: string, signal: AbortSignal, beforeId?: string): Promise<HostTranscriptPage>;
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

  constructor(private readonly port: HostTranscriptPort) {}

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
      && Boolean(next.backfills.size) === Boolean(this.painted.backfills.size)) return;
    this.painted = next;
    for (const listener of this.listeners) listener();
  }

  attach(): Promise<void> { this.replacements = 0; return this.startAttach(false); }

  private async replace(): Promise<void> {
    if (this.closed) return;
    if (this.replacements === 3) {
      this.controller?.abort(); this.unsubscribe?.(); this.unsubscribe = null;
      this.publish(failHostList(this.current));
      return;
    }
    this.replacements++;
    await this.startAttach(true);
  }

  private async startAttach(full: boolean): Promise<void> {
    if (this.closed) return;
    const known = !full && this.current.phase === "attached" && this.current.epoch != null
      ? { epoch: this.current.epoch, revision: this.current.revision } : null;
    this.controller?.abort();
    this.unsubscribe?.(); this.unsubscribe = null;
    for (const read of this.reads) read.abort();
    this.reads.clear();
    const controller = new AbortController(); this.controller = controller;
    this.publish(beginHostAttach(this.current));
    const generation = this.current.generation;
    try {
      const unsubscribe = await this.port.subscribe(change => {
        if (controller.signal.aborted || this.closed) return;
        const previous = this.current;
        const next = receiveHostChange(previous, change);
        this.publish(next);
        if (next !== previous && next.phase === "resync") void this.replace();
      }, controller.signal);
      if (controller.signal.aborted || this.closed) { unsubscribe(); return; }
      this.unsubscribe = unsubscribe;
      const read = await this.port.page(controller.signal, known);
      if (!controller.signal.aborted && !this.closed) {
        const next = read.kind === "page" ? receiveHostPage(this.current, generation, read.page)
          : receiveHostCatchup(this.current, generation, read.epoch, read.revision, read.changes);
        if (next.phase === "attached") this.replacements = 0;
        this.publish(next);
        if (next.phase === "resync") await this.replace();
      }
    } catch {
      if (!controller.signal.aborted && !this.closed) this.publish(failHostAttach(this.current, generation));
    }
  }

  async older(): Promise<void> {
    if (this.closed) return;
    const { state, token } = beginHostBackfill(this.current);
    this.publish(state);
    if (!token) return;
    const controller = new AbortController(); this.reads.add(controller);
    try {
      const page = await this.port.backfill(token.before, token.epoch, controller.signal, token.beforeId);
      if (!controller.signal.aborted && !this.closed) {
        const next = receiveHostBackfill(this.current, token, page);
        this.publish(next);
        if (next.phase === "resync") await this.replace();
      }
    } catch {
      if (!this.closed) this.publish(cancelHostBackfill(this.current, token));
    } finally { this.reads.delete(controller); }
  }

  focus(first: string, last: string, following: boolean): void {
    if (!this.closed) this.publish(focusHostList(this.current, first, last, following));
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

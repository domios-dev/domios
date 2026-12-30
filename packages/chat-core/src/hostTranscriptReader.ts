import type { HostTranscriptChange, HostTranscriptPage } from "./hostTranscript";
import { beginHostAttach, beginHostBackfill, cancelHostBackfill, closeHostList, createHostList, failHostAttach,
  receiveHostBackfill, receiveHostChange, receiveHostPage, type HostListState } from "./hostTranscriptModel";

export interface HostTranscriptPort {
  subscribe(changed: (change: HostTranscriptChange) => void, signal: AbortSignal): Promise<() => void>;
  page(signal: AbortSignal): Promise<HostTranscriptPage>;
  backfill(before: number, epoch: string, signal: AbortSignal): Promise<HostTranscriptPage>;
}

export class HostTranscriptReader {
  private current = createHostList();
  private readonly listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly reads = new Set<AbortController>();
  private closed = false;

  constructor(private readonly port: HostTranscriptPort) {}

  snapshot = (): HostListState => this.current;
  subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => { this.listeners.delete(changed); };
  };

  private publish(next: HostListState): void {
    if (next === this.current) return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }

  async attach(): Promise<void> {
    if (this.closed) return;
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
        if (next !== previous && next.phase === "resync") void this.attach();
      }, controller.signal);
      if (controller.signal.aborted || this.closed) { unsubscribe(); return; }
      this.unsubscribe = unsubscribe;
      const page = await this.port.page(controller.signal);
      if (!controller.signal.aborted && !this.closed) this.publish(receiveHostPage(this.current, generation, page));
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
      const page = await this.port.backfill(token.before, token.epoch, controller.signal);
      if (!controller.signal.aborted && !this.closed) {
        const next = receiveHostBackfill(this.current, token, page);
        this.publish(next);
        if (next.phase === "resync") await this.attach();
      }
    } catch {
      if (!this.closed) this.publish(cancelHostBackfill(this.current, token));
    } finally { this.reads.delete(controller); }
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

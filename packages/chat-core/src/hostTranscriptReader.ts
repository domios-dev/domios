import type { HostTranscriptChange, HostTranscriptPage, HostTranscriptRead, HostTranscriptPageResult, HostTranscriptRow } from "./hostTranscript";
import { isHostSourceUnavailable } from "./hostTranscript";
import { beginHostAttach, beginHostBackfill, beginHostNewer, beginHostTarget, cancelHostBackfill, closeHostList, createHostList, detachHostList, failHostList, focusHostList,
  receiveHostBackfill, receiveHostNewer, receiveHostTarget, receiveHostCatchup, receiveHostChange, receiveHostPage, receiveHostPending,
  hostPageNeedsRefresh, type HostFocusOptions, type HostListFailure, type HostListState, type HostRowTarget } from "./hostTranscriptModel";

/** Pending is explicit command metadata carried beside its mandatory transcript envelope. */
export type HostTranscriptReadOutcome = HostTranscriptRead & { pending?: boolean };

/** Optional frame-level notification coalescer supplied by the host UI; chat-core stays DOM-free. */
export interface HostTranscriptNotifier {
  enqueue(deliver: () => void): void;
  /** Guaranteed next-frame delivery that bypasses prose cooldown and typing yield. */
  enqueueNextFrame?(deliver: () => void): void;
  immediate(deliver: () => void): void;
  flush(): void;
  dispose(): void;
}

/** Only pure assistant/thinking prose deltas — plus an optional single-frame deferral for a new
 *  unmatched user row while a tab receipt stands below — may be paced; all other changes flush immediately. */
function isPaceableStreamRow(row: HostTranscriptRow): boolean {
  if (row.type !== "assistant" && row.type !== "thinking") return false;
  if (
    row.interactive?.length
    || row.segments?.length
    || row.attachments?.length
    || row.imageData
    || row.toolId
    || row.toolName
    || row.toolError
    || row.toolStatus
    || row.timelineMarker
    || row.sessionIntent
    || row.systemSubtype
    || row.inboundKind
    || row.tagName
    || row.content.includes("<ds-choice")
  ) return false;
  const extra = row as Record<string, unknown>;
  return !extra.contextCompaction && extra.level !== "error" && !extra.isCompactSummary;
}

type PublishMode = "immediate" | "prose" | "nextFrame";

function classifyChange(
  change: HostTranscriptChange,
  previous: HostListState,
  next: HostListState,
  deferUnmatchedInput?: (row: HostTranscriptRow, previous: HostListState) => boolean,
): PublishMode {
  if (change.removals.length > 0) return "immediate";
  if (change.upserts.length === 0 && change.appends.length === 0) return "immediate";
  let mode: PublishMode = "prose";
  for (const row of change.upserts) {
    if (isPaceableStreamRow(row)) continue;
    if (row.type === "user" && !previous.index.has(row.id) && deferUnmatchedInput?.(row, previous) === true) {
      mode = "nextFrame";
      continue;
    }
    return "immediate";
  }
  for (const append of change.appends) {
    const index = next.index.get(append.id);
    if (index == null || !isPaceableStreamRow(next.rows[index])) return "immediate";
  }
  return mode;
}

export type HostAttachReason = "manual" | "open" | "retry" | "activation" | "failed-live-change" | "carrier-resume"
  | "failed-recovery" | "unowned-recovery" | "attach-invalidated" | "carrier-change" | "loss"
  | "pending-recovery" | "pending-change" | "epoch-change" | "live-gap" | "invalidated-reply"
  | "changes-without-cut" | "pending-nonpage" | "uncovered-signal" | "signal-overflow" | "read-resync"
  | "interrupted-read" | "page-resync" | "tail";
export interface HostAttachDiagnostic {
  phase: "request" | "reply" | "aborted" | "error";
  reason: HostAttachReason;
  generation: number;
  knownCut: boolean;
  replyKind: HostTranscriptReadOutcome["kind"] | null;
  pending: boolean;
  epoch: string | null;
  revision: number | null;
  rowCount: number | null;
}

export interface HostTranscriptPort {
  observeAttach?: (event: HostAttachDiagnostic) => void;
  subscribe(changed: (change: HostTranscriptChange) => void, signal: AbortSignal, recover: (loss?: boolean, carrier?: string) => void): Promise<() => void>;
  page(signal: AbortSignal, known: { epoch: string; revision: number } | null): Promise<HostTranscriptReadOutcome>;
  isInterruptedRead?: (error: unknown) => boolean;
  isCarrierInterruptedRead?: (error: unknown) => boolean;
  onReadFailure?: (error: unknown) => void;
  onReadSuccess?: () => void;
  backfill(before: number, epoch: string, signal: AbortSignal, beforeId?: string): Promise<HostTranscriptPage>;
  newer(afterId: string, epoch: string, signal: AbortSignal): Promise<HostTranscriptPage>;
  around(id: string, epoch: string, signal: AbortSignal): Promise<HostTranscriptPageResult>;
}

export class HostTranscriptUnavailableError extends Error {
  constructor(readonly reason: Extract<HostTranscriptPageResult, { kind: "unavailable" }>["reason"], readonly detail?: string | null) {
    super(detail || "Chat history is unavailable");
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
  private interruptedRetried = false;
  private liveRecoveryUsed = false;
  private replacing: symbol | null = null;
  private parkedCut: { epoch: string; revision: number } | null = null;
  private interruptedCut: { epoch: string; revision: number } | null = null;
  private recovery: ((loss?: boolean, carrier?: string) => void) | null = null;
  private carrier: string | null = null;
  private pendingPage: HostTranscriptPage | null = null;
  private ownerEpoch: string | null = null;
  private retiredEpochs = new Set<string>();
  private unavailableNewer: { epoch: string; id: string } | null = null;
  private readonly trustedResume: boolean;
  private readonly notifier: HostTranscriptNotifier | undefined;
  private readonly onUpdate: ((state: HostListState) => void) | undefined;
  private readonly deferUnmatchedInput: ((row: HostTranscriptRow, previous: HostListState) => boolean) | undefined;

  constructor(
    private readonly port: HostTranscriptPort,
    picture?: HostListState,
    options?: {
      trustedResume?: boolean;
      notifier?: HostTranscriptNotifier;
      onUpdate?: (state: HostListState) => void;
      deferUnmatchedInput?: (row: HostTranscriptRow, previous: HostListState) => boolean;
    },
  ) {
    this.trustedResume = options?.trustedResume === true;
    this.notifier = options?.notifier;
    this.onUpdate = options?.onUpdate;
    this.deferUnmatchedInput = options?.deferUnmatchedInput;
    if (picture?.epoch != null && picture.phase !== "closed") {
      this.current = { ...picture, generation: 0, phase: "empty", failure: null, focus: null, detached: false,
        buffered: [], backfills: new Map(), removals: new Map(), skippedChanges: new Map(), skippedOverflow: -1, nextRequest: 0 };
      this.painted = this.current;
      this.ownerEpoch = picture.epoch;
    }
  }

  snapshot = (): HostListState => this.painted;
  latest = (): HostListState => this.current;
  subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => { this.listeners.delete(changed); };
  };
  flush = (): void => {
    if (this.closed) return;
    if (this.notifier) this.notifier.flush();
    else this.deliver();
  };

  private samePainted(next: HostListState): boolean {
    return next.rows === this.painted.rows && next.phase === this.painted.phase && next.epoch === this.painted.epoch
      && next.start === this.painted.start && next.end === this.painted.end && next.older === this.painted.older
      && next.afterId === this.painted.afterId && next.failure === this.painted.failure
      && Boolean(next.backfills.size) === Boolean(this.painted.backfills.size);
  }

  private deliver = (): void => {
    const next = this.current;
    if (this.samePainted(next)) return;
    this.painted = next;
    for (const listener of this.listeners) listener();
  };

  private publish(next: HostListState, mode: PublishMode = "immediate"): void {
    if (next === this.current) return;
    this.current = next;
    this.onUpdate?.(next);
    if (this.samePainted(next)) return;
    if (mode === "prose" && this.notifier) this.notifier.enqueue(this.deliver);
    else if (mode === "nextFrame" && this.notifier) (this.notifier.enqueueNextFrame ?? this.notifier.enqueue)(this.deliver);
    else if (this.notifier) this.notifier.immediate(this.deliver);
    else this.deliver();
  }

  attach(reason: HostAttachReason = "manual"): Promise<void> {
    this.replacing = null;
    const cut = this.parkedCut ?? undefined;
    this.parkedCut = null; this.interruptedCut = null;
    this.replacements = 0; this.interruptedRetried = false; this.liveRecoveryUsed = false;
    return this.startAttach(false, cut, reason);
  }

  recoverChange(change: HostTranscriptChange): void {
    if (this.closed || this.retiredEpochs.has(change.epoch) || this.current.phase !== "failed" || this.liveRecoveryUsed) return;
    this.liveRecoveryUsed = true;
    void this.startAttach(false, undefined, "failed-live-change");
    this.publish(receiveHostChange(this.current, change));
  }
  refresh(loss = true, carrier?: string): void {
    if (this.closed) return;
    if (this.parkedCut) {
      const cut = this.parkedCut; this.parkedCut = null;
      void this.startAttach(false, cut, "carrier-resume");
    } else if (this.current.phase === "failed") void this.replace(false, "failed-recovery");
    else if (this.recovery) this.recovery(loss, carrier);
    else void this.attach("unowned-recovery");
  }

  private fail(failure: HostListFailure | null): void {
    if (this.closed) return;
    this.controller?.abort(); this.unsubscribe?.(); this.unsubscribe = null;
    for (const read of this.reads) read.abort();
    this.reads.clear();
    this.publish(failHostList(this.current, failure));
  }

  private ownEpoch(epoch: string): void {
    if (this.ownerEpoch && this.ownerEpoch !== epoch) this.retiredEpochs.add(this.ownerEpoch);
    this.ownerEpoch = epoch;
    while (this.retiredEpochs.size > 8) this.retiredEpochs.delete(this.retiredEpochs.values().next().value!);
  }

  private async replace(full = true, reason: HostAttachReason = "page-resync"): Promise<void> {
    if (this.closed) return;
    if (this.replacements === 3) {
      this.fail(this.current.failure);
      return;
    }
    this.replacements++;
    const operation = Symbol(); this.replacing = operation;
    try { await this.startAttach(full, undefined, reason); }
    finally { if (this.replacing === operation) this.replacing = null; }
  }

  private async startAttach(full: boolean, retainedCut?: { epoch: string; revision: number } | null, reason: HostAttachReason = "manual"): Promise<void> {
    if (this.closed) return;
    const known = retainedCut !== undefined ? retainedCut : !full && this.current.epoch != null
      && (this.current.phase === "attached"
        || this.current.phase === "failed" && this.current.failure?.reason == null
        || this.current.phase === "empty" && this.trustedResume && this.current.rows.length > 0)
      ? { epoch: this.current.epoch, revision: this.current.revision } : null;
    this.controller?.abort();
    this.unsubscribe?.(); this.unsubscribe = null;
    for (const read of this.reads) read.abort();
    this.reads.clear();
    const controller = new AbortController(); this.controller = controller;
    this.publish(beginHostAttach(this.current));
    const generation = this.current.generation;
    const observe = (phase: HostAttachDiagnostic["phase"], read?: HostTranscriptReadOutcome) => {
      if (!this.port.observeAttach) return;
      const cut = read?.kind === "page" ? read.page : read?.kind === "changes" ? read : null;
      try {
        this.port.observeAttach({ phase, reason, generation, knownCut: known != null, replyKind: read?.kind ?? null,
          pending: read?.pending === true, epoch: cut?.epoch ?? null, revision: cut?.revision ?? null,
          rowCount: read?.kind === "page" ? read.page.rows.length : null });
      } catch { /* Diagnostics cannot participate in attachment or recovery policy. */ }
    };
    observe("request");
    const unknownEpochs = new Map<string, number>();
    let unknownOverflow = false;
    let invalidated = false;
    let pageRequested = false;
    const recover = (loss = true, carrier?: string) => {
      if (controller.signal.aborted || this.closed) return;
      const changedCarrier = carrier != null && this.carrier != null && carrier !== this.carrier;
      if (carrier != null) this.carrier = carrier;
      if (this.replacing && !changedCarrier) return;
      if (this.current.phase === "attaching") {
        if (pageRequested) { invalidated = true; if (this.current.rows.length > 0) void this.replace(true, "attach-invalidated"); }
      } else if (((loss || changedCarrier) && this.current.phase === "attached") || this.current.phase === "pending" || this.current.phase === "failed") void this.replace(loss, changedCarrier ? "carrier-change" : this.current.phase === "pending" ? "pending-recovery" : "loss");
    };
    this.recovery = recover;
    try {
      const unsubscribe = await this.port.subscribe(change => {
        if (controller.signal.aborted || this.closed || this.retiredEpochs.has(change.epoch)) return;
        const previous = this.current;
        if (previous.phase === "pending") {
          const page = this.pendingPage;
          if (page?.epoch === change.epoch) {
            if (change.revision <= page.revision) return;
            const base = beginHostAttach(createHostList());
            const retained = previous.epoch === page.epoch && previous.revision === page.revision;
            const source = retained ? { ...previous, phase: "attached" as const, buffered: [] }
              : receiveHostPage(base, base.generation, page);
            const next = receiveHostChange(source, change);
            if (next.phase === "attached") {
              this.replacing = null;
              this.pendingPage = null; this.replacements = 0; this.interruptedRetried = false;
              this.ownEpoch(next.epoch!);
              this.publish({ ...next, generation: previous.generation, attachIdentity: previous.attachIdentity });
              return;
            }
          }
          void this.replace(true, "pending-change"); return;
        }
        if (previous.phase === "failed") { this.recoverChange(change); return; }
        if (previous.phase === "attaching") {
          // A fresh owning-tab page supersedes epoch hints received before its read starts.
          if (pageRequested && !this.retiredEpochs.has(change.epoch)) {
            if (unknownEpochs.size === 8 && !unknownEpochs.has(change.epoch)) unknownOverflow = true;
            else unknownEpochs.set(change.epoch, Math.max(unknownEpochs.get(change.epoch) ?? -1, change.revision));
          }
        }
        if (previous.epoch != null && previous.epoch !== change.epoch) {
          if (previous.phase === "attached") void this.replace(true, "epoch-change");
          return;
        }
        const next = receiveHostChange(previous, change);
        const mode: PublishMode = previous.phase === "attached" && next.phase === "attached"
          && previous.epoch === next.epoch
          ? classifyChange(change, previous, next, this.deferUnmatchedInput)
          : "immediate";
        this.publish(next, mode);
        if (next !== previous && next.phase === "resync") void this.replace(true, "live-gap");
      }, controller.signal, recover);
      if (controller.signal.aborted || this.closed) { unsubscribe(); return; }
      this.unsubscribe = unsubscribe;
      pageRequested = true;
      const read = await this.port.page(controller.signal, known);
      observe("reply", read);
      if (!controller.signal.aborted && !this.closed) {
        if (read.kind === "unavailable") {
          if (invalidated || unknownOverflow || unknownEpochs.size > 0) { await this.replace(true, "invalidated-reply"); return; }
          this.fail({ reason: read.reason, detail: read.detail ?? null }); this.port.onReadSuccess?.(); return;
        }
        if (read.kind === "changes" && known == null) { await this.replace(true, "changes-without-cut"); return; }
        if (read.pending && read.kind !== "page") { await this.replace(true, "pending-nonpage"); return; }
        let next: HostListState;
        if (read.kind === "page" && !read.pending) {
          const anchor = !this.current.focus?.following
            && this.current.epoch != null
            && read.page.epoch === this.current.epoch
            ? this.current.focus?.first ?? null
            : null;
          if (anchor != null && !read.page.rows.some((row) => row.id === anchor)) {
            const tailSeq = read.page.rows.reduce((max, row) => Math.max(max, row.seq), -Infinity);
            const tailCut = {
              latestSeq: tailSeq === -Infinity ? null : tailSeq,
              latestRevision: read.page.revision,
            };
            const around = await this.port.around(anchor, read.page.epoch, controller.signal);
            if (controller.signal.aborted || this.closed) return;
            if (around.kind === "page" && around.page.epoch === read.page.epoch && around.page.rows.some((row) => row.id === anchor)) {
              next = receiveHostPage(this.current, generation, around.page, tailCut);
            } else if (around.kind === "unavailable" && isHostSourceUnavailable(around.reason)) {
              this.fail({ reason: around.reason, detail: around.detail ?? null }); this.port.onReadSuccess?.(); return;
            } else if (around.kind === "unavailable" && around.reason === "epoch_changed") {
              await this.replace(true, "epoch-change"); return;
            } else {
              next = receiveHostPage({ ...this.current, focus: null }, generation, read.page);
            }
          } else {
            next = receiveHostPage(this.current, generation, read.page);
          }
        } else {
          next = read.kind === "page"
            ? receiveHostPending(this.current, generation, read.page)
            : receiveHostCatchup(this.current, generation, read.epoch, read.revision, read.changes);
        }
        const covered = read.kind === "page" && read.pending ? read.page : next;
        const uncoveredSignal = [...unknownEpochs].some(([epoch, revision]) => {
          if (read.kind === "page" && read.pending) {
            // A private pending cut cannot vouch for a newer signal of the retained owner.
            return !(epoch === read.page.epoch && revision <= read.page.revision)
              && !(known != null && epoch === known.epoch && revision <= known.revision);
          }
          return epoch === covered.epoch ? revision > covered.revision : epoch !== this.ownerEpoch && !this.retiredEpochs.has(epoch);
        });
        if ((next.phase === "attached" || next.phase === "pending") && (invalidated || unknownOverflow || uncoveredSignal)) { await this.replace(true, invalidated ? "attach-invalidated" : unknownOverflow ? "signal-overflow" : "uncovered-signal"); return; }
        if (next.phase === "attached") {
          this.replacing = null;
          this.replacements = 0; this.interruptedRetried = false; this.liveRecoveryUsed = false;
          this.parkedCut = null; this.interruptedCut = null; this.pendingPage = null; this.ownEpoch(next.epoch!);
        }
        // An unbound pending cut is private readiness metadata, not a new authoritative owner.
        if (next.phase === "pending" && read.kind === "page") this.pendingPage = read.page;
        this.publish(next);
        if (next.phase === "attached" || next.phase === "pending") this.port.onReadSuccess?.();
        if (next.phase === "resync") await this.replace(true, "read-resync");
      }
    } catch (error) {
      observe(controller.signal.aborted ? "aborted" : "error");
      if (!controller.signal.aborted && !this.closed) {
        if (!this.interruptedRetried && this.port.isInterruptedRead?.(error)) {
          this.interruptedRetried = true;
          this.interruptedCut = known;
          await this.startAttach(this.current.afterId == null, this.current.afterId != null ? known : undefined, "interrupted-read");
          return;
        }
        const interruptedCut = known ?? this.interruptedCut;
        if (interruptedCut && this.current.rows.length > 0 && this.port.isCarrierInterruptedRead?.(error)) {
          controller.abort(); this.unsubscribe?.(); this.unsubscribe = null;
          this.parkedCut = interruptedCut;
          this.publish({ ...this.current, phase: "resync", failure: null });
          return;
        }
        let detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
        if (!detail) { try { detail = JSON.stringify(error) ?? String(error); } catch { detail = String(error); } }
        if (this.current.generation === generation) {
          this.fail({ reason: null, detail: detail.slice(0, 8192) }); this.port.onReadFailure?.(error);
        }
      }
    }
  }

  older(): Promise<void> { return this.history("older"); }
  newer(): Promise<void> { return this.history("newer"); }
  canReadNewer(): boolean {
    return this.current.phase === "attached" && this.current.afterId != null
      && !(this.unavailableNewer?.epoch === this.current.epoch && this.unavailableNewer.id === this.current.afterId);
  }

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
      let result = await this.port.around(target.id, target.epoch, controller.signal);
      if (!controller.signal.aborted && result.kind === "page" && hostPageNeedsRefresh(this.current, token, result.page)) {
        result = await this.port.around(target.id, target.epoch, controller.signal);
      }
      if (result.kind === "page" && hostPageNeedsRefresh(this.current, token, result.page)) {
        this.publish(cancelHostBackfill(this.current, token));
        return "history_unavailable";
      }
      if (controller.signal.aborted || this.closed || this.current.generation !== token.generation) return "epoch_changed";
      if (result.kind === "unavailable") {
        this.publish(cancelHostBackfill(this.current, token));
        if (isHostSourceUnavailable(result.reason)) {
          this.fail({ reason: result.reason, detail: result.detail ?? null });
          throw new HostTranscriptUnavailableError(result.reason, result.detail);
        }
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
    if (this.closed || direction === "newer" && !this.canReadNewer()) return;
    const { state, token } = direction === "older" ? beginHostBackfill(this.current) : beginHostNewer(this.current);
    this.publish(state);
    if (!token) return;
    const controller = new AbortController(); this.reads.add(controller);
    try {
      const readPage = () => direction === "older" ? this.port.backfill(token.before, token.epoch, controller.signal, token.beforeId)
        : this.port.newer(token.afterId!, token.epoch, controller.signal);
      let page = await readPage();
      if (!controller.signal.aborted && hostPageNeedsRefresh(this.current, token, page)) page = await readPage();
      if (hostPageNeedsRefresh(this.current, token, page)) {
        this.publish(cancelHostBackfill(this.current, token));
        return;
      }
      if (!controller.signal.aborted && !this.closed) {
        const next = direction === "older" ? receiveHostBackfill(this.current, token, page) : receiveHostNewer(this.current, token, page);
        this.publish(next);
        if (next.phase === "resync") await this.replace();
      }
    } catch (error) {
      if (!controller.signal.aborted && !this.closed) {
        this.publish(cancelHostBackfill(this.current, token));
        if (error instanceof HostTranscriptUnavailableError) {
          if (isHostSourceUnavailable(error.reason)) this.fail({ reason: error.reason, detail: error.detail ?? null });
          else if (error.reason === "epoch_changed" || error.reason === "not_found") await this.replace();
          else if (direction === "newer") this.unavailableNewer = { epoch: token.epoch, id: token.afterId! };
        } else throw error;
      }
    } finally { this.reads.delete(controller); }
  }

  detach(): void {
    if (this.closed || this.current.phase !== "attached") return;
    this.publish(detachHostList(this.current));
  }

  async focus(first: string, last: string, following: boolean, options?: HostFocusOptions): Promise<void> {
    if (this.closed || this.current.phase !== "attached") return;
    this.publish(focusHostList(this.current, first, last, following, options));
    if (following && this.current.afterId != null) await this.tail();
  }

  tail(): Promise<void> {
    this.replacements = 0;
    this.publish({ ...this.current, focus: null, detached: false });
    return this.startAttach(true, undefined, "tail");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller?.abort();
    this.unsubscribe?.(); this.unsubscribe = null;
    for (const read of this.reads) read.abort();
    this.reads.clear();
    this.notifier?.dispose();
    const closed = closeHostList(this.current);
    if (closed !== this.current) {
      this.current = closed;
      this.onUpdate?.(closed);
      this.deliver();
    }
    this.listeners.clear();
  }
}

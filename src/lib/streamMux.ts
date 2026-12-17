import { uid } from "./uid";
import { browserFetch, createTransportClient, MAX_SSE_FRAME_BYTES, SseCapacityError, streamClientId, TransportError, type TransportClient, type TransportOptions, type Unsubscribe } from "./transportClient";
import { bulkCreditDue, CARRIER_OPEN_TIMEOUT_MS, CARRIER_PROOF_MS, CARRIER_PROOF_QUEUE_MS, CREDIT_ATTEMPTS, decodeMuxFrame, isDirectDaemonPath, MUX_JSON_BODY, isMuxStreamPath, muxSessionRefused, normalizeMuxCarrier, toWebSocketOrigin, transitionCarrierLiveness, type CarrierLiveness, type CarrierLivenessEvent, type MuxCarrier, type MuxFrame, type MuxWebSocketFactory, type MuxWebSocketLike } from "./streamMuxModel";
import { createMuxReadCapacity, EMPTY_MUX_POSTS, initialMuxRequest, MUX_READ_CAPACITY, MUX_CAPACITY_WAIT, MUX_REQUEST_TIMEOUT, muxPostCancel, muxPostEnqueue, muxPostRemove, muxPostStart, muxPostTraffic, muxRequestAdmission, muxRequestOperation, muxRequestPolicy, muxRequestPriority, muxRequestWireLimit, requestWhenMuxCapacityAvailable, transitionMuxRequest, type MuxPostState, type MuxRequestInit, type MuxRequestPriority, type MuxRequestState, type MuxTraffic } from "./streamMuxRequestModel";
import { restRequestTimeoutMs } from "./restTimeoutPolicy";
import { RECONNECT_FIRST_MS, shouldResetReconnectBackoff } from "./webReconnectModel";
import { DEV_BUILD } from "./devBuild";
import { linkAbortSignals } from "./abortLink";
import { censusSynthesizedBody, recordFetchCensus } from "./fetchCensus";
import { settledFetch, type SettledResponse } from "./settledFetch";
import { eventReconnectDelay, isLocalEventStream, LOCAL_EVENT_RETRY_MS, nextEventReconnectBackoff } from "./webEventRecovery";

type FetchPort = NonNullable<TransportOptions["fetch"]>;
type Head = Extract<MuxFrame, { kind: "open" }>;
const SESSION_BUFFER = 4 * 1024 * 1024;
const REQUEST_BUFFER = 512 * 1024;
const STREAM_BUFFER = 2 * 1024 * 1024;
const CARRIER_PROBE = Symbol("mux-carrier-proof");
const CARRIER_PROBE_DISPATCH = Symbol("mux-carrier-proof-dispatch");
type CarrierProbeInit = MuxRequestInit & {
  [CARRIER_PROBE]?: true;
  [CARRIER_PROBE_DISPATCH]?: (session: string) => void;
};

function responseBufferLimit(head: Head, stream: boolean): number {
  const length = head.headers.find(([name]) => name.toLowerCase() === "content-length")?.[1];
  if (length == null || !/^\d+$/.test(length)) return stream ? STREAM_BUFFER : REQUEST_BUFFER;
  const bytes = Number(length);
  return Number.isSafeInteger(bytes) ? Math.min(SESSION_BUFFER, Math.max(REQUEST_BUFFER, bytes)) : REQUEST_BUFFER;
}

class MuxCapacityError extends SseCapacityError {
  constructor(scope: "frame" | "session" | "per-request", bytes: number, limit: number) {
    super(bytes);
    this.name = "MuxCapacityError";
    this.message = `Mux ${scope} buffer limit exceeded (${bytes} bytes; limit ${limit} bytes)`;
  }
}

export class OutcomeUnknown extends Error {
  constructor(public method: string, public path: string, cause?: string) {
    super("The daemon request may have completed; reconcile its status before sending again" + (cause ? ` (${cause})` : ""));
    this.name = "OutcomeUnknown";
  }
}
export class RetryableMuxError extends TransportError {
  readonly retryable = true;
  constructor(path: string, message: string, public readonly dispatched?: false) { super(0, path, message); this.name = "RetryableTransportError"; }
}

export class MuxAdmissionError extends RetryableMuxError {
  readonly dispatched = false;
  readonly code = "client_capacity";
  readonly [MUX_READ_CAPACITY]?: (signal?: AbortSignal) => Promise<void>;
  constructor(path: string, capacity?: (signal?: AbortSignal) => Promise<void>) {
    super(path, "client_capacity: Other requests are using the available connection capacity; this request was not sent.");
    this[MUX_READ_CAPACITY] = capacity;
  }
}

export class MuxDeadlineError extends RetryableMuxError {
  readonly dispatched = false;
  readonly code = "request_timeout";
  constructor(path: string) { super(path, "The request deadline expired before it could be sent."); }
}

interface MuxOutcome { error: unknown }

/** A JSON frame body: the frame parse discards its raw slice, so it is kept only as a value. */
interface MuxJsonBody {
  parsed: { value: unknown } | null;
  /** Set until a raw reader pulls the body's re-serialized bytes. */
  unread: boolean;
  /** The parsed body once the request settles; `null` at a chunked body's first chunk or on failure. */
  settled: Promise<{ value: unknown } | null>;
  settle: (found: { value: unknown } | null) => void;
}

function muxJsonBody(): MuxJsonBody {
  let settle: MuxJsonBody["settle"] = () => {};
  const settled = new Promise<{ value: unknown } | null>(resolve => { settle = resolve; });
  return { parsed: null, unread: false, settled, settle: found => settle(found) };
}

function serializedJsonBody(json: MuxJsonBody): Uint8Array {
  json.unread = false;
  return new TextEncoder().encode(JSON.stringify(json.parsed?.value));
}

// Body readers rethrow the typed carrier outcome; runtimes may wrap stream errors.
// It holds only the outcome and JSON cells, so a retained Response never pins its request entry.
// A JSON frame body reads as its parsed value; text()/arrayBuffer()/blob() see a re-serialization.
class MuxResponse extends Response {
  constructor(body: BodyInit | null, init: ResponseInit, private readonly outcome: MuxOutcome, private readonly markRead: () => void,
    private readonly jsonBody: MuxJsonBody) { super(body, init); }
  private typed<T>(read: Promise<T>): Promise<T> { this.markRead(); return read.catch((error: unknown) => { throw this.outcome.error ?? error; }); }
  /** Taking the parsed value consumes the body: it is cancelled, so its stream never stays open. */
  private takeParsed(): Promise<{ value: unknown } | null> {
    return this.jsonBody.settled.then(found => {
      if (found && this.body && !this.bodyUsed) this.body.cancel().catch(() => {});
      return found;
    });
  }
  [MUX_JSON_BODY](): Promise<{ value: unknown } | null> { this.markRead(); return this.takeParsed(); }
  override text(): Promise<string> { return this.typed(super.text()); }
  override json(): Promise<any> { return this.typed(this.takeParsed().then(found => found ? found.value : super.json())); }
  override arrayBuffer(): Promise<ArrayBuffer> { return this.typed(super.arrayBuffer()); }
  override blob(): Promise<Blob> { return this.typed(super.blob()); }
}

interface Pending {
  startedAt: number;
  operation: { method: string; path: string };
  id: string;
  outcome: MuxOutcome;
  path: string;
  method: string;
  init: MuxRequestInit;
  stream: boolean;
  traffic: MuxTraffic;
  postTraffic: MuxTraffic;
  priority: MuxRequestPriority;
  onDispatched?: (session: string) => void;
  state: MuxRequestState;
  session: string | null;
  acked: boolean;
  head: Head | null;
  resolved: boolean;
  ended: boolean;
  queue: Uint8Array[];
  /** The body's framing once its first frame arrived; a JSON frame is the whole body. */
  bodyKind: "chunk" | "json" | null;
  json: MuxJsonBody;
  buffered: number;
  bufferLimit: number;
  tracked: boolean;
  demand: boolean;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  aborter: AbortController;
  post: Promise<void> | null;
  detach: () => void;
  clearOpenTimer?: () => void;
  unlinkBody: () => void;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
}

export interface MuxDiagnostics {
  requests: number; streams: number; queued: number; bufferedBytes: number; carrier: CarrierLiveness; carrierKind: MuxCarrier; connected: boolean;
  waitingReads: number; waitingStreams: number;
  readHolders: Array<{ method: string; path: string; phase: MuxRequestState["phase"]; ageMs: number }>;
}
export interface StreamMux { fetch: FetchPort; close: () => void; wake: () => void; verify: () => Promise<boolean>; idle: () => Promise<void>; busy: () => boolean; diagnostics: () => MuxDiagnostics }

export interface StreamMuxOptions {
  carrier?: MuxCarrier;
  webSocket?: MuxWebSocketFactory;
}

export function createStreamMux(transport: () => TransportClient, fetcher: FetchPort, muxOptions: StreamMuxOptions = {}): StreamMux {
  const carrierKind: MuxCarrier = normalizeMuxCarrier(muxOptions.carrier);
  const makeWebSocket: MuxWebSocketFactory = muxOptions.webSocket ?? ((url) => new WebSocket(url));
  const pending = new Map<string, Pending>();
  let pendingReads = 0, pendingStreams = 0, pendingBulk = 0;
  const waiting = new Map<string, { resolve: (session: string) => void; reject: (error: unknown) => void }>();
  const posts = new Map<string, () => Promise<void>>();
  const readCapacity = createMuxReadCapacity();
  const visibleReadCapacity = createMuxReadCapacity();
  const streamCapacity = createMuxReadCapacity();
  let postState: MuxPostState = EMPTY_MUX_POSTS;
  let current: string | null = null;
  let live: string | null = null;
  let closeStream: Unsubscribe | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const local = isLocalEventStream(transport().origin(), false);
  const firstBackoff = local ? LOCAL_EVENT_RETRY_MS : RECONNECT_FIRST_MS;
  let backoff = firstBackoff;
  let buffered = 0;
  let closed = false;
  let liveness: CarrierLiveness = "trusted";
  let proof: ReturnType<typeof setTimeout> | undefined;
  let proofResult: { promise: Promise<boolean>; resolve: (alive: boolean) => void; aborter: AbortController; arm: () => void } | null = null;

  function diagnose(stage: string, detail: object = {}): void {
    if (DEV_BUILD) console.debug("[carrier-connection]", { at: Date.now(), stage, hidden: typeof document !== "undefined" && document.hidden, ...mux.diagnostics(), ...detail });
  }

  function kick(): void {
    const requests = [...pending.values()].filter(entry => !entry.stream && entry.state.phase !== "registered").length;
    const next = muxPostStart(postState, (id, selected) => {
      const entry = pending.get(id);
      if (!entry) return false;
      if (entry.stream) return true;
      const reserved = selected.filter(key => !pending.get(key)?.stream).length;
      return requests + reserved < muxRequestWireLimit(entry.priority);
    }); postState = next.state;
    for (const id of next.ids) {
      const post = posts.get(id); posts.delete(id);
      if (post) void post();
      else postState = muxPostRemove(postState, id);
    }
  }

  function releaseBuffer(entry: Pending): void {
    if (entry.tracked) buffered -= entry.buffered;
    entry.buffered = 0; entry.queue = [];
  }

  function cleanup(entry: Pending): void {
    entry.detach(); entry.unlinkBody();
    // A failed request's JSON body reads as its error, like a chunked body.
    if (entry.outcome.error !== undefined) { entry.json.parsed = null; entry.json.unread = false; }
    entry.json.settle(entry.json.parsed);
    if (entry.tracked) { buffered -= entry.buffered; entry.tracked = false; }
    if (pending.delete(entry.id)) {
      if (entry.stream) pendingStreams--;
      else { pendingReads--; if (entry.postTraffic === "bulk") pendingBulk--; }
    }
    posts.delete(entry.id);
    postState = muxPostCancel(postState, entry.id);
    const waiter = waiting.get(entry.id); waiting.delete(entry.id);
    waiter?.reject(entry.aborter.signal.reason ?? new Error("Mux request closed before dispatch"));
    if (!pending.size && !live && current) {
      const close = closeStream; current = null; closeStream = null; close?.();
    }
    // After the caller's drain, so an idle waiter sees complete bodies.
    queueMicrotask(() => {
      kick(); notifyIdle();
      if (!closed && muxRequestAdmission(false, "interactive", 0, pendingReads, 0, "visible")) visibleReadCapacity.released();
      if (!closed && muxRequestAdmission(false, "interactive", 0, pendingReads, 0, "normal")) readCapacity.released();
      if (!closed && muxRequestAdmission(true, "interactive", pendingStreams, 0, 0)) streamCapacity.released();
    });
  }

  const idleWaiters: Array<() => void> = [];
  function requestsInFlight(): boolean { return [...pending.values()].some(entry => !entry.stream); }
  function notifyIdle(): void { if (!requestsInFlight()) for (const waiter of idleWaiters.splice(0)) waiter(); }

  function failure(entry: Pending, error?: unknown): void {
    if (!pending.has(entry.id)) return;
    const step = transitionMuxRequest(entry.state, { type: "lost" });
    entry.state = step.state;
    const reason = error instanceof SseCapacityError && entry.stream ? error
      : error instanceof TransportError && muxSessionRefused(error.status) ? error
      : !entry.state.cancellable && entry.session !== null && step.action !== "not-dispatched" ? new OutcomeUnknown(entry.method, entry.path, error instanceof Error ? error.message : undefined)
      : new RetryableMuxError(entry.path, error instanceof Error ? error.message : "Mux connection lost");
    entry.outcome.error = reason;
    cleanup(entry); releaseBuffer(entry);
    entry.aborter.abort(reason);
    entry.reject(reason);
    try { entry.controller?.error(reason); } catch {}
  }

  // Control traffic is read to its end before anyone sees it; see settledFetch.
  async function control(path: string, init: RequestInit): Promise<SettledResponse> {
    const client = transport(), headers = new Headers(init.headers);
    const token = client.currentToken();
    if (!token) throw new Error("Daemon bearer token required");
    headers.set("Authorization", "Bearer " + token);
    headers.set("X-CodeTerm-Client-Id", streamClientId);
    return settledFetch(fetcher, client.origin() + path, { ...init, headers, credentials: "omit" });
  }

  function cancelRemote(entry: Pending): void {
    const owner = entry.session;
    if (!owner) return;
    void (entry.post ?? Promise.resolve()).then(async () => {
      if (closed) return;
      const aborter = new AbortController();
      const timer = setTimeout(() => aborter.abort(), 15_000);
      try {
        const path = entry.stream ? "/channels/" : "/requests/";
        await control("/api/stream-mux/" + owner + path + entry.id, { method: "DELETE", signal: aborter.signal });
      } finally { clearTimeout(timer); }
    }).catch(() => {});
  }

  function cancel(entry: Pending, reason: unknown): void {
    const previous = entry.state;
    const step = transitionMuxRequest(previous, { type: "cancel" });
    entry.state = step.state;
    if (step.action === "cancel-read" || step.action === "detach-mutation") cancelRemote(entry);
    const rejection = step.action === "detach-mutation" ? new OutcomeUnknown(entry.method, entry.path)
      : !previous.cancellable && previous.phase === "registered" && posts.has(entry.id) && reason instanceof DOMException && reason.name === "TimeoutError"
        ? new MuxAdmissionError(entry.path) : reason;
    entry.outcome.error = rejection;
    cleanup(entry); releaseBuffer(entry); entry.aborter.abort(reason);
    entry.reject(rejection);
    try { entry.controller?.error(rejection); } catch {}
    kick();
  }

  function drain(entry: Pending): void {
    if (!entry.acked || !entry.controller) return;
    if (entry.demand && !entry.queue.length && entry.json.unread) {
      const bytes = serializedJsonBody(entry.json);
      entry.queue.push(bytes); entry.buffered += bytes.byteLength;
      if (entry.tracked) buffered += bytes.byteLength;
    }
    if (entry.demand && entry.queue.length) {
      const bytes = entry.queue.shift()!;
      if (entry.tracked) buffered -= bytes.byteLength;
      entry.buffered -= bytes.byteLength;
      entry.demand = false; entry.controller.enqueue(bytes);
    }
    if (entry.ended && entry.queue.length === 0 && !entry.json.unread) {
      try { entry.controller.close(); } catch {}
    }
  }

  function deliverHead(entry: Pending): void {
    if (!entry.acked || !entry.head || entry.resolved) return;
    const census = censusSynthesizedBody(!entry.stream);
    const nullBody = entry.method === "HEAD" || [204, 205, 304].includes(entry.head.status);
    // The body source reaches its entry only until the request settles, so an unread body never pins it.
    let owner: Pending | null = entry;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const json = entry.json;
    const body = nullBody ? null : new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      pull() {
        census.read();
        if (owner) { owner.demand = true; drain(owner); }
        else if (json.unread && controller) { controller.enqueue(serializedJsonBody(json)); controller.close(); }
      },
      cancel(reason) { census.read(); if (owner) cancel(owner, reason); },
    }, { highWaterMark: 0 });
    entry.controller = controller;
    entry.unlinkBody = () => { owner = null; };
    const response = new MuxResponse(body, { status: entry.head.status, headers: entry.head.headers }, entry.outcome, census.read, json);
    census.attach(response);
    entry.resolved = true;
    entry.clearOpenTimer?.();
    entry.resolve(response);
    drain(entry);
  }

  // A finished request hands its remaining bytes to the body at once and closes it, read or not.
  function complete(entry: Pending): void {
    const controller = entry.controller;
    const queue = entry.queue;
    releaseBuffer(entry);
    if (!controller) return;
    try {
      for (const bytes of queue) controller.enqueue(bytes);
      // A JSON body stays open until a raw reader pulls its serialization or a JSON reader cancels it.
      if (!entry.json.unread) controller.close();
    } catch {}
  }

  function finish(entry: Pending, end: Extract<MuxFrame, { kind: "end" }>["end"]): void {
    if (end.reason !== "eof") {
      const error = end.reason === "capacity" ? new SseCapacityError(end.bytes) : new Error(end.message);
      cancelRemote(entry); failure(entry, error); return;
    }
    entry.ended = true;
    deliverHead(entry);
    if (!entry.resolved) { failure(entry, new Error("Mux ended without response headers")); return; }
    cleanup(entry); complete(entry);
  }

  function route(value: unknown): void {
    const frame = decodeMuxFrame(value);
    if (!frame) throw new Error("Invalid mux response frame");
    countCredit(frame);
    const entry = pending.get(frame.channel);
    if (!entry) return;
    if (frame.kind === "open") {
      if (entry.head) { failure(entry, new Error("Duplicate mux response head")); return; }
      entry.head = frame;
      entry.bufferLimit = responseBufferLimit(frame, entry.stream);
      entry.state = transitionMuxRequest(entry.state, { type: "frame", stage: "head" }).state;
      deliverHead(entry);
    } else if (frame.kind === "json") {
      if (!entry.head) { failure(entry, new Error("Mux body preceded response headers")); return; }
      if (entry.bodyKind) { failure(entry, new Error("Mux JSON body after other body frames")); return; }
      entry.bodyKind = "json";
      entry.json.parsed = { value: frame.value }; entry.json.unread = true;
      entry.state = transitionMuxRequest(entry.state, { type: "frame", stage: "body" }).state;
      drain(entry);
    } else if (frame.kind === "chunk") {
      if (!entry.head) { failure(entry, new Error("Mux body preceded response headers")); return; }
      if (entry.bodyKind === "json") { failure(entry, new Error("Mux body chunk after a JSON body")); return; }
      // JSON readers stream a chunked body at once, so its chunks never pile up awaiting the end.
      if (!entry.bodyKind) { entry.bodyKind = "chunk"; entry.json.settle(null); }
      let bytes: Uint8Array;
      try {
        bytes = frame.enc === "utf8" ? new TextEncoder().encode(frame.chunk)
          : Uint8Array.from(atob(frame.chunk), character => character.charCodeAt(0));
      } catch (error) { failure(entry, error); return; }
      const overflow = bytes.byteLength > 64 * 1024 ? new MuxCapacityError("frame", bytes.byteLength, 64 * 1024)
        : buffered + bytes.byteLength > SESSION_BUFFER ? new MuxCapacityError("session", buffered + bytes.byteLength, SESSION_BUFFER)
        : entry.buffered + bytes.byteLength > entry.bufferLimit ? new MuxCapacityError("per-request", entry.buffered + bytes.byteLength, entry.bufferLimit) : null;
      if (overflow) {
        cancelRemote(entry); failure(entry, overflow); return;
      }
      entry.state = transitionMuxRequest(entry.state, { type: "frame", stage: "body" }).state;
      entry.queue.push(bytes); entry.buffered += bytes.byteLength; buffered += bytes.byteLength;
      drain(entry);
    } else {
      if (frame.end.reason === "eof") entry.state = transitionMuxRequest(entry.state, { type: "frame", stage: "done" }).state;
      entry.ended = true;
      if (entry.acked) finish(entry, frame.end);
      else earlyEnds.set(entry.id, frame.end);
    }
  }

  const earlyEnds = new Map<string, Extract<MuxFrame, { kind: "end" }>["end"]>();

  let credit = { session: "", received: 0, posted: 0 };

  function countCredit(frame: MuxFrame): void {
    if ((frame.kind !== "chunk" && frame.kind !== "json") || frame.credit === 0 || !live || credit.session !== live) return;
    credit.received += frame.credit;
    const due = bulkCreditDue(credit.received, credit.posted);
    if (due === null) return;
    credit.posted = due;
    postCredit(credit.session, due, 1);
  }

  // A closed window sends no further credited frames, so a lost credit is re-posted here; it is cumulative and idempotent.
  function postCredit(session: string, received: number, attempt: number): void {
    void control("/api/stream-mux/" + session + "/credit", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ received }),
    }).then(response => response.ok, () => false).then(ok => {
      if (ok || credit.session !== session || live !== session || attempt >= CREDIT_ATTEMPTS) return;
      postCredit(session, credit.posted, attempt + 1);
    });
  }

  function refused(owner: string, status: number): void {
    if (current !== owner) return;
    current = null; live = null; closeStream = null; carrier("closed", owner);
    const error = new TransportError(status, "/api/stream-mux", "Daemon refused this client's credentials");
    const waiters = [...waiting.values()]; waiting.clear();
    for (const waiter of waiters) waiter.reject(error);
    for (const entry of [...pending.values()]) if (entry.state.phase !== "registered") failure(entry, error);
  }

  function lost(owner: string, error?: unknown): void {
    if (current !== owner) return;
    current = null; live = null; closeStream = null; carrier("closed", owner);
    diagnose("lost", { error: error instanceof Error ? error.name : undefined });
    for (const entry of [...pending.values()]) if (entry.state.phase !== "registered") failure(entry, error);
    if (!closed) {
      const delay = eventReconnectDelay(backoff, Math.random(), false, local);
      backoff = nextEventReconnectBackoff(backoff, false, local);
      retry = setTimeout(() => { retry = undefined; if (waiting.size) open(); }, delay);
    }
  }

  function carrier(event: CarrierLivenessEvent, owner: string): void {
    const step = transitionCarrierLiveness(liveness, event);
    liveness = step.state;
    if (step.state === "trusted") {
      clearTimeout(proof); proof = undefined;
      const result = proofResult; proofResult = null;
      if (result) {
        diagnose("proof-" + event);
        result.resolve(event === "proven");
        result.aborter.abort();
      }
    }
    if (step.action === "probe") prove(owner);
    else if (step.action === "arm") proofResult?.arm();
    else if (step.action === "replace") replace(owner);
  }

  // The probe's response can only arrive through the carrier, so its delivery is the proof.
  function prove(owner: string): void {
    const aborter = new AbortController();
    let settle!: (alive: boolean) => void;
    const promise = new Promise<boolean>(resolve => { settle = resolve; });
    const arm = () => {
      clearTimeout(proof);
      proof = undefined;
      const startedAt = Date.now();
      let yielded = false;
      diagnose("proof-dispatched");
      const deadline = () => {
        proof = undefined;
        if (current === owner && proofResult?.aborter === aborter) {
          const deadlineLagMs = Math.max(0, Date.now() - startedAt - CARRIER_PROOF_MS);
          if (deadlineLagMs > 100 && !yielded) {
            yielded = true;
            diagnose("proof-deadline-yield", { deadlineLagMs });
            proof = setTimeout(deadline, 0);
            return;
          }
          diagnose("proof-deadline", { elapsedMs: Date.now() - startedAt, deadlineLagMs });
          carrier("deadline", owner);
        }
      };
      proof = setTimeout(deadline, CARRIER_PROOF_MS);
    };
    proofResult = { promise, resolve: settle, aborter, arm };
    proof = setTimeout(() => {
      proof = undefined;
      if (current === owner && proofResult?.aborter === aborter && liveness === "queued") {
        diagnose("proof-queue-deadline");
        carrier("unsent", owner);
      }
    }, CARRIER_PROOF_QUEUE_MS);
    diagnose("proof-start");
    mux.fetch(transport().origin() + "/api/health", {
      [CARRIER_PROBE]: true,
      [MUX_REQUEST_TIMEOUT]: null,
      [CARRIER_PROBE_DISPATCH]: (session) => {
        if (session === owner && current === owner && proofResult?.aborter === aborter) carrier("dispatched", owner);
      },
      signal: aborter.signal,
    } as CarrierProbeInit).then(response => {
      void response.arrayBuffer().catch(() => {});
      if (response.ok && current === owner && proofResult?.aborter === aborter) carrier("proven", owner);
    }, () => {
      if (current === owner && proofResult?.aborter === aborter && liveness === "queued") carrier("unsent", owner);
    });
  }

  // Proven dead rather than refused: reconnect without backoff so recovery starts at once.
  function replace(owner: string): void {
    const close = closeStream;
    lost(owner, new Error("Mux carrier stopped delivering"));
    close?.();
    clearTimeout(retry); retry = undefined; backoff = firstBackoff;
    if (waiting.size) open();
  }

  function openSse(owner: string, started: number): void {
    let sawFrame = false;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    const clearOpenTimer = () => {
      if (openTimer !== undefined) { clearTimeout(openTimer); openTimer = undefined; }
    };
    const unsub = transport().subscribe("/api/stream-mux?session=" + owner, (_name, value) => {
      if (current !== owner) return;
      sawFrame = true; route(value);
    }, {
      raw: true, requireEventStream: true, local: true,
      onStarting() {
        if (current !== owner) return;
        clearOpenTimer();
      },
      onReady() {
        if (current !== owner) return;
        clearOpenTimer();
        live = owner;
        credit = { session: owner, received: 0, posted: 0 };
        const waiters = [...waiting.values()]; waiting.clear();
        for (const waiter of waiters) waiter.resolve(owner);
      },
      onEnd(end) {
        clearOpenTimer();
        if (current !== owner) return;
        diagnose("end", { reason: end.reason, status: end.status, error: end.error instanceof Error ? end.error.name : undefined });
        if (end.reason === "http" && end.status !== undefined && muxSessionRefused(end.status)) { refused(owner, end.status); return; }
        if (shouldResetReconnectBackoff(sawFrame, Date.now() - started)) backoff = firstBackoff;
        lost(owner, end.error);
      },
    });
    closeStream = () => { clearOpenTimer(); unsub(); };
    if (current === owner && live !== owner) {
      openTimer = setTimeout(() => {
        openTimer = undefined;
        if (current !== owner || live === owner) return;
        const close = closeStream;
        lost(owner, new DOMException("Mux carrier open timed out.", "TimeoutError"));
        close?.();
      }, CARRIER_OPEN_TIMEOUT_MS);
    }
  }

  function openWs(owner: string, started: number): void {
    const aborter = new AbortController();
    let socket: MuxWebSocketLike | null = null;
    let stopped = false;
    let sawFrame = false;
    let ended = false;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    const clearOpenTimer = () => {
      if (openTimer !== undefined) { clearTimeout(openTimer); openTimer = undefined; }
    };
    const detachSocket = (active: MuxWebSocketLike | null) => {
      if (!active) return;
      active.onopen = null; active.onmessage = null; active.onerror = null; active.onclose = null;
      try { active.close(); } catch {}
    };
    closeStream = () => {
      clearOpenTimer();
      stopped = true;
      aborter.abort();
      const active = socket;
      socket = null;
      detachSocket(active);
    };
    const finishWs = (reason: "eof" | "error" | "capacity", error?: unknown) => {
      clearOpenTimer();
      if (ended || stopped || current !== owner) return;
      ended = true;
      const active = socket;
      socket = null;
      detachSocket(active);
      diagnose("end", { reason, error: error instanceof Error ? error.name : undefined });
      if (shouldResetReconnectBackoff(sawFrame, Date.now() - started)) backoff = firstBackoff;
      lost(owner, error);
    };
    openTimer = setTimeout(() => {
      openTimer = undefined;
      if (stopped || current !== owner || live === owner) return;
      const timeoutError = new DOMException("Mux carrier open timed out.", "TimeoutError");
      aborter.abort(timeoutError);
      finishWs("error", timeoutError);
    }, CARRIER_OPEN_TIMEOUT_MS);
    void (async () => {
      const client = transport();
      const ticketPath = "/api/stream-mux/ws-ticket";
      const ticketInit: RequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: owner }),
        signal: aborter.signal,
      };
      const response = await control(ticketPath, ticketInit);
      if (stopped || current !== owner) return;
      if (!response.ok) {
        const text = response.text();
        if (muxSessionRefused(response.status)) { refused(owner, response.status); return; }
        finishWs("error", new TransportError(response.status, ticketPath, text));
        return;
      }
      const payload = response.json();
      const ticket = payload && typeof payload === "object" && "ticket" in payload && typeof payload.ticket === "string" && payload.ticket
        ? payload.ticket : null;
      if (!ticket) { finishWs("error", new Error("Invalid mux WebSocket ticket")); return; }
      if (stopped || current !== owner) return;
      const wsUrl = `${toWebSocketOrigin(client.origin())}/api/stream-mux/ws?session=${encodeURIComponent(owner)}&ticket=${encodeURIComponent(ticket)}`;
      const active = makeWebSocket(wsUrl);
      socket = active;
      active.onopen = () => {
        clearOpenTimer();
        if (stopped || current !== owner) { detachSocket(active); return; }
        live = owner;
        credit = { session: owner, received: 0, posted: 0 };
        const waiters = [...waiting.values()]; waiting.clear();
        for (const waiter of waiters) waiter.resolve(owner);
      };
      active.onmessage = (event) => {
        if (stopped || current !== owner) return;
        if (typeof event.data !== "string") { finishWs("error", new Error("Invalid mux WebSocket frame")); return; }
        const bytes = event.data.length * 3 <= MAX_SSE_FRAME_BYTES
          ? event.data.length
          : new TextEncoder().encode(event.data).byteLength;
        if (bytes > MAX_SSE_FRAME_BYTES) { finishWs("capacity", new SseCapacityError(bytes)); return; }
        let value: unknown;
        try { value = JSON.parse(event.data); }
        catch (error) { finishWs("error", error); return; }
        try { sawFrame = true; route(value); }
        catch (error) { finishWs("error", error); }
      };
      active.onerror = () => { finishWs("error", new Error("Mux WebSocket error")); };
      active.onclose = (event) => {
        finishWs(event?.wasClean ? "eof" : "error", event?.wasClean ? undefined : new Error(`Mux WebSocket closed (${event?.code ?? 1006})`));
      };
    })().catch((error: unknown) => {
      if (stopped || current !== owner) return;
      if (error instanceof TransportError && muxSessionRefused(error.status)) { refused(owner, error.status); return; }
      finishWs("error", error);
    });
  }

  function open(): void {
    if (closed || current || retry) return;
    const owner = uid(), started = Date.now();
    current = owner;
    if (carrierKind === "ws") openWs(owner, started);
    else openSse(owner, started);
  }

  function ready(entry: Pending): Promise<string> {
    if (live) return Promise.resolve(live);
    return new Promise((resolve, reject) => { waiting.set(entry.id, { resolve, reject }); open(); });
  }

  async function prepare(entry: Pending): Promise<void> {
    try {
      const owner = await ready(entry);
      if (!pending.has(entry.id)) return;
      entry.session = owner;
      posts.set(entry.id, () => post(entry));
      postState = muxPostEnqueue(postState, entry.id, entry.postTraffic, entry.priority); kick();
    } catch (error) { failure(entry, error); }
  }

  async function post(entry: Pending): Promise<void> {
    let reopen = false;
    try {
      if (!pending.has(entry.id)) return;
      const owner = entry.session;
      if (!owner || owner !== live) { reopen = true; return; }
      entry.state = transitionMuxRequest(entry.state, { type: "posted" }).state;
      const headers = new Headers(entry.init.headers);
      let body = entry.init.body;
      let path = "/api/stream-mux/" + owner + "/requests/" + entry.id;
      if (entry.stream) {
        path = "/api/stream-mux/" + owner + "/channels";
        headers.set("Content-Type", "application/json"); headers.delete("Accept");
        body = JSON.stringify({ channel: entry.id, path: entry.path });
      } else {
        headers.set("X-Domios-Mux-Method", entry.method); headers.set("X-Domios-Mux-Path", entry.path);
        headers.set("X-Domios-Mux-Class", entry.traffic);
        if (entry.state.cancellable) headers.set("X-Domios-Mux-Cancellable", "1");
      }
      const attempted = control(path, { method: "POST", headers, body, signal: entry.aborter.signal });
      entry.post = attempted.then(() => {}, () => {});
      if (transport().currentToken()) entry.onDispatched?.(owner);
      const ack = await attempted;
      if (!pending.has(entry.id)) return;
      if (ack.status !== 202) {
        const step = transitionMuxRequest(entry.state, { type: "refused", status: ack.status });
        entry.state = step.state;
        if (step.action === "retryable" || step.action === "outcome-unknown") {
          throw new Error("Mux acknowledgement failed: HTTP " + ack.status);
        }
        if (step.action === "reopen") {
          const close = closeStream;
          const owner = current;
          if (owner) lost(owner, new Error("Mux session no longer registered"));
          close?.(); entry.head = null; releaseBuffer(entry); earlyEnds.delete(entry.id);
          reopen = true;
        } else {
          cleanup(entry); releaseBuffer(entry);
          const nullBody = entry.method === "HEAD" || [204, 205, 304].includes(ack.status);
          entry.resolve(new Response(nullBody ? null : ack.bytes, { status: ack.status, headers: ack.headers }));
        }
        return;
      }
      const accepted = ack.json();
      if (!accepted || typeof accepted !== "object" || !("accepted" in accepted) || accepted.accepted !== true) throw new Error("Invalid mux acknowledgement");
      if (!pending.has(entry.id)) return;
      entry.state = transitionMuxRequest(entry.state, { type: "acked" }).state;
      entry.acked = true; deliverHead(entry);
      const end = earlyEnds.get(entry.id); earlyEnds.delete(entry.id);
      if (end) finish(entry, end);
    } catch (error) {
      // An unreadable request body fails inside the browser before any byte is sent: provably not dispatched.
      if (error instanceof DOMException && error.name === "NotReadableError" && !entry.acked) {
        entry.outcome.error = error; cleanup(entry); releaseBuffer(entry); entry.reject(error); return;
      }
      if (current === entry.session) cancelRemote(entry);
      failure(entry, error);
    } finally {
      postState = muxPostRemove(postState, entry.id); kick();
      if (reopen && pending.has(entry.id)) void prepare(entry);
    }
  }

  const mux: StreamMux = {
    fetch(input, init = {}) {
      const client = transport(), url = new URL(input instanceof Request ? input.url : String(input), client.origin());
      if (url.origin !== client.origin()) return Promise.reject(new Error("Mux requires its own daemon origin"));
      const path = url.pathname + url.search;
      if (isDirectDaemonPath(path)) return fetcher(input, init);
      const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const stream = method === "GET" && isMuxStreamPath(path);
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      const options: CarrierProbeInit = { ...init, headers, signal: init.signal ?? (input instanceof Request ? input.signal : undefined), body: init.body ?? (input instanceof Request ? input.body : undefined) };
      const operation = muxRequestOperation(method, path, options.body);
      const policy = muxRequestPolicy(method, path, options.body);
      const priority = muxRequestPriority(method, path, options.body, options[CARRIER_PROBE] === true);
      const postTraffic = muxPostTraffic(policy.traffic, options.body != null && (typeof options.body !== "string" || options.body.length > 64 * 1024));
      recordFetchCensus("mux", method, path);
      const deadline = linkAbortSignals([options.signal ?? undefined]);
      options.signal = deadline.signal;
      let admitted = false;
      const timeout = options[MUX_REQUEST_TIMEOUT] !== undefined
        ? options[MUX_REQUEST_TIMEOUT]
        : stream ? CARRIER_OPEN_TIMEOUT_MS : restRequestTimeoutMs(operation.method, operation.path, undefined);
      const timer = timeout === null ? undefined : setTimeout(() => deadline.controller.abort(admitted
        ? new DOMException("The operation timed out.", "TimeoutError") : new MuxDeadlineError(path)), timeout);
      const detachDeadline = () => { clearTimeout(timer); deadline.release(); };
      return requestWhenMuxCapacityAvailable(policy, () => {
        if (closed) return Promise.reject(new RetryableMuxError(path, "Mux connection closed before dispatch", false));
        if (!muxRequestAdmission(stream, postTraffic, pendingStreams, pendingReads, pendingBulk, priority)) {
          const capacity = stream ? streamCapacity : priority === "visible" ? visibleReadCapacity : readCapacity;
          return Promise.reject(new MuxAdmissionError(path, policy.cancellable ? capacity.capture() : undefined));
        }
        return new Promise<Response>((resolve, reject) => {
          admitted = true;
          const aborter = new AbortController();
          const entry: Pending = {
            startedAt: performance.now(), operation,
            id: uid(), method, path, init: options, stream, traffic: policy.traffic,
            postTraffic, priority, onDispatched: options[CARRIER_PROBE_DISPATCH],
            state: initialMuxRequest(stream || policy.cancellable), session: null, acked: false, head: null,
            outcome: { error: undefined }, resolved: false, ended: false, queue: [], bodyKind: null, json: muxJsonBody(), buffered: 0, bufferLimit: REQUEST_BUFFER, tracked: true, demand: false, controller: null,
            aborter, post: null, detach: () => {}, clearOpenTimer: stream ? () => { clearTimeout(timer); } : undefined, unlinkBody: () => {}, resolve, reject,
          };
          const abort = () => cancel(entry, options.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          entry.detach = () => { detachDeadline(); options.signal?.removeEventListener("abort", abort); earlyEnds.delete(entry.id); };
          pending.set(entry.id, entry);
          if (stream) pendingStreams++;
          else { pendingReads++; if (postTraffic === "bulk") pendingBulk++; }
          if (options.signal?.aborted) { abort(); return; }
          options.signal?.addEventListener("abort", abort, { once: true });
          void prepare(entry);
        });
      }, options.signal, options[MUX_CAPACITY_WAIT]).finally(() => { if (!admitted) detachDeadline(); });
    },
    busy: requestsInFlight,
    diagnostics() {
      const entries = [...pending.values()];
      const streams = entries.filter(entry => entry.stream).length;
      const now = performance.now();
      const readHolders = entries.filter(entry => !entry.stream && entry.state.cancellable)
        .sort((a, b) => a.startedAt - b.startedAt).slice(0, 48)
        .map(entry => ({ method: entry.operation.method, path: entry.operation.path.split("?")[0], phase: entry.state.phase, ageMs: Math.round(now - entry.startedAt) }));
      return { requests: entries.length - streams, streams, queued: postState.pending.length, bufferedBytes: buffered, carrier: liveness, carrierKind, connected: live !== null,
        waitingReads: readCapacity.waiting() + visibleReadCapacity.waiting(), waitingStreams: streamCapacity.waiting(), readHolders };
    },
    idle() {
      return requestsInFlight() ? new Promise<void>(resolve => { idleWaiters.push(resolve); }) : Promise.resolve();
    },
    // A wake (network back, page visible, explicit retry) skips the remaining backoff once.
    wake() {
      if (closed || current || !retry) return;
      clearTimeout(retry); retry = undefined;
      if (waiting.size) open();
    },
    // After a page resume or a silent event stream, the open carrier must deliver again before it is trusted.
    verify() {
      if (closed) return Promise.resolve(false);
      if (!live || current !== live) { mux.wake(); return Promise.resolve(false); }
      carrier("suspect", live);
      return proofResult?.promise ?? Promise.resolve(false);
    },
    close() {
      closed = true; clearTimeout(retry);
      const reason = new RetryableMuxError("/api/stream-mux", "Mux origin closed before the request completed");
      const notDispatched = new RetryableMuxError("/api/stream-mux", "Mux origin closed before dispatch", false);
      readCapacity.close(notDispatched);
      visibleReadCapacity.close(notDispatched);
      streamCapacity.close(notDispatched);
      const owner = current, close = closeStream;
      if (owner) lost(owner, new Error("Mux origin closed"));
      for (const entry of [...pending.values()]) cancel(entry, reason);
      close?.(); closeStream = null;
    },
  };
  return mux;
}

interface Holder {
  client: TransportClient;
  fetcher: FetchPort;
  mux: StreamMux;
  token: TransportOptions["token"];
  carrier: MuxCarrier;
  webSocket?: MuxWebSocketFactory;
}
const muxesByOrigin = new Map<string, Holder>();

export function withStreamMux(options: TransportOptions): TransportClient {
  const fetcher = options.fetch ?? browserFetch;
  const carrier = normalizeMuxCarrier(options.muxCarrier);
  const client = createTransportClient({ ...options, relayPeerId: undefined, fetch: fetcher });
  let holder = muxesByOrigin.get(client.origin());
  if (holder && (holder.token !== options.token || holder.carrier !== carrier)) { holder.mux.close(); muxesByOrigin.delete(client.origin()); holder = undefined; }
  if (holder) { holder.client = client; holder.fetcher = fetcher; holder.webSocket = options.webSocket; }
  else {
    const created: Holder = { client, fetcher, token: options.token, carrier, webSocket: options.webSocket, mux: null! };
    created.mux = createStreamMux(
      () => created.client,
      (input, init) => created.fetcher(input, init),
      { carrier, webSocket: (url) => (created.webSocket ? created.webSocket(url) : new WebSocket(url)) },
    );
    muxesByOrigin.set(client.origin(), created); holder = created;
  }
  return createTransportClient({ ...options, fetch: holder.mux.fetch });
}

export function wakeStreamMuxes(): void {
  for (const holder of muxesByOrigin.values()) holder.mux.wake();
}

export async function verifyStreamMuxes(origin?: string): Promise<boolean> {
  const holders = [...muxesByOrigin].filter(([key]) => origin === undefined || key === origin);
  const results = await Promise.all(holders.map(([, holder]) => holder.mux.verify()));
  return results.length > 0 && results.every(Boolean);
}

export function streamMuxDiagnostics(): Array<MuxDiagnostics & { origin: string }> {
  return [...muxesByOrigin].map(([origin, holder]) => ({ origin, ...holder.mux.diagnostics() }));
}

/** Resolves once no carrier request is in flight and every finished response body is complete. */
export async function __streamMuxesIdleForTest(): Promise<void> {
  await Promise.all([...muxesByOrigin.values()].map(holder => holder.mux.idle()));
}

export function __streamMuxesBusyForTest(): boolean {
  return [...muxesByOrigin.values()].some(holder => holder.mux.busy());
}

export function __resetStreamMuxesForTest(): void {
  for (const holder of muxesByOrigin.values()) holder.mux.close();
  muxesByOrigin.clear();
}

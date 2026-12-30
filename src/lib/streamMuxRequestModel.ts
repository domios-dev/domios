export type MuxTraffic = "interactive" | "bulk";
export type MuxRequestPriority = "normal" | "visible" | "foreground";
export interface MuxRequestPolicy { traffic: MuxTraffic; cancellable: boolean }
export const MUX_STREAM_LIMIT = 256;
export const MUX_READ_LIMIT = 48;
export const MUX_VISIBLE_READ_LIMIT = 56;
export const MUX_REQUEST_LIMIT = 64;
export const MUX_REQUEST_TIMEOUT = Symbol("mux-request-timeout");
export const MUX_READ_CAPACITY = Symbol("mux-read-capacity");
export const MUX_CAPACITY_WAIT = Symbol("mux-capacity-wait");
type CapacityWait = (signal?: AbortSignal) => Promise<void>;

export function createMuxReadCapacity() {
  let revision = 0;
  let closed = false;
  let closeReason: unknown;
  const waiters = new Set<{ resolve: () => void; reject: (reason: unknown) => void }>();
  return {
    capture(): CapacityWait {
      const refusedAt = revision;
      return (signal) => new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(signal.reason); return; }
        if (closed) { reject(closeReason); return; }
        if (revision !== refusedAt) { resolve(); return; }
        const waiter = {
          resolve: () => { detach(); resolve(); },
          reject: (reason: unknown) => { detach(); reject(reason); },
        };
        const abort = () => waiter.reject(signal?.reason);
        const detach = () => { waiters.delete(waiter); signal?.removeEventListener("abort", abort); };
        waiters.add(waiter);
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    released() {
      revision++;
      for (const waiter of [...waiters]) waiter.resolve();
    },
    close(reason: unknown) {
      closed = true;
      closeReason = reason;
      for (const waiter of [...waiters]) waiter.reject(reason);
    },
    waiting() { return waiters.size; },
  };
}

export async function readWhenMuxCapacityAvailable<T>(read: () => Promise<T>, signal?: AbortSignal, onWait?: () => void): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    try { return await read(); }
    catch (error) {
      if (!error || typeof error !== "object" || !(MUX_READ_CAPACITY in error) || typeof error[MUX_READ_CAPACITY] !== "function") throw error;
      onWait?.();
      await (error[MUX_READ_CAPACITY] as CapacityWait)(signal);
    }
  }
}
export function requestWhenMuxCapacityAvailable<T>(policy: MuxRequestPolicy, request: () => Promise<T>, signal?: AbortSignal, onWait?: () => void): Promise<T> {
  return policy.cancellable ? readWhenMuxCapacityAvailable(request, signal, onWait) : request();
}

export type MuxRequestInit = RequestInit & { [MUX_REQUEST_TIMEOUT]?: number | null; [MUX_CAPACITY_WAIT]?: () => void };

const READ_POST = /^\/api\/(?:tabs\/[^/]+\/(?:preview\/(?:read|check)|chat-raw\/(?:start|history|backfill|page|resume))|essence-maps|automation\/blueprints\/solutions\/list)$/;
const BULK_GET = /^\/api\/(?:essence-source|logs|sessions\/transcript|agent-runs\/[^/]+\/log|mem\/workers\/[^/]+\/log)$/;
const FOREGROUND_READ_POST = /^\/api\/tabs\/[^/]+\/chat-raw\/start$/;
const VISIBLE_READ_GET = /^\/api\/surfaces$/;

export function muxRequestOperation(method: string, path: string, body?: BodyInit | null): { method: string; path: string } {
  const verb = method.toUpperCase();
  const pathname = path.split("?")[0];
  if (verb === "POST" && pathname === "/api/mesh/relay-to" && typeof body === "string" && body.length <= 64 * 1024) {
    try {
      const relay: unknown = JSON.parse(body);
      if (relay && typeof relay === "object" && "method" in relay && typeof relay.method === "string"
        && "path" in relay && typeof relay.path === "string" && !relay.path.startsWith("/api/mesh/relay-to")) {
        return { method: relay.method.toUpperCase(), path: relay.path };
      }
    } catch {}
  }
  return { method: verb, path };
}

export function muxRequestPolicy(method: string, path: string, body?: BodyInit | null): MuxRequestPolicy {
  const operation = muxRequestOperation(method, path, body);
  const verb = operation.method, pathname = operation.path.split("?")[0];
  const read = verb === "GET" || verb === "HEAD";
  const readPost = verb === "POST" && READ_POST.test(pathname);
  return { traffic: readPost || read && BULK_GET.test(pathname) ? "bulk" : "interactive", cancellable: read || readPost };
}

export function muxRequestPriority(method: string, path: string, body?: BodyInit | null, probe = false): MuxRequestPriority {
  if (probe) return "foreground";
  const policy = muxRequestPolicy(method, path, body);
  if (!policy.cancellable) return "foreground";
  const operation = muxRequestOperation(method, path, body);
  const pathname = operation.path.split("?")[0];
  if (operation.method === "POST" && FOREGROUND_READ_POST.test(pathname)) return "foreground";
  if (operation.method === "GET" && VISIBLE_READ_GET.test(pathname)) return "visible";
  return "normal";
}

export function muxPostTraffic(traffic: MuxTraffic, upload: boolean): MuxTraffic { return upload ? "bulk" : traffic; }

export function muxRequestWireLimit(priority: MuxRequestPriority): number {
  if (priority === "foreground") return MUX_REQUEST_LIMIT;
  if (priority === "visible") return MUX_VISIBLE_READ_LIMIT;
  return MUX_READ_LIMIT;
}

export function muxRequestAdmission(
  stream: boolean,
  traffic: MuxTraffic,
  streams: number,
  requests: number,
  bulk: number,
  priority: MuxRequestPriority = "normal",
): boolean {
  if (stream) return streams < MUX_STREAM_LIMIT;
  if (priority === "foreground") return true;
  if (priority === "visible") return requests < MUX_VISIBLE_READ_LIMIT;
  return requests < MUX_READ_LIMIT && (traffic !== "bulk" || bulk < MUX_READ_LIMIT);
}

export interface MuxPostState {
  readonly active: ReadonlyMap<string, { traffic: MuxTraffic; priority: MuxRequestPriority }>;
  readonly pending: ReadonlyArray<{ id: string; traffic: MuxTraffic; priority: MuxRequestPriority }>;
  readonly burst: number;
  readonly visibleBurst: number;
}
export const EMPTY_MUX_POSTS: MuxPostState = { active: new Map(), pending: [], burst: 0, visibleBurst: 0 };

const INTERACTIVE_POST_BURST = 8;
const VISIBLE_POST_BURST = 4;

export function muxPostEnqueue(state: MuxPostState, id: string, traffic: MuxTraffic, priority: MuxRequestPriority = "normal"): MuxPostState {
  return { ...state, pending: [...state.pending, { id, traffic, priority }] };
}

export function muxPostRemove(state: MuxPostState, id: string): MuxPostState {
  const active = new Map(state.active); active.delete(id);
  return { ...state, active, pending: state.pending.filter(item => item.id !== id) };
}

export function muxPostCancel(state: MuxPostState, id: string): MuxPostState {
  return { ...state, pending: state.pending.filter(item => item.id !== id) };
}

export function muxPostStart(state: MuxPostState, canStart: (id: string, selected: string[]) => boolean = () => true): { state: MuxPostState; ids: string[] } {
  const active = new Map(state.active), pending = [...state.pending], ids: string[] = [];
  let burst = state.burst;
  let visibleBurst = state.visibleBurst;
  while (active.size < 4) {
    const bulkAvailable = [...active.values()].filter(item => item.traffic === "bulk").length < 2;
    const eligible = (item: MuxPostState["pending"][number]) => (item.traffic !== "bulk" || bulkAvailable) && canStart(item.id, ids);
    const foreground = pending.findIndex(item => item.priority === "foreground" && eligible(item));
    const visible = active.size < 3 ? pending.findIndex(item => item.priority === "visible" && eligible(item)) : -1;
    const interactive = active.size < 3 ? pending.findIndex(item => item.priority === "normal" && item.traffic === "interactive" && eligible(item)) : -1;
    const bulk = active.size < 3 ? pending.findIndex(item => item.priority === "normal" && item.traffic === "bulk" && eligible(item)) : -1;
    const prioritized = visible >= 0 && (visibleBurst < VISIBLE_POST_BURST || interactive < 0) ? visible : interactive;
    const index = foreground >= 0 ? foreground : prioritized >= 0 && (burst < INTERACTIVE_POST_BURST || bulk < 0) ? prioritized : bulk;
    if (index < 0) break;
    const [item] = pending.splice(index, 1);
    active.set(item.id, { traffic: item.traffic, priority: item.priority }); ids.push(item.id);
    burst = item.traffic === "interactive" ? Math.min(INTERACTIVE_POST_BURST, burst + 1) : 0;
    visibleBurst = item.priority === "visible" ? Math.min(VISIBLE_POST_BURST, visibleBurst + 1)
      : item.priority === "normal" ? 0 : visibleBurst;
  }
  return { state: { active, pending, burst, visibleBurst }, ids };
}

export type MuxResponseStage = "head" | "body" | "done";
export type MuxRequestPhase = "registered" | "posted" | "acked" | MuxResponseStage | "cancelled" | "lost";
export interface MuxRequestState {
  readonly phase: MuxRequestPhase;
  readonly cancellable: boolean;
  readonly reposts: number;
  readonly early: MuxResponseStage | null;
}
export type MuxRequestEvent =
  | { type: "posted" | "acked" | "cancel" | "lost" }
  | { type: "refused"; status: number }
  | { type: "frame"; stage: MuxResponseStage };
export type MuxRequestAction = "none" | "buffer" | "deliver" | "reopen" | "not-dispatched" | "retryable" | "outcome-unknown" | "cancel-read" | "detach-mutation";
export interface MuxRequestStep { state: MuxRequestState; action: MuxRequestAction }

export function initialMuxRequest(cancellable: boolean): MuxRequestState {
  return { phase: "registered", cancellable, reposts: 0, early: null };
}

export function transitionMuxRequest(state: MuxRequestState, event: MuxRequestEvent): MuxRequestStep {
  if (["done", "cancelled", "lost"].includes(state.phase)) return { state, action: "none" };
  const next = (phase: MuxRequestPhase, action: MuxRequestAction): MuxRequestStep => ({ state: { ...state, phase }, action });
  switch (event.type) {
    case "posted": return state.phase === "registered" ? next("posted", "none") : { state, action: "none" };
    case "acked": return state.phase === "posted" ? next(state.early ?? "acked", state.early ? "deliver" : "none") : { state, action: "none" };
    case "frame": return state.phase === "posted"
      ? { state: { ...state, early: event.stage }, action: "buffer" }
      : next(event.stage, "deliver");
    case "refused":
      if (state.phase !== "posted") return next("lost", state.cancellable ? "retryable" : "outcome-unknown");
      if (![400, 403, 409, 410, 413, 429].includes(event.status)) return next("lost", state.cancellable ? "retryable" : "outcome-unknown");
      if (event.status === 410 && state.reposts === 0) {
        return { state: { ...state, phase: "registered", reposts: 1, early: null }, action: "reopen" };
      }
      return next("lost", "not-dispatched");
    case "cancel": return next("cancelled", state.phase === "registered" ? "none" : state.cancellable ? "cancel-read" : "detach-mutation");
    case "lost": return next("lost", state.phase === "registered" ? "not-dispatched" : state.cancellable ? "retryable" : "outcome-unknown");
  }
}

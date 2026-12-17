const MUX_STREAM_PATHS = new Set(["/api/mesh/relay-stream", "/api/output/stream", "/api/events/stream"]);

export type MuxCarrier = "sse" | "ws";

export type MuxWebSocketLike = Pick<WebSocket, "onopen" | "onmessage" | "onerror" | "onclose" | "close">;

export type MuxWebSocketFactory = (url: string) => MuxWebSocketLike;

export function normalizeMuxCarrier(value: unknown): MuxCarrier {
  return value === "ws" ? "ws" : "sse";
}

export function toWebSocketOrigin(origin: string): string {
  const url = new URL(origin);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Explicit daemon HTTP origin required");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

/** Startup readiness stays a direct, finite stream: the carrier's own session waits for that readiness. */
export function isDirectDaemonPath(path: string): boolean {
  return new URL(path, "http://daemon").pathname === "/api/startup/events";
}

export function isMuxStreamPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return false;
  const pathname = new URL(path, "http://daemon").pathname;
  return MUX_STREAM_PATHS.has(pathname)
    || /^\/api\/tabs\/[^/]+\/output\/stream$/.test(pathname)
    || /^\/api\/surfaces\/[^/]+\/stream$/.test(pathname);
}

/** Cumulative credited bytes are posted every 256 KiB, a sixteenth of the daemon's 4 MiB bulk window. */
export const BULK_CREDIT_STEP = 256 * 1024;
/** A lost cumulative credit is re-posted this many times before the session is left to its own loss handling. */
export const CREDIT_ATTEMPTS = 3;

export function bulkCreditDue(received: number, posted: number): number | null {
  return received - posted >= BULK_CREDIT_STEP ? received : null;
}

/** Bounds how long a suspect carrier may stay silent before it is replaced; it never proves liveness. */
export const CARRIER_PROOF_MS = 5_000;
/** Bounds how long opening a carrier or mux stream channel may wait before response headers arrive. */
export const CARRIER_OPEN_TIMEOUT_MS = 30_000;
/** Bounds how long a liveness proof may stay queued behind busy slots before settling unsent. */
export const CARRIER_PROOF_QUEUE_MS = 60_000;

export type CarrierLiveness = "trusted" | "queued" | "proving";
export type CarrierLivenessEvent = "suspect" | "dispatched" | "proven" | "deadline" | "closed" | "unsent";
export type CarrierLivenessAction = "none" | "probe" | "arm" | "replace";

/** A carrier can stop delivering without ending (a frozen or backgrounded page, a dropped mobile link)
 *  while the daemon still acknowledges posts; only a response delivered through it proves it alive again,
 *  and only a dispatched probe may trigger replacement on deadline. */
export function transitionCarrierLiveness(
  state: CarrierLiveness,
  event: CarrierLivenessEvent,
): { state: CarrierLiveness; action: CarrierLivenessAction } {
  if (event === "closed" || event === "proven") return { state: "trusted", action: "none" };
  if (state === "trusted") return event === "suspect" ? { state: "queued", action: "probe" } : { state, action: "none" };
  if (state === "queued") {
    if (event === "dispatched") return { state: "proving", action: "arm" };
    return event === "unsent" ? { state: "trusted", action: "none" } : { state, action: "none" };
  }
  return event === "deadline" ? { state: "trusted", action: "replace" } : { state, action: "none" };
}

/** A refused mux session is an authentication answer, not a lost connection: never retry it. */
export function muxSessionRefused(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

export type MuxChannelEnd =
  | { reason: "eof" }
  | { reason: "error"; message: string }
  | { reason: "capacity"; bytes: number };

export type MuxFrame =
  | { channel: string; kind: "open"; status: number; headers: [string, string][] }
  | { channel: string; kind: "chunk"; chunk: string; enc: "utf8" | "base64"; credit: number }
  /** A whole `application/json` body, already parsed as part of its frame. */
  | { channel: string; kind: "json"; value: unknown; credit: number }
  | { channel: string; kind: "end"; end: MuxChannelEnd };

/** A mux response that received its body as one JSON frame exposes the parsed value here,
 *  so a JSON reader skips re-encoding and re-parsing the body text. */
export const MUX_JSON_BODY = Symbol("mux-json-body");
type ParsedJsonBody = { value: unknown } | null;

export function parsedMuxJson(response: Response): Promise<ParsedJsonBody> {
  const read = (response as Response & { [MUX_JSON_BODY]?: () => Promise<ParsedJsonBody> })[MUX_JSON_BODY];
  return read ? read.call(response) : Promise.resolve(null);
}

function channelEnd(value: unknown): MuxChannelEnd | null {
  if (typeof value !== "object" || value === null || !("reason" in value)) return null;
  const end = value as Record<string, unknown>;
  switch (end.reason) {
    case "eof": return { reason: "eof" };
    case "error": return { reason: "error", message: String(end.message ?? "") };
    case "capacity": return typeof end.bytes === "number" ? { reason: "capacity", bytes: end.bytes } : null;
    default: return null;
  }
}

export function decodeMuxFrame(value: unknown): MuxFrame | null {
  if (typeof value !== "object" || value === null) return null;
  const frame = value as Record<string, unknown>;
  if (typeof frame.channel !== "string" || !frame.channel) return null;
  const { channel } = frame;
  if ("end" in frame) {
    const end = channelEnd(frame.end);
    return end ? { channel, kind: "end", end } : null;
  }
  if (frame.open === true && Number.isInteger(frame.status) && Number(frame.status) >= 200 && Number(frame.status) <= 599
    && Array.isArray(frame.headers) && frame.headers.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(value => typeof value === "string"))) {
    return { channel, kind: "open", status: Number(frame.status), headers: frame.headers as [string, string][] };
  }
  const credit = Number.isSafeInteger(frame.credit) && Number(frame.credit) > 0 ? Number(frame.credit) : 0;
  if (typeof frame.chunk === "string" && (frame.enc === "utf8" || frame.enc === "base64")) {
    return { channel, kind: "chunk", chunk: frame.chunk, enc: frame.enc, credit };
  }
  if ("json" in frame) return { channel, kind: "json", value: frame.json, credit };
  return null;
}

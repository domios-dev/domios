import { SseAccumulator, SseCapacityError, parseSseFrame } from "./sseParser";
export { MAX_SSE_FRAME_BYTES, SseCapacityError, parseSseFrame, type SseMessage } from "./sseParser";
import { uid } from "./uid";
import { recordFetchCensus } from "./fetchCensus";
import { bufferedFetch, isEventStreamRequest } from "./settledFetch";
import { withRestRequestSignal } from "./restTimeoutPolicy";
import { createStartupLoading, startingSubsystem } from "./startupLoading";
import { createStartupMutations, startupMutationKey } from "./startupMutations";
import { MUX_REQUEST_TIMEOUT, MUX_CAPACITY_WAIT, type MuxRequestInit } from "./streamMuxRequestModel";
import { parsedMuxJson, type MuxCarrier, type MuxWebSocketFactory } from "./streamMuxModel";
import { parseRetryAfterMs } from "./peerStreamBackoff";

export const streamClientId = uid();
// Every native daemon call: an event stream is read and cancelled by its subscriber; anything else is settled here.
export const browserFetch: NonNullable<TransportOptions["fetch"]> = (input, init) => {
  recordFetchCensus("native", init?.method ?? (input instanceof Request ? input.method : "GET"), input instanceof Request ? input.url : String(input));
  // biome-ignore lint/nursery/noJsRestrictedProperties: Real browser carrier seam, including its control traffic.
  const native: typeof globalThis.fetch = (target, options) => globalThis.fetch(target, options);
  return isEventStreamRequest(input, init) ? native(input, init) : bufferedFetch(native, input, init);
};

export type Unsubscribe = () => void;
export type TokenSource = string | (() => string | null);

export interface TransportOptions {
  origin: string;
  token: TokenSource;
  fetch?: typeof globalThis.fetch;
  muxCarrier?: MuxCarrier;
  webSocket?: MuxWebSocketFactory;
  relayPeerId?: string;
  headers?: HeadersInit;
  onGatewayState?: (available: boolean) => void;
  onStreamError?: (error: unknown) => void;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export interface StreamEnd {
  reason: "eof" | "http" | "error" | "abort" | "capacity";
  bytes?: number;
  status?: number;
  retryAfterMs?: number;
  error?: unknown;
}

export interface TransportClient {
  request?(path: string, init?: RequestInit, local?: boolean): Promise<Response>;
  json<T>(method: HttpMethod, path: string, body?: unknown, opts?: { signal?: AbortSignal; timeoutMs?: number | null; callerTabId?: string; keepalive?: boolean }): Promise<T>;
  localJson<T>(method: string, path: string, body?: unknown, opts?: { signal?: AbortSignal; timeoutMs?: number | null; callerTabId?: string }): Promise<T>;
  upload<T>(path: string, form: FormData, opts?: { signal?: AbortSignal }): Promise<T>;
  subscribe(stream: string, onEvent: (name: string, data: unknown) => void | Promise<void>, opts?: { signal?: AbortSignal; onEnd?: (end: StreamEnd) => void; raw?: boolean; local?: boolean; requireEventStream?: boolean; onActivity?: () => void; onStarting?: () => void; onReady?: () => void }): Unsubscribe;
  currentToken(): string | null;
  origin(): string;
}

export class TransportError extends Error {
  constructor(
    public status: number,
    public path: string,
    public body: string,
    public retryAfterMs?: number,
  ) {
    super(`${path} → HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "WebApiError";
  }
}

export { TransportError as WebApiError };

export class InvalidJsonResponseError extends TransportError {
  constructor(status: number, path: string, body: string, public contentType: string | null) {
    super(status, path, body);
    this.name = "InvalidJsonResponseError";
    this.message = `${path} → invalid daemon JSON response (${contentType ?? "missing content type"})`;
  }
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType?.split(";")[0].trim().toLowerCase() === "application/json";
}

export function decodeTransportResponse<T>(status: number, path: string, text: string, contentType: string | null, promptResponse = true): T {
  let value: unknown;
  let parsed = false;
  try { value = JSON.parse(text); parsed = true; } catch {}
  const promptMissing = promptResponse && status === 409 && path.endsWith("/prompt/respond")
    && typeof value === "object" && value !== null
    && "ok" in value && value.ok === false
    && "reason" in value && value.reason === "prompt_not_on_screen";
  if ((status < 200 || status >= 300) && !promptMissing) throw new TransportError(status, path, text);
  if (!isJsonContentType(contentType) || !parsed) {
    throw new InvalidJsonResponseError(status, path, text, contentType);
  }
  return value as T;
}

export function createTransportClient(options: TransportOptions): TransportClient {
  let client: TransportClient;
  const startup = createStartupLoading((...args) => client.subscribe(...args));
  const localStartup = options.relayPeerId
    ? createStartupLoading((path, handler, init) => client.subscribe(path, handler, { ...init, local: true }))
    : startup;
  const url = new URL(options.origin);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) throw new Error("Explicit daemon HTTP origin required");
  const origin = url.origin;
  const fetcher: NonNullable<TransportOptions["fetch"]> = (input, init) => (options.fetch ?? browserFetch)(input, init);
  const resolvePath = (path: string) => {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
      throw new Error("Daemon path must be origin-relative");
    }
    return `${origin}${path}`;
  };
  const localFetch = async (path: string, init: RequestInit = {}) => {
    const target = resolvePath(path);
    const headers = new Headers(options.headers);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    const token = typeof options.token === "function" ? options.token() : options.token;
    if (!token) throw new Error("Daemon bearer token required");
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("X-CodeTerm-Client-Id", streamClientId);
    if (!(init.body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    try {
      const response = await fetcher(target, { ...init, credentials: "omit", headers });
      options.onGatewayState?.(true);
      return response;
    } catch (error) {
      const notDispatched = error instanceof TransportError && "dispatched" in error && error.dispatched === false;
      if (!init.signal?.aborted && !notDispatched) options.onGatewayState?.(false);
      throw error;
    }
  };
  const perform = async (path: string, init: RequestInit = {}, local = false) => {
    resolvePath(path);
    let response: Response;
    if (local || !options.relayPeerId) response = await localFetch(path, { ...init, signal: init.signal });
    else {
      const body = typeof init.body === "string" && init.body.length ? JSON.parse(init.body) : null;
      response = await localFetch("/api/mesh/relay-to", {
        ...init,
        method: "POST", signal: init.signal, headers: init.headers,
        body: JSON.stringify({ target_instance_id: options.relayPeerId, method: (init.method ?? "GET").toUpperCase(), path, body }),
      });
      if (response.ok) {
        const relay = decodeTransportResponse<{ ok: boolean; status: number; data: unknown; error?: string }>(
          response.status, "/api/mesh/relay-to", await response.text(), response.headers.get("content-type"), false,
        );
        response = new Response(relay.data == null ? relay.error ?? "" : JSON.stringify(relay.data), {
          status: relay.status || (relay.ok ? 200 : 502), headers: { "Content-Type": "application/json" },
        });
      }
    }
    return response;
  };

  const afterStartup = async (path: string, init: RequestInit, local: boolean, hold: () => Promise<void>) => {
    const response = await perform(path, init, local);
    if (response.status !== 503) return response;
    if (typeof ReadableStream !== "undefined" && init.body instanceof ReadableStream) return response;
    const value: unknown = await response.clone().json().catch(() => null);
    const read = ["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase());
    // A mutation may proceed again only when the early router proves no handler ran.
    const area = startingSubsystem(response, value, !read);
    if (!area) return response;
    const previous = hold();
    await response.body?.cancel();
    await previous;
    await (local || area === "mesh" ? localStartup : startup).wait(area, init.signal ?? undefined);
    return perform(path, init, local);
  };

  const mutations = createStartupMutations();
  const tracked = (path: string, init: RequestInit = {}, local = false): Promise<Response> => mutations.run(
    startupMutationKey(path, init, options.relayPeerId, local),
    hold => afterStartup(path, init, local, hold),
    init.signal,
  );

  const json = async <T>(method: string, path: string, body: unknown, init: MuxRequestInit = {}, local = false) => {
    const response = await tracked(path, { ...init, method, body: body === undefined ? undefined : JSON.stringify(body) }, local);
    const parsed = response.status >= 200 && response.status < 300 && isJsonContentType(response.headers.get("content-type"))
      ? await parsedMuxJson(response) : null;
    if (parsed) return parsed.value as T;
    const text = await response.text();
    return decodeTransportResponse<T>(response.status, path, text, response.headers.get("content-type"), !local);
  };
  client = {
    request: tracked,
    origin: () => origin,
    currentToken: () => typeof options.token === "function" ? options.token() : options.token,
    json: (method, path, body, opts) => withRestRequestSignal(method, path, opts, (signal) => json(method, path, body, {
      ...(opts?.keepalive ? { keepalive: true } : {}), signal, [MUX_REQUEST_TIMEOUT]: opts?.timeoutMs, headers: opts?.callerTabId ? { "X-CodeTerm-Tab-Id": opts.callerTabId } : undefined,
    })),
    localJson: (method, path, body, opts) => withRestRequestSignal(method, path, opts, (signal) => json(method, path, body, {
      signal, [MUX_REQUEST_TIMEOUT]: opts?.timeoutMs, headers: opts?.callerTabId ? { "X-CodeTerm-Tab-Id": opts.callerTabId } : undefined,
    }, true)),
    async upload<T>(path: string, form: FormData, opts?: { signal?: AbortSignal }): Promise<T> {
      const response = await tracked(path, { method: "POST", body: form, signal: opts?.signal }, true);
      const text = await response.text();
      return decodeTransportResponse<T>(response.status, path, text, response.headers.get("content-type"));
    },
    subscribe(path, handler, init = {}) {
      resolvePath(path);
      const controller = new AbortController();
      let cleaned = false;
      const abort = () => controller.abort(init.signal?.reason);
      if (init.signal?.aborted) abort();
      else init.signal?.addEventListener("abort", abort, { once: true });
      const done = (async () => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let end: StreamEnd = { reason: "eof" };
        const cancelReader = () => { void reader?.cancel().catch(() => {}); };
        controller.signal.addEventListener("abort", cancelReader, { once: true });
        try {
          const streamPath = options.relayPeerId && !init.local
            ? `/api/mesh/relay-stream?${new URLSearchParams({ peer: options.relayPeerId, path })}` : path;
          const streamRequest: MuxRequestInit = { headers: { Accept: "text/event-stream", "X-CodeTerm-Client-Id": streamClientId }, signal: controller.signal, [MUX_CAPACITY_WAIT]: init.onStarting };
          const fetchStream = () => localFetch(streamPath, streamRequest);
          let response = await fetchStream();
          if (response.status === 503 && path !== "/api/startup/events") {
            const value: unknown = await response.clone().json().catch(() => null);
            const area = startingSubsystem(response, value);
            if (area) {
              init.onStarting?.();
              await response.body?.cancel();
              await (area === "mesh" ? localStartup : startup).wait(area, controller.signal);
              response = await fetchStream();
            }
          }
          if (!response.ok) {
            throw new TransportError(
              response.status,
              path,
              await response.text(),
              parseRetryAfterMs(response.headers.get("retry-after")),
            );
          }
          if (init.requireEventStream && response.headers.get("content-type")?.split(";")[0] !== "text/event-stream") {
            await response.body?.cancel();
            throw new Error("Daemon response is not an event stream");
          }
          if (!response.body) throw new Error("Daemon SSE response has no body");
          if (!controller.signal.aborted) init.onReady?.();
          reader = response.body.getReader();
          if (controller.signal.aborted) await reader.cancel();
          const accumulator = new SseAccumulator();
          while (!controller.signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done || controller.signal.aborted) break;
            init.onActivity?.();
            await accumulator.push(chunk.value, async (frame, bytes) => {
              const message = parseSseFrame(frame, bytes);
              if (message && !controller.signal.aborted) {
                let data: unknown = message.data;
                try { data = JSON.parse(message.data); } catch {}
                if (!init.raw && typeof data === "object" && data !== null && "event_type" in data && typeof data.event_type === "string" && "data" in data) {
                  await handler(data.event_type, data.data);
                } else await handler(message.event, data);
              }
            });
          }
          accumulator.finish();
        } catch (error) {
          if (controller.signal.aborted) end = { reason: "abort", error: controller.signal.reason };
          else {
            end = error instanceof SseCapacityError ? { reason: "capacity", bytes: error.bytes }
              : error instanceof TransportError && !("retryable" in error && error.retryable === true)
              ? { reason: "http", status: error.status, retryAfterMs: error.retryAfterMs, error }
              : { reason: "error", error };
            if (error instanceof SseCapacityError && !init.onEnd) {
              if (options.onStreamError) options.onStreamError(error);
              else console.warn("Daemon SSE subscription exceeded capacity", error);
            }
            if (!init.onEnd && !(error instanceof SseCapacityError)) throw error;
          }
        } finally {
          await reader?.cancel().catch(() => {});
          reader?.releaseLock();
          controller.signal.removeEventListener("abort", cancelReader);
          init.signal?.removeEventListener("abort", abort);
          const finalEnd = controller.signal.aborted ? { reason: "abort" as const, error: controller.signal.reason } : end;
          controller.abort();
          if (!cleaned) init.onEnd?.(finalEnd);
        }
      })();
      void done.catch((error: unknown) => {
        if (options.onStreamError) options.onStreamError(error);
        else console.warn("Daemon SSE subscription failed", error);
      });
      return () => { cleaned = true; controller.abort(); };
    },
  };
  return client;
}

import { linkAbortSignals } from "./abortLink";

/** A daemon response already read to its end: no live Response, body stream or request signal outlives it. */
export interface SettledResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly bytes: ArrayBuffer;
  text(): string;
  json(): unknown;
}

type FetchPort = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Reads `response` to its end. A read that fails leaves the body errored, never open, so nothing is left to cancel. */
export async function settleResponse(response: Response): Promise<SettledResponse> {
  const bytes = await response.arrayBuffer();
  const { status, ok } = response;
  return {
    status, ok, headers: new Headers(response.headers), bytes,
    text: () => new TextDecoder().decode(bytes),
    json() { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; },
  };
}

const NULL_BODY_STATUS = new Set([204, 205, 304]);

/** Drains `response` and returns an equivalent bytes-backed one: no body stream stays readable for a caller that never reads it. */
export async function bufferedResponse(response: Response): Promise<Response> {
  const settled = await settleResponse(response);
  return new Response(NULL_BODY_STATUS.has(settled.status) ? null : settled.bytes, {
    status: settled.status, statusText: response.statusText, headers: settled.headers,
  });
}

/** Whether a request asks for an event stream, which its subscriber reads and cancels itself. */
export function isEventStreamRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  return headers.get("accept")?.includes("text/event-stream") === true;
}

/**
 * One fetch read to its end by `read`. The engine only ever sees a per-call signal, aborted once the body is complete,
 * so WebKit's request signal never stays following a caller's signal.
 */
async function settle<T>(fetcher: FetchPort, input: RequestInfo | URL, init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> {
  if (!init.signal) return read(await fetcher(input, init));
  const link = linkAbortSignals([init.signal]);
  try {
    return await read(await fetcher(input, { ...init, signal: link.signal }));
  } finally {
    link.release();
    if (!link.signal.aborted) link.controller.abort(new DOMException("The request settled.", "AbortError"));
  }
}

export function settledFetch(fetcher: FetchPort, input: RequestInfo | URL, init: RequestInit = {}): Promise<SettledResponse> {
  return settle(fetcher, input, init, settleResponse);
}

/** A native fetch for an ordinary call: settled like settledFetch, returned as a bytes-backed Response. */
export function bufferedFetch(fetcher: FetchPort, input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  return settle(fetcher, input, init, bufferedResponse);
}

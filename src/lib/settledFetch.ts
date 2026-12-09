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

/** Reads `response` to its end; a body that fails mid-read is cancelled so its stream never stays open. */
export async function settleResponse(response: Response): Promise<SettledResponse> {
  let bytes: ArrayBuffer;
  try {
    bytes = await response.arrayBuffer();
  } catch (error) {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
    throw error;
  }
  const { status, ok } = response;
  return {
    status, ok, headers: new Headers(response.headers), bytes,
    text: () => new TextDecoder().decode(bytes),
    json() { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; },
  };
}

/**
 * One native fetch read to its end. The engine only ever sees a per-call signal, aborted once the body is complete,
 * so WebKit's request signal never stays following a caller's signal.
 */
export async function settledFetch(fetcher: FetchPort, input: RequestInfo | URL, init: RequestInit = {}): Promise<SettledResponse> {
  if (!init.signal) return settleResponse(await fetcher(input, init));
  const link = linkAbortSignals([init.signal]);
  try {
    return await settleResponse(await fetcher(input, { ...init, signal: link.signal }));
  } finally {
    link.release();
    if (!link.signal.aborted) link.controller.abort(new DOMException("The request settled.", "AbortError"));
  }
}

import { afterEach, describe, expect, it } from "vitest";
import { __resetStreamMuxesForTest, __streamMuxesIdleForTest, withStreamMux } from "./streamMux";
import type { TransportOptions } from "./transportClient";
import { longLivedSignal as lifetime } from "./signalProbe.testSupport";

interface Posted { id: string; init: RequestInit; ack: Response }

/** One mux over a fake daemon: records each control POST, its engine signal and the ack Response it returned. */
function fixture() {
  const posted: Posted[] = [];
  const waiting: Array<(post: Posted) => void> = [];
  let carrier!: ReadableStreamDefaultController<Uint8Array>;
  let status = 202;
  const fetch: NonNullable<TransportOptions["fetch"]> = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/stream-mux") {
      return new Response(new ReadableStream<Uint8Array>({ start(value) { carrier = value; } }), { headers: { "Content-Type": "text/event-stream" } });
    }
    const parts = url.pathname.split("/");
    if (init.method === "DELETE") return Response.json({ accepted: true });
    const ack = status === 202 ? Response.json({ accepted: true }, { status })
      : new Response('{"error":"gone"}', { status, headers: { "content-type": "application/json" } });
    const post = { id: parts[5], init, ack };
    posted.push(post); waiting.shift()?.(post);
    return ack;
  };
  const client = withStreamMux({ origin: "http://lifecycle.fixture", token: "fixture-token", fetch });
  const push = (value: unknown) => carrier.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
  let cursor = 0;
  return {
    client, posted,
    ackStatus(value: number) { status = value; },
    next(): Promise<Posted> { const post = posted[cursor++]; return post ? Promise.resolve(post) : new Promise(resolve => waiting.push(resolve)); },
    head(post: Posted) { push({ channel: post.id, open: true, status: 200, headers: [["content-type", "application/json"]] }); },
    chunk(post: Posted, text: string) { push({ channel: post.id, chunk: text, enc: "utf8" }); },
    json(post: Posted, value: unknown) { push({ channel: post.id, json: value }); },
    end(post: Posted) { push({ channel: post.id, end: { reason: "eof" } }); },
    reply(post: Posted, text: string) { this.head(post); this.chunk(post, text); this.end(post); },
  };
}


afterEach(() => { __resetStreamMuxesForTest(); });

describe("mux request lifecycle", () => {
  it("consumes every ack and aborts the engine signal of each control POST once it settled", async () => {
    const f = fixture();
    const reads = [f.client.localJson("GET", "/api/one"), f.client.localJson("GET", "/api/two")];
    for (const _ of reads) f.reply(await f.next(), '{"ok":true}');
    await expect(Promise.all(reads)).resolves.toEqual([{ ok: true }, { ok: true }]);
    for (const post of f.posted) {
      expect(post.ack.bodyUsed).toBe(true);
      expect(post.init.signal?.aborted).toBe(true);
    }
  });

  it("hands a finished request's bytes to its body, so a read after the request settled still completes", async () => {
    const f = fixture();
    const response = f.client.request!("/api/status-only");
    const post = await f.next();
    f.reply(post, '{"large":"payload"}');
    const received = await response;
    expect(received.ok).toBe(true);
    await __streamMuxesIdleForTest();
    const reader = received.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('{"large":"payload"}');
    expect((await reader.read()).done).toBe(true);
  });

  it("closes a JSON frame body once its value is taken and still serializes it for a later raw read", async () => {
    const f = fixture();
    const taken = f.client.request!("/api/json-taken");
    const takenPost = await f.next();
    f.head(takenPost); f.json(takenPost, { ok: true }); f.end(takenPost);
    const response = await taken;
    await expect(response.json()).resolves.toEqual({ ok: true });
    const closed = await response.body!.getReader().read();
    expect(closed.done).toBe(true);

    const raw = f.client.request!("/api/json-raw");
    const rawPost = await f.next();
    f.head(rawPost); f.json(rawPost, { large: "payload" }); f.end(rawPost);
    const unread = await raw;
    await __streamMuxesIdleForTest();
    await expect(unread.text()).resolves.toBe('{"large":"payload"}');
  });

  it("streams a chunked JSON body larger than the per-request buffer to JSON readers", async () => {
    const f = fixture();
    const value = { large: "x".repeat(600 * 1024) };
    const text = JSON.stringify(value);
    const send = async () => {
      const post = await f.next();
      f.head(post);
      for (let at = 0; at < text.length; at += 60 * 1024) f.chunk(post, text.slice(at, at + 60 * 1024));
      f.end(post);
    };
    const viaJson = f.client.json("GET", "/api/large-json");
    await send();
    await expect(viaJson).resolves.toEqual(value);
    const viaRequest = f.client.request!("/api/large-raw").then(response => response.json());
    await send();
    await expect(viaRequest).resolves.toEqual(value);
  });

  it("keeps every byte in order when a partial read spans the end of the request", async () => {
    const f = fixture();
    const response = f.client.request!("/api/partial");
    const post = await f.next();
    f.head(post);
    for (const part of ["a", "b", "c"]) f.chunk(post, part);
    const reader = (await response).body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value, { stream: true });
    for (const part of ["d", "e"]) f.chunk(post, part);
    text += decoder.decode((await reader.read()).value, { stream: true });
    f.chunk(post, "f"); f.end(post);
    for (let next = await reader.read(); !next.done; next = await reader.read()) text += decoder.decode(next.value, { stream: true });
    expect(text).toBe("abcdef");
  });

  it("leaves no listener on a long-lived caller signal after success, refusal, error status and abort", async () => {
    const f = fixture();
    const owner = lifetime();
    const ok = f.client.json("GET", "/api/ok", undefined, { signal: owner.signal });
    f.reply(await f.next(), '{"ok":true}');
    await ok;

    for (const refusal of [409, 503]) {
      f.ackStatus(refusal);
      await expect(f.client.json("GET", "/api/refused", undefined, { signal: owner.signal, timeoutMs: null })).rejects.toThrow();
      await f.next();
    }
    f.ackStatus(202);

    const abandon = lifetime();
    const abandoned = f.client.json("GET", "/api/abandoned", undefined, { signal: abandon.signal });
    await f.next();
    abandon.controller.abort();
    await expect(abandoned).rejects.toThrow();

    const viaOwner = f.client.request!("/api/raw", { signal: owner.signal });
    f.reply(await f.next(), "{}");
    await (await viaOwner).text();
    await __streamMuxesIdleForTest();
    expect(owner.attached()).toBe(0);
    expect(abandon.attached()).toBe(0);
  });
});

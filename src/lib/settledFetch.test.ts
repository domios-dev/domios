import { describe, expect, it } from "vitest";
import { linkAbortSignals, withLinkedSignal } from "./abortLink";
import { bufferedFetch, bufferedResponse, settledFetch } from "./settledFetch";
import { longLivedSignal as parent } from "./signalProbe.testSupport";

describe("signal links", () => {
  it("follow every source while linked and leave none attached once released", () => {
    const first = parent(), second = parent();
    const link = linkAbortSignals([first.signal, undefined, second.signal]);
    expect(first.attached() + second.attached()).toBe(2);
    second.controller.abort("stop");
    expect(link.signal.reason).toBe("stop");
    link.release(); link.release();
    expect(first.attached() + second.attached()).toBe(0);
  });

  it("start aborted from an already aborted source without attaching to it", () => {
    const source = parent();
    source.controller.abort("gone");
    const link = linkAbortSignals([source.signal]);
    expect(link.signal.aborted).toBe(true);
    expect(source.attached()).toBe(0);
  });

  it("detach from a long-lived source whether the linked call resolves or throws", async () => {
    const source = parent();
    await withLinkedSignal([source.signal], async () => "ok");
    await expect(withLinkedSignal([source.signal], async () => { throw new Error("failed"); })).rejects.toThrow("failed");
    expect(source.attached()).toBe(0);
    source.controller.abort();
  });
});

describe("settled native fetch", () => {
  it("reads the body to its end and aborts its per-call signal once settled", async () => {
    const caller = parent();
    const seen: AbortSignal[] = [];
    let response!: Response;
    const settled = await settledFetch(async (_input, init) => {
      seen.push(init!.signal!);
      response = new Response('{"accepted":true}', { status: 202, headers: { "content-type": "application/json" } });
      return response;
    }, "http://daemon/api/x", { method: "POST", signal: caller.signal });
    expect(settled.status).toBe(202);
    expect(settled.json()).toEqual({ accepted: true });
    expect(settled.headers.get("content-type")).toBe("application/json");
    expect(response.bodyUsed).toBe(true);
    expect(seen[0]).not.toBe(caller.signal);
    expect(seen[0].aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(caller.attached()).toBe(0);
  });

  it("passes no signal to the engine when the caller has none", async () => {
    let signal: AbortSignal | null | undefined = null;
    const settled = await settledFetch(async (_input, init) => { signal = init?.signal; return new Response("x"); }, "http://daemon/api/x");
    expect(signal).toBeUndefined();
    expect(settled.text()).toBe("x");
  });

  it("rejects a body that fails mid-read, aborts its per-call signal and detaches the caller", async () => {
    const caller = parent();
    let engine!: AbortSignal;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error("torn")); } });
    await expect(settledFetch(async (_input, init) => { engine = init!.signal!; return new Response(body); },
      "http://daemon/api/x", { signal: caller.signal })).rejects.toThrow();
    expect(engine.aborted).toBe(true);
    expect(caller.attached()).toBe(0);
  });

  it("hands ordinary callers a drained, bytes-backed Response with the same status, headers and bytes", async () => {
    const caller = parent();
    let original!: Response, engine!: AbortSignal;
    const response = await bufferedFetch(async (_input, init) => {
      engine = init!.signal!;
      original = new Response('{"plan":1}', { status: 409, headers: { etag: "v1" } });
      return original;
    }, "http://daemon/api/plans", { signal: caller.signal });
    expect(original.bodyUsed).toBe(true);
    expect(engine.aborted).toBe(true);
    expect(caller.attached()).toBe(0);
    expect(response.status).toBe(409);
    expect(response.headers.get("etag")).toBe("v1");
    expect(await response.json()).toEqual({ plan: 1 });
    const empty = await bufferedResponse(new Response(null, { status: 204 }));
    expect(empty.status).toBe(204);
    expect(empty.body).toBeNull();
  });

  it("forwards a caller abort to the engine and detaches when the fetch rejects", async () => {
    const caller = parent();
    const fetched = settledFetch((_input, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }), "http://daemon/api/x", { signal: caller.signal });
    caller.controller.abort(new DOMException("left", "AbortError"));
    await expect(fetched).rejects.toMatchObject({ name: "AbortError", message: "left" });
    expect(caller.attached()).toBe(0);
  });
});

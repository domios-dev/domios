import { describe, expect, it } from "vitest";
import { linkAbortSignals, withLinkedSignal } from "./abortLink";
import { settledFetch } from "./settledFetch";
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

  it("cancels a body that fails mid-read and still detaches the caller", async () => {
    const caller = parent();
    let cancelled = false;
    const response = {
      bodyUsed: false,
      body: { cancel: async () => { cancelled = true; } },
      arrayBuffer: () => Promise.reject(new Error("torn")),
    } as unknown as Response;
    await expect(settledFetch(async () => response, "http://daemon/api/x", { signal: caller.signal })).rejects.toThrow("torn");
    expect(cancelled).toBe(true);
    expect(caller.attached()).toBe(0);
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

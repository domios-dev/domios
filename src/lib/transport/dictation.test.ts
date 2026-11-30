import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureDaemonTransport } from "../daemonBootstrap";
import { clearRelayTarget, setRelayTarget } from "../webApi";
import { createDictationTransport, remoteDictationUnavailable } from "./dictation";

const SESSION = "a2a9f17e-cb7c-4ba1-9a1b-7099ae215153";

interface RecordedRequest {
  url: string;
  body: BodyInit | null | undefined;
}

describe("dictation transport over mesh", () => {
  const originalFetch = globalThis.fetch;
  const originalSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
  let calls: RecordedRequest[] = [];

  beforeEach(() => {
    calls = [];
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    clearRelayTarget();
    configureDaemonTransport({ origin: window.location.origin, token: "local-owner-token" });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body });
      if (url.endsWith("/api/dictation/start")) {
        return Response.json({ state: "ready" });
      }
      if (url.includes("/frame/")) {
        return Response.json({ session: SESSION, sequence: 1, committed: "", provisional: "hello", final: false });
      }
      if (url.includes("/finish/")) {
        return Response.json({ session: SESSION, sequence: 2, committed: "hello world", provisional: "", final: true });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
  });

  afterEach(() => {
    clearRelayTarget();
    globalThis.fetch = originalFetch;
    if (originalSecure) Object.defineProperty(window, "isSecureContext", originalSecure);
  });

  it("sends live dictation directly to the local daemon when viewing a relayed mesh peer", async () => {
    setRelayTarget("peer-vps", "VPS");
    expect(remoteDictationUnavailable("remote-tab-1")).toBeNull();

    const transport = createDictationTransport(SESSION, "remote-tab-1");
    expect(await transport.start()).toEqual({ state: "ready" });
    const frame = await transport.frame(1, new ArrayBuffer(4), new AbortController().signal);
    expect(frame.update.provisional).toBe("hello");
    const done = await transport.finish(2, new AbortController().signal);
    expect(done.update.committed).toBe("hello world");

    expect(calls.map(c => c.url)).toEqual([
      `${window.location.origin}/api/dictation/start`,
      `${window.location.origin}/api/dictation/${SESSION}/frame/1`,
      `${window.location.origin}/api/dictation/${SESSION}/finish/2`,
    ]);
    expect(calls.every(c => !c.url.includes("/api/mesh/relay"))).toBe(true);
    expect(JSON.parse(String(calls[0].body))).toEqual({
      session: SESSION,
      tabId: "remote-tab-1",
      remotePeerId: "peer-vps",
    });
  });

  it("normalizes composite mesh tab ids to local-host dictation with remotePeerId", async () => {
    expect(remoteDictationUnavailable("mesh:peer-mac/tab-42")).toBeNull();
    const transport = createDictationTransport(SESSION, "mesh:peer-mac/tab-42");
    expect(await transport.start()).toEqual({ state: "ready" });
    expect(calls[0].url).toBe(`${window.location.origin}/api/dictation/start`);
    expect(JSON.parse(String(calls[0].body))).toEqual({
      session: SESSION,
      tabId: "tab-42",
      remotePeerId: "peer-mac",
    });
  });

  it("keeps local tabs free of remotePeerId", async () => {
    expect(remoteDictationUnavailable("local-tab")).toBeNull();
    const transport = createDictationTransport(SESSION, "local-tab");
    expect(await transport.start()).toEqual({ state: "ready" });
    expect(JSON.parse(String(calls[0].body))).toEqual({
      session: SESSION,
      tabId: "local-tab",
    });
  });

  it("aborts cleanly if the active relay peer changes mid-recording", async () => {
    setRelayTarget("peer-vps", "VPS");
    const transport = createDictationTransport(SESSION, "remote-tab-1");
    expect(await transport.start()).toEqual({ state: "ready" });

    setRelayTarget("peer-mac", "Mac");
    await expect(transport.frame(1, new ArrayBuffer(4), new AbortController().signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(calls).toHaveLength(1);

    await transport.cancel();
    expect(calls[1].url).toBe(`${window.location.origin}/api/dictation/${SESSION}/cancel`);
  });

  it("refuses insecure web origins and malformed remote tab ids", () => {
    expect(remoteDictationUnavailable("mesh:broken")).toContain("Invalid remote");
    expect(() => createDictationTransport(SESSION, "mesh:broken")).toThrow("Invalid remote");

    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    expect(remoteDictationUnavailable("local-tab")).toContain("HTTPS");
    expect(() => createDictationTransport(SESSION, "local-tab")).toThrow("HTTPS");
  });
});

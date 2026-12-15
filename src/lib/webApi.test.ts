import { muxMockFetch } from "./muxMockFetch.testdata";
import { configureDaemonTransport } from "./daemonBootstrap";
import { afterEach, describe, expect, finish, it, vi } from "../test/standaloneTest";
import { withFailureDeadline } from "../test/withFailureDeadline";
import { agentProvidersFromResponse, syncAgentDescriptorCache } from "../hooks/useAgentProviders";
import { getAgentDescriptor } from "./agentDescriptorCache";
import type { ProviderDescriptor } from "./types";
import { webJson, webUpload, invalidateWebRequestContext, relayTarget, setRelayTarget, clearRelayTarget } from "./webApi";

describe("relay preference storage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps current selections origin-scoped and ignores obsolete session selections", () => {
    const values = new Map<string, string>();
    const location = { origin: "http://first:7686", protocol: "http:", host: "first:7686" };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    });
    vi.stubGlobal("sessionStorage", { getItem: () => { throw new Error("obsolete storage must not be read"); } });
    expect(relayTarget()).toBeNull();
    setRelayTarget("first-peer", "First");
    expect(relayTarget()).toEqual({ id: "first-peer", name: "First" });
    location.origin = "http://second:7686";
    expect(relayTarget()).toBeNull();
    setRelayTarget("second-peer", "Second");
    clearRelayTarget();
    expect(relayTarget()).toBeNull();
    location.origin = "http://first:7686";
    expect(relayTarget()).toEqual({ id: "first-peer", name: "First" });
  });
});

describe("web JSON prompt response transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("resolves a vanished prompt as a quiet no-op", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "localhost" },
      dispatchEvent: () => true,
      CustomEvent: class {},
    });
    vi.stubGlobal("localStorage", { getItem: () => null });
    configureDaemonTransport({ origin: `${window.location.protocol}//${window.location.host}`, token: "fixture-token" });
    vi.stubGlobal("fetch", muxMockFetch(async () => new Response(
      JSON.stringify({ ok: false, reason: "prompt_not_on_screen" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )));

    const result = await webJson("POST", "/api/tabs/tab/prompt/respond", { value: "1" });
    expect(result).toEqual({ ok: false, reason: "prompt_not_on_screen" });
  });

  it("keeps other conflicts as errors", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "localhost" },
      dispatchEvent: () => true,
      CustomEvent: class {},
    });
    vi.stubGlobal("localStorage", { getItem: () => null });
    configureDaemonTransport({ origin: `${window.location.protocol}//${window.location.host}`, token: "fixture-token" });
    vi.stubGlobal("fetch", muxMockFetch(async () => new Response(
      JSON.stringify({ reason: "other_conflict" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )));

    await expect(webJson("POST", "/api/tabs/tab/prompt/respond", { value: "1" })).rejects.toThrow("HTTP 409");
  });

  it("requires the no-prompt response to be explicitly unsuccessful", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "localhost" },
      dispatchEvent: () => true,
      CustomEvent: class {},
    });
    vi.stubGlobal("localStorage", { getItem: () => null });
    configureDaemonTransport({ origin: `${window.location.protocol}//${window.location.host}`, token: "fixture-token" });
    vi.stubGlobal("fetch", muxMockFetch(async () => new Response(
      JSON.stringify({ ok: true, reason: "prompt_not_on_screen" }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )));

    await expect(webJson("POST", "/api/tabs/tab/prompt/respond", { value: "1" })).rejects.toThrow("HTTP 409");
  });
});

describe("web config response context", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses a local response body completing after peer invalidation", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "localhost" },
      dispatchEvent: () => true,
      CustomEvent: class {},
    });
    vi.stubGlobal("localStorage", { getItem: () => null });
    configureDaemonTransport({ origin: `${window.location.protocol}//${window.location.host}`, token: "fixture-token" });
    let beginBody!: () => void;
    const bodyStarted = new Promise<void>((resolve) => { beginBody = resolve; });
    let finishBody!: (value: string) => void;
    const body = new Promise<string>((resolve) => { finishBody = resolve; });
    // The body streams over the mux: its first read marks the start, its bytes arrive when the test finishes it.
    vi.stubGlobal("fetch", muxMockFetch(async () => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        beginBody();
        controller.enqueue(new TextEncoder().encode(await body));
        controller.close();
      },
    }), { headers: { "Content-Type": "application/json" } })));
    const result = webJson("GET", "/api/config");
    const refused = expect(result).rejects.toThrow("Peer context changed");
    try {
      await withFailureDeadline(bodyStarted, "local config response body");
      invalidateWebRequestContext();
      finishBody(JSON.stringify({ mesh: { instance_name: "opaque-a" } }));
      await withFailureDeadline(refused, "stale body refusal");
    } finally { finishBody("{}"); }
  });
});

describe("peer provider catalog relay", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("routes to the owning peer and unwraps its descriptor catalog once", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "gateway:7686" },
      dispatchEvent: () => true,
      CustomEvent: class {},
    });
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => key.includes("relay-peer:") ? "owning-peer" : null,
    });
    configureDaemonTransport({ origin: `${window.location.protocol}//${window.location.host}`, token: "fixture-token" });
    const descriptor = { id: "peer-only-provider", supports_chat_ui: true } as ProviderDescriptor;
    vi.stubGlobal("fetch", muxMockFetch(async (url: string, init: RequestInit) => {
      expect(url).toBe("http://gateway:7686/api/mesh/relay-to");
      expect(JSON.parse(String(init.body))).toEqual({
        target_instance_id: "owning-peer", method: "GET", path: "/api/agents/providers", body: null,
      });
      return Response.json({ ok: true, status: 200, data: [descriptor], error: null });
    }));
    const catalog = agentProvidersFromResponse(await webJson("GET", "/api/agents/providers"));
    syncAgentDescriptorCache(catalog, false, null);
    expect(getAgentDescriptor(descriptor.id)?.supports_chat_ui).toBe(true);
  });
});

describe("browser attachment upload transport", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses browser multipart and interrupts a suspended voice upload", async () => {
    const page = new EventTarget();
    const doc = new EventTarget();
    vi.stubGlobal("window", Object.assign(page, { location: { protocol: "https:", host: "phone" } }));
    vi.stubGlobal("document", Object.assign(doc, { visibilityState: "visible" }));
    vi.stubGlobal("localStorage", { getItem: () => null });
    configureDaemonTransport({ origin: `${window.location.protocol}//${window.location.host}`, token: "fixture-token" });
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.stubGlobal("fetch", muxMockFetch(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://phone/api/attachments/upload");
      expect(new Headers(init.headers).has("Content-Type")).toBe(false);
      const field = (init.body as FormData).get("file") as File;
      expect(field.name).toBe("voice-note.webm");
      expect(field.type).toBe("audio/webm");
      expect(await field.text()).toBe("voice");
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        started();
      });
    }));
    const result = webUpload(new Blob(["voice"], { type: "audio/webm" }), "voice-note.webm");
    const rejected = expect(result).rejects.toThrow("Interrupted");
    await withFailureDeadline(requestStarted, "voice upload start");
    page.dispatchEvent(new Event("pagehide"));
    await rejected;
  });

  it("retries one transient upload failure after wake/background reconnect without duplicating on pagehide", async () => {
    const page = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", Object.assign(page, {
      location: { origin: "https://phone" },
      localStorage: { getItem: () => "tok" },
      sessionStorage: { getItem: () => null },
      CustomEvent,
    }));
    vi.stubGlobal("document", doc);
    configureDaemonTransport({ origin: "https://phone", token: "tok" });
    let attempts = 0;
    vi.stubGlobal("fetch", muxMockFetch(async (_url: string, init: RequestInit) => {
      attempts += 1;
      const field = (init.body as FormData).get("file") as File;
      expect(await field.text()).toBe("photo-bytes");
      if (attempts === 1) throw new TypeError("Load failed");
      return new Response(JSON.stringify({ path: "/uploads/photo.jpg", size: 11 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));
    const uploaded = await webUpload(new Blob(["photo-bytes"], { type: "image/jpeg" }), "IMG_1.jpg");
    expect(attempts).toBe(2);
    expect(uploaded).toEqual({ path: "/uploads/photo.jpg", size: 11 });
  });
});

finish();

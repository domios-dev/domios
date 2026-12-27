import { muxMockFetch } from "./muxMockFetch.testdata";
import { afterEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);

vi.mock("./webEvents", () => ({ webListen: vi.fn(), bindWebEventsTransport: vi.fn() }));
vi.mock("./outputStream", () => ({ bindOutputStreamTransport: vi.fn() }));
vi.mock("./remoteTabEvents", () => ({ subscribeRemoteTabEvent: () => null, bindRemoteTabEventsTransport: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("./webApi");
  vi.resetModules();
});

describe("phone shell transport contracts", () => {
  it("aborting a local or mesh PDF read cancels the HTTP response transfer", async () => {
    const { configureDaemonTransport } = await import("./daemonBootstrap");
    configureDaemonTransport({ origin: window.location.origin, token: "fixture-token" });
    const { invoke } = await import("./bridge");
    for (const tabId of ["tab", "mesh:peer/tab"]) {
      let reading!: () => void;
      let cancelled!: () => void;
      const started = new Promise<void>(resolve => { reading = resolve; });
      const stopped = new Promise<void>(resolve => { cancelled = resolve; });
      const observed: { signal?: AbortSignal } = {};
      vi.stubGlobal("fetch", muxMockFetch(async (_url: string, init: RequestInit) => {
        observed.signal = init.signal ?? undefined;
        let sent = false;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new TextEncoder().encode('{"partial":'));
            } else reading();
          },
          cancel() { cancelled(); },
        }), { headers: { "Content-Type": "application/json" } });
      }));
      const controller = new AbortController();
      const result = invoke("read_local_preview_file", { tabId, path: "/work/report.pdf", kind: "document" }, controller.signal).catch((error: unknown) => error);
      await started;
      expect(observed.signal?.aborted).toBe(false);
      controller.abort();
      await stopped;
      expect(observed.signal?.aborted).toBe(true);
      expect(await result).toMatchObject({ name: "AbortError" });
    }
  });

  it("sends a JSON path sequence and preserves the returned map files", async () => {
    const files = [{ project_path: "/opaque/one", content: "opaque map" }];
    const fetch = vi.fn().mockResolvedValue(Response.json(files));
    vi.stubGlobal("fetch", muxMockFetch(fetch));
    const { invoke } = await import("./bridge");
    const { configureDaemonTransport } = await import("./daemonBootstrap");
    configureDaemonTransport({origin: window.location.origin, token: "fixture-token"});
    const paths = ["/opaque/one & two", "C:/opaque/three"];
    expect(await invoke("read_workspace_essence_maps", { projectPaths: paths })).toEqual(files);
    const [url, init] = fetch.mock.calls.find(([url]) => new URL(url).pathname === "/api/essence-maps")!;
    expect(new URL(url).pathname).toBe("/api/essence-maps");
    expect(new URL(url).search).toBe("");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ path: paths });
  });

  it("routes every integration re-check through the authenticated provider endpoint", async () => {
    const health = { integration_state: "installed", session_start_hook: true };
    const fetch = vi.fn().mockImplementation(async () => Response.json(health));
    vi.stubGlobal("fetch", muxMockFetch(fetch));
    const { checkProviderIntegration, webCapability } = await import("./bridge");
    const { setTokenFor, selfHost } = await import("./webApi");
    setTokenFor(selfHost(), "opaque-token");
    expect(webCapability("check_provider_integration")).toEqual({ supported: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await checkProviderIntegration("opaque & provider")).toEqual(health);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(url).pathname).toBe("/api/setup/hooks");
      expect(new URL(url).searchParams.get("provider")).toBe("opaque & provider");
      expect(init.method).toBe("GET");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer opaque-token");
    }
  });

  it("keeps request diagnostics out of the map failure returned to the screen", async () => {
    vi.stubGlobal("fetch", muxMockFetch(vi.fn().mockResolvedValue(new Response("opaque private path", { status: 400 }))));
    const { invoke } = await import("./bridge");
    const { configureDaemonTransport } = await import("./daemonBootstrap");
    configureDaemonTransport({origin: window.location.origin, token: "fixture-token"});
    const error = await invoke("read_workspace_essence_maps", { projectPaths: ["/opaque/private"] }).catch(value => value);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw error;
    expect(error.message).not.toContain("opaque");
    expect(error.message).not.toContain("400");
    expect(error.message).not.toContain("/api/");
  });

  it("uses the same HTTP adapter when native shell capabilities are present", async () => {
    vi.stubGlobal("window", { ...window, location: { origin: "http://127.0.0.1:7686" }, dispatchEvent: vi.fn(), CustomEvent: window.CustomEvent, __TAURI_INTERNALS__: {} });
    const fetch = vi.fn().mockResolvedValue(Response.json({ integration_state: "installed" }));
    vi.stubGlobal("fetch", muxMockFetch(fetch));
    const { configureDaemonTransport } = await import("./daemonBootstrap");
    configureDaemonTransport({origin: "http://127.0.0.1:7686", token: "desktop-token"});
    const { checkProviderIntegration } = await import("./bridge");
    await checkProviderIntegration("provider");
    expect(fetch.mock.calls.find(([url]) => new URL(url).pathname === "/api/setup/hooks")![0]).toBe("http://127.0.0.1:7686/api/setup/hooks?provider=provider");
    expect(native.invoke).not.toHaveBeenCalled();
  });
});

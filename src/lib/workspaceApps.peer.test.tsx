import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setListenForTest } from "./bridge";
import { configureDaemonTransport } from "./daemonBootstrap";
import { muxMockFetch } from "./muxMockFetch.testdata";
import { peerEventRail, type PeerEvent } from "./peerEventRail";
import { __resetStreamMuxesForTest } from "./streamMux";
import { clearRelayTarget, setRelayTarget } from "./webApi";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  bindWorkspaceApp,
  closeWorkspaceApp,
  createWorkspaceAppsClient,
  deleteSavedWorkspaceApp,
  launchWorkspaceApp,
  reloadWorkspaceApp,
  useAllApps,
  useWorkspaceApps,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
  type WorkspaceAppsClient,
} from "./workspaceApps";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-1",
    slug: null,
    workspace_id: "ws-1",
    title: "Demo App",
    description: "Demo",
    icon: "sparkles",
    saved: false,
    source: { kind: "dir", path: "/tmp/demo" },
    serve_url: "http://127.0.0.1:49000/apps/app-1/index.html", frame_url: "http://127.0.0.1:49000/apps/app-1/index.html",
    controller_tab_id: "tab-1",
    controller_tab_title: "Codex",
    scope: { kind: "tab", tab_id: "tab-1" },
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeSaved(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-1",
    slug: "demo-tool",
    workspace_id: "ws-1",
    title: "Demo Tool",
    source: { kind: "dir", path: "/tmp/demo" },
    protocol_version: 1,
    scope: { kind: "team", team_id: "team-1" },
    installed_scopes: [{ kind: "team", team_id: "team-1" }],
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

let mounted: { host: HTMLElement; root: Root } | null = null;

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
    await Promise.resolve();
  });
  return mounted.host;
}

async function unmountNode() {
  if (!mounted) return;
  await act(async () => {
    mounted!.root.unmount();
  });
  mounted.host.remove();
  mounted = null;
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  clearRelayTarget();
  __setListenForTest(async () => () => {});
});

afterEach(async () => {
  await unmountNode();
  clearRelayTarget();
  __resetWorkspaceAppsStoreForTest();
  __resetStreamMuxesForTest();
  __setListenForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("workspaceApps per-peer store keying and routing", () => {
  it("isolates store entries by peer and never leaks stale apps when switching peers", async () => {
    const localApp = makeApp({ app_id: "app-shared-id", title: "Local App", workspace_id: "ws-shared" });
    const rogApp = makeApp({ app_id: "app-shared-id", title: "ROG App", workspace_id: "ws-shared" });
    const betaApp = makeApp({ app_id: "app-beta", title: "Beta App", workspace_id: "ws-shared" });

    const listCalls: Array<{ peerId: string | null; filter: unknown }> = [];
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async (filter) => {
        listCalls.push({ peerId, filter });
        if (peerId === "peer-rog") return { active: [rogApp], saved: [] };
        if (peerId === "peer-beta") return { active: [betaApp], saved: [] };
        return { active: [localApp], saved: [] };
      }),
    }));

    let latestWorkspace: ReturnType<typeof useWorkspaceApps> | null = null;
    let latestAll: ReturnType<typeof useAllApps> | null = null;

    function Probe({ peerId }: { peerId?: string | null }) {
      latestWorkspace = useWorkspaceApps("ws-shared", true, peerId);
      latestAll = useAllApps(true, peerId);
      return null;
    }

    await renderNode(<Probe peerId="peer-rog" />);
    expect(latestWorkspace!.active.map((app) => app.title)).toEqual(["ROG App"]);
    expect(latestAll!.active.map((app) => app.title)).toEqual(["ROG App"]);

    await renderNode(<Probe peerId="peer-beta" />);
    expect(latestWorkspace!.active.map((app) => app.title)).toEqual(["Beta App"]);
    expect(latestAll!.active.map((app) => app.title)).toEqual(["Beta App"]);

    await renderNode(<Probe peerId={null} />);
    expect(latestWorkspace!.active.map((app) => app.title)).toEqual(["Local App"]);
    expect(latestAll!.active.map((app) => app.title)).toEqual(["Local App"]);

    expect(listCalls).toEqual([
      { peerId: "peer-rog", filter: "ws-shared" },
      { peerId: "peer-rog", filter: undefined },
      { peerId: "peer-beta", filter: "ws-shared" },
      { peerId: "peer-beta", filter: undefined },
      { peerId: null, filter: "ws-shared" },
      { peerId: null, filter: undefined },
    ]);
  });

  it("routes stop, bind, launch, reload, and deleteSaved strictly to the owning peer and never hits local", async () => {
    const rogApp = makeApp({ app_id: "app-rog", workspace_id: "ws-rog", controller_tab_id: "tab-1" });
    const rogBound = { ...rogApp, controller_tab_id: "tab-2", scope: { kind: "tab" as const, tab_id: "tab-2" } };
    const rogLaunched = makeApp({ app_id: "app-rog-launched", slug: "demo-tool", workspace_id: "ws-rog" });
    const rogReloaded = { ...rogApp, revision: 2 };

    const calls: Array<{ peerId: string | null; op: string; args: unknown[] }> = [];
    const makeClientFor = (peerId: string | null): Partial<WorkspaceAppsClient> => ({
      list: vi.fn(async () => {
        calls.push({ peerId, op: "list", args: [] });
        return { active: [], saved: [] };
      }),
      bind: vi.fn(async (...args) => {
        calls.push({ peerId, op: "bind", args });
        return rogBound;
      }),
      close: vi.fn(async (...args) => {
        calls.push({ peerId, op: "close", args });
      }),
      launch: vi.fn(async (...args) => {
        calls.push({ peerId, op: "launch", args });
        return rogLaunched;
      }),
      reload: vi.fn(async (...args) => {
        calls.push({ peerId, op: "reload", args });
        return rogReloaded;
      }),
      deleteSaved: vi.fn(async (...args) => {
        calls.push({ peerId, op: "deleteSaved", args });
      }),
    });

    __setWorkspaceAppsClientForTest(makeClientFor);
    __seedAllAppsForTest({ active: [makeApp({ app_id: "app-local" })], saved: [makeSaved()] });
    __seedAllAppsForTest({ active: [rogApp], saved: [makeSaved()] }, "peer-rog");

    workspaceAppsSelectionStore.openApp("ws-rog", "app-rog", "peer-rog");

    await bindWorkspaceApp("app-rog", "tab-2", { kind: "tab", tab_id: "tab-2" }, "peer-rog");
    await reloadWorkspaceApp("app-rog", "peer-rog");
    await launchWorkspaceApp("demo-tool", { kind: "team", team_id: "team-1" }, "ws-rog", "peer-rog");
    await deleteSavedWorkspaceApp("demo-tool", "ws-rog", "peer-rog");
    await closeWorkspaceApp("app-rog", "peer-rog");

    expect(calls.every((call) => call.peerId === "peer-rog")).toBe(true);
    expect(calls.some((call) => call.peerId === null)).toBe(false);
    expect(calls.filter((call) => call.op === "close")).toEqual([
      { peerId: "peer-rog", op: "close", args: ["app-rog"] },
    ]);
    expect(calls.filter((call) => call.op === "bind")).toEqual([
      { peerId: "peer-rog", op: "bind", args: ["app-rog", "tab-2", { kind: "tab", tab_id: "tab-2" }] },
    ]);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
  });

  it("keeps local list refreshes from dismissing an active remote app selection", async () => {
    const rogApp = makeApp({ app_id: "app-rog", workspace_id: "ws-rog" });
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async () => (peerId === "peer-rog" ? { active: [rogApp], saved: [] } : { active: [], saved: [] })),
    }));
    __seedAllAppsForTest({ active: [rogApp], saved: [] }, "peer-rog");
    workspaceAppsSelectionStore.openApp("ws-rog", "app-rog", "peer-rog");

    function Probe() {
      useAllApps(true);
      return null;
    }

    await renderNode(<Probe />);
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: "app-rog",
      activeAppWorkspaceId: "ws-rog",
      activeAppPeerId: "peer-rog",
    });
  });

  it("applies peerEventRail updates only to the matching peer entry", async () => {
    const peerListeners = new Map<string, Set<(event: PeerEvent) => void>>();
    vi.spyOn(peerEventRail, "observe").mockImplementation((peerId, listener) => {
      let set = peerListeners.get(peerId);
      if (!set) {
        set = new Set();
        peerListeners.set(peerId, set);
      }
      set.add(listener);
      return () => { set?.delete(listener); };
    });

    const rogInitial = makeApp({ app_id: "app-rog", title: "ROG v1", revision: 1 });
    const rogUpdated = { ...rogInitial, title: "ROG v2", revision: 2 };
    const localApp = makeApp({ app_id: "app-local", title: "Local v1" });

    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async () => (peerId === "peer-rog" ? { active: [rogInitial], saved: [] } : { active: [localApp], saved: [] })),
    }));

    let localSnap: ActiveAppInstance[] = [];
    let rogSnap: ActiveAppInstance[] = [];

    function Probe() {
      localSnap = useAllApps(true).active;
      rogSnap = useAllApps(true, "peer-rog").active;
      return null;
    }

    await renderNode(<Probe />);
    expect(localSnap.map((a) => a.title)).toEqual(["Local v1"]);
    expect(rogSnap.map((a) => a.title)).toEqual(["ROG v1"]);

    await act(async () => {
      for (const listener of peerListeners.get("peer-rog") ?? []) {
        listener({
          type: "workspace-app-updated",
          data: { app_id: "app-rog", workspace_id: "ws-1", revision: 2, instance: rogUpdated },
        });
      }
    });

    expect(rogSnap.map((a) => a.title)).toEqual(["ROG v2"]);
    expect(localSnap.map((a) => a.title)).toEqual(["Local v1"]);
  });

  it("preserves web relay mode keying and default client routing when no explicit peerId is passed", async () => {
    setRelayTarget("peer-web", "WebBox");
    const webApp = makeApp({ app_id: "app-web", title: "Web Relay App" });
    const listPeers: Array<string | null> = [];
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async () => {
        listPeers.push(peerId);
        return { active: [webApp], saved: [] };
      }),
    }));

    let snap: ActiveAppInstance[] = [];
    function Probe() {
      snap = useAllApps(true).active;
      return null;
    }

    await renderNode(<Probe />);
    expect(listPeers).toEqual([null]);
    expect(snap.map((a) => a.title)).toEqual(["Web Relay App"]);
    workspaceAppsSelectionStore.openApp("ws-1", "app-web");
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: "app-web",
      activeAppWorkspaceId: "ws-1",
    });
  });

  it("routes createWorkspaceAppsClient(peerId) through /api/mesh/relay-to while localOrigin stays local", async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchMock = muxMockFetch(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : null;
      requests.push({ url, method, body });
      if (url.includes("/api/apps/local-origin?")) {
        return new Response(JSON.stringify({ origin: "http://127.0.0.1:54321" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/mesh/relay-to")) {
        const payload = body as { method: string; path: string };
        const data = payload.method === "GET"
          ? { active: [], saved: [] }
          : payload.path.endsWith("/bind")
            ? makeApp({ app_id: "app-rog" })
            : null;
        return new Response(JSON.stringify({ ok: true, status: 200, data }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ active: [], saved: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const originUrl = window.location.origin;
    vi.stubGlobal("fetch", fetchMock);
    configureDaemonTransport({ origin: originUrl, token: "test-token" });

    const peerClient = createWorkspaceAppsClient("peer-rog");
    await peerClient.list();
    await peerClient.bind("app-rog", "tab-codex", { kind: "tab", tab_id: "tab-codex" });
    await peerClient.close("app-rog");
    const origin = await peerClient.localOrigin("peer-rog", "app-rog");

    expect(origin).toBe("http://127.0.0.1:54321");
    expect(requests.slice(0, 3).map((r) => ({ url: r.url, body: r.body }))).toEqual([
      {
        url: `${originUrl}/api/mesh/relay-to`,
        body: { target_instance_id: "peer-rog", method: "GET", path: "/api/apps", body: null },
      },
      {
        url: `${originUrl}/api/mesh/relay-to`,
        body: {
          target_instance_id: "peer-rog",
          method: "POST",
          path: "/api/apps/app-rog/bind",
          body: { controller_tab_id: "tab-codex", scope: { kind: "tab", tab_id: "tab-codex" } },
        },
      },
      {
        url: `${originUrl}/api/mesh/relay-to`,
        body: { target_instance_id: "peer-rog", method: "DELETE", path: "/api/apps/app-rog", body: null },
      },
    ]);
    expect(requests[3].url).toBe(`${originUrl}/api/apps/local-origin?peer=peer-rog&app=app-rog`);
  });
});

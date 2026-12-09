import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setListenForTest } from "../../lib/bridge";
import { setEventStreamId, signalEventStreamLost } from "../../lib/eventStreamReady";
import { peerEventRail, type PeerEvent } from "../../lib/peerEventRail";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __seedWorkspaceAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type WorkspaceAppPlacementEvent,
  type WorkspaceAppPlacementHostPayload,
  type WorkspaceAppPlacementResultPayload,
} from "../../lib/workspaceApps";
import { __resetEarlyAppEventCaptureForTest, armEarlyAppEventCapture } from "./appEarlyEventCapture";
import { nativeSurfaceKey } from "./nativeSurface/nativeSurfaceModel";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { useWorkspaceAppPlacementSync } from "./useDockHostControllers";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(id: string, title: string, workspaceId = "ws-1"): ActiveAppInstance {
  return {
    app_id: id,
    workspace_id: workspaceId,
    scope: { kind: "tab", tab_id: "tab-agent-1" },
    title,
    description: `${title} description`,
    icon: "layout",
    saved: false,
    source: { kind: "dir", path: "/tmp/app", entry: "index.html" },
    serve_url: `http://127.0.0.1:41000/apps/${id}/index.html`, frame_url: `http://127.0.0.1:41000/apps/${id}/index.html`,
    controller_tab_id: "tab-agent-1",
    controller_tab_title: "Builder",
    revision: 1,
    created_at: 1,
  };
}

describe("DockZones component behavior (Iris §7 + live placement)", () => {
  let container: HTMLDivElement;
  let root: Root;
  const placementListeners = new Set<(payload: WorkspaceAppPlacementEvent) => void>();
  const daemonListeners = new Map<string, Set<(payload: unknown) => void>>();

  beforeEach(() => {
    placementListeners.clear();
    daemonListeners.clear();
    __resetEarlyAppEventCaptureForTest();
    __setListenForTest((async (eventName, handler) => {
      if (eventName === "workspace-app-placement") {
        const fn = (payload: WorkspaceAppPlacementEvent) =>
          (handler as (event: { payload: WorkspaceAppPlacementEvent }) => void)({ payload });
        placementListeners.add(fn);
        return () => {
          placementListeners.delete(fn);
        };
      }
      const set = daemonListeners.get(eventName) ?? new Set();
      const fn = (payload: unknown) => (handler as (event: { payload: unknown }) => void)({ payload });
      set.add(fn);
      daemonListeners.set(eventName, set);
      return () => {
        set.delete(fn);
      };
    }) as Parameters<typeof __setListenForTest>[0]);
    workspaceAppWindowStore.reset();
    workspaceAppsSelectionStore.close();
    __resetWorkspaceAppsStoreForTest();
    __setWorkspaceAppsClientForTest({
      list: async () => ({ active: [], saved: [] }),
      localOrigin: async () => "http://127.0.0.1:41000",
      releaseLocalOrigin: async () => undefined,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    __setListenForTest(null);
    signalEventStreamLost();
    vi.restoreAllMocks();
    placementListeners.clear();
    daemonListeners.clear();
    __resetEarlyAppEventCaptureForTest();
  });

  function emitPlacement(event: WorkspaceAppPlacementEvent): void {
    for (const fn of placementListeners) fn(event);
  }

  function emitEvent(eventName: string, payload: unknown): void {
    for (const fn of Array.from(daemonListeners.get(eventName) ?? [])) fn(payload);
  }

  function renderHost(apps: ActiveAppInstance[]) {
    __seedAllAppsForTest({ active: apps, saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: apps, saved: [] });
    act(() => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[{ id: "ws-1", name: "Main", tabs: ["tab-chat-1"], active_tab_id: "tab-chat-1", cwd: "/tmp" }]}
          activeWorkspaceId="ws-1"
          tabs={{
            "tab-chat-1": {
              id: "tab-chat-1",
              title: "Chat",
              cwd: "/tmp",
              pty_id: null,
            } as never,
          }}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
          sidebar={<aside data-testid="test-sidebar">Sidebar</aside>}
        >
          <div data-testid="test-chat-main">Active chat content</div>
        </WorkspaceAppHostLayer>,
      );
    });
  }

  const byTestId = (id: string) =>
    document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it("keeps the exact iframe DOM node identity when hiding, unhiding, and moving across all 4 zones", () => {
    const appA = makeApp("app-a", "Alpha");
    renderHost([appA]);

    act(() => {
      workspaceAppWindowStore.dockApp("app-a", "ws-1", "right");
    });

    const surface = byTestId("workspace-app-surface-app-a")!;
    const iframeBefore = surface.querySelector("iframe");
    expect(iframeBefore).not.toBeNull();

    // Hide: zone collapses, iframe stays the exact same DOM node (visibility hidden).
    act(() => {
      workspaceAppWindowStore.toggleAppHidden("app-a");
    });
    expect(byTestId("workspace-app-docked-slot")).toBeNull();
    expect(byTestId("workspace-app-surface-app-a")!.querySelector("iframe")).toBe(iframeBefore);

    // A sidebar open unhides and focuses it: exact same iframe node.
    act(() => {
      workspaceAppsSelectionStore.openApp("ws-1", "app-a");
    });
    expect(byTestId("workspace-app-docked-slot")).not.toBeNull();
    expect(byTestId("workspace-app-surface-app-a")!.dataset.appFocusHighlight).toBe("true");
    expect(byTestId("workspace-app-surface-app-a")!.querySelector("iframe")).toBe(iframeBefore);

    // Move across Top -> Bottom -> Bottom-right -> Right via live agent placement events:
    // iframe node identity stays identical and chat main stays intact.
    for (const zone of ["top", "bottom", "bottom-right", "right"] as const) {
      act(() => {
        emitPlacement({
          action: "dock",
          app_id: "app-a",
          workspace_id: "ws-1",
          zone,
          actor: "agent",
          caller_tab_id: "tab-agent-1",
          reopen_collapsed: true,
        });
      });
      expect(byTestId("workspace-app-surface-app-a")!.getAttribute("data-dock-zone")).toBe(zone);
      expect(byTestId("workspace-app-surface-app-a")!.querySelector("iframe")).toBe(iframeBefore);
      expect(byTestId("test-chat-main")!.textContent).toBe("Active chat content");
    }
  });

  it("disables current and full zones in the dock context menu", () => {
    const app1 = makeApp("app-1", "One");
    const app2 = makeApp("app-2", "Two");
    const app3 = makeApp("app-3", "Three");
    renderHost([app1, app2, app3]);

    act(() => {
      workspaceAppWindowStore.dockApp("app-1", "ws-1", "right");
      workspaceAppWindowStore.dockApp("app-2", "ws-1", "bottom-right");
      workspaceAppWindowStore.dockApp("app-3", "ws-1", "bottom-right");
    });

    // Open the header menu for app-1 (currently in Right; Bottom-right is full at 2/2).
    act(() => {
      byTestId("workspace-app-surface-app-1")!
        .querySelector<HTMLElement>('[data-testid="workspace-app-more-trigger"]')!
        .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    });

    const moveTrigger = byTestId("dock-menu-move-trigger-app-1")!;
    act(() => {
      moveTrigger.click();
    });

    const moveRight = byTestId("dock-menu-move-right-app-1") as HTMLButtonElement;
    const moveCorner = byTestId("dock-menu-move-bottom-right-app-1") as HTMLButtonElement;
    const moveTop = byTestId("dock-menu-move-top-app-1") as HTMLButtonElement;

    expect(moveRight.disabled).toBe(true);
    expect(moveCorner.disabled).toBe(true);
    expect(moveCorner.textContent).toContain("Holds 2 apps");
    expect(moveTop.disabled).toBe(false);

    // Moving to Top succeeds.
    act(() => {
      moveTop.click();
    });
    expect(byTestId("workspace-app-surface-app-1")!.getAttribute("data-dock-zone")).toBe("top");
  });

  it("reopens an owner-collapsed zone on agent dock event and records reopenedCollapsed", () => {
    const appA = makeApp("app-a", "Alpha");
    renderHost([appA]);

    act(() => {
      workspaceAppWindowStore.dockApp("app-a", "ws-1", "top");
    });
    // The zone is collapsed.
    act(() => {
      workspaceAppWindowStore.toggleAppHidden("app-a");
    });
    expect(byTestId("dock-zone-slot-top")).toBeNull();

    // Agent docks its app to Top: zone reopens and records reopenedCollapsed.
    act(() => {
      emitPlacement({
        action: "dock",
        app_id: "app-a",
        workspace_id: "ws-1",
        zone: "top",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
        reopen_collapsed: true,
      });
    });

    expect(byTestId("dock-zone-slot-top")).not.toBeNull();
    expect(workspaceAppWindowStore.get().lastPlacementEvent?.reopenedCollapsed).toBe(true);
  });

  it("registers placement host and acknowledges applied placements and zone_full refusals", () => {
    const hostEvents: WorkspaceAppPlacementHostPayload[] = [];
    const results: Array<{ appId: string; payload: WorkspaceAppPlacementResultPayload }> = [];
    __setWorkspaceAppsClientForTest({
      list: async () => ({ active: [], saved: [] }),
      localOrigin: async () => "http://127.0.0.1:41000",
      releaseLocalOrigin: async () => undefined,
      updatePlacementHost: async (payload) => {
        hostEvents.push(payload);
      },
      submitPlacementResult: async (appId, payload) => {
        results.push({ appId, payload });
      },
    });

    const app1 = makeApp("app-1", "One");
    const app2 = makeApp("app-2", "Two");
    const app3 = makeApp("app-3", "Three");
    renderHost([app1, app2, app3]);

    const registeredHostId = hostEvents.find(
      (ev) => ev.action === "upsert" && ev.host_id.startsWith("host_"),
    )?.host_id;
    expect(registeredHostId).toBeTruthy();

    // Events addressed to a different placement host are not acknowledged by this host.
    act(() => {
      emitPlacement({
        request_id: "plc_other_host",
        target_host_id: "host_some_other_viewer",
        action: "dock",
        app_id: "app-1",
        workspace_id: "ws-1",
        zone: "top",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
        reopen_collapsed: true,
      });
    });
    expect(results).toHaveLength(0);

    act(() => {
      emitPlacement({
        request_id: "plc_dock_1",
        target_host_id: registeredHostId,
        action: "dock",
        app_id: "app-1",
        workspace_id: "ws-1",
        zone: "top",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
        reopen_collapsed: true,
      });
    });
    expect(results[results.length - 1]).toEqual({
      appId: "app-1",
      payload: {
        request_id: "plc_dock_1",
        host_id: registeredHostId,
        ok: true,
        zone: "top",
        target: null,
        mode: "docked",
        reopened_collapsed: false,
      },
    });

    act(() => {
      emitPlacement({
        request_id: "plc_focus_1",
        target_host_id: registeredHostId,
        action: "focus",
        app_id: "app-1",
        workspace_id: "ws-1",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
        reopen_collapsed: true,
      });
    });
    expect(results[results.length - 1]).toEqual({
      appId: "app-1",
      payload: {
        request_id: "plc_focus_1",
        host_id: registeredHostId,
        ok: true,
        zone: "top",
        target: null,
        mode: "docked",
        reopened_collapsed: false,
      },
    });

    // Fill bottom-right (capacity 2) so a 3rd dock refuses with zone_full and reports ok: false.
    act(() => {
      workspaceAppWindowStore.dockApp("app-2", "ws-1", "bottom-right");
      workspaceAppWindowStore.dockApp("app-3", "ws-1", "bottom-right");
    });
    act(() => {
      emitPlacement({
        request_id: "plc_full_1",
        target_host_id: registeredHostId,
        action: "dock",
        app_id: "app-1",
        workspace_id: "ws-1",
        zone: "bottom-right",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
        reopen_collapsed: true,
      });
    });
    expect(results[results.length - 1]).toMatchObject({
      appId: "app-1",
      payload: {
        request_id: "plc_full_1",
        host_id: registeredHostId,
        ok: false,
        error: "zone_full",
      },
    });

    act(() => {
      emitPlacement({
        request_id: "plc_undock_1",
        target_host_id: registeredHostId,
        action: "undock",
        app_id: "app-1",
        workspace_id: "ws-1",
        target: "floating",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
      });
    });
    expect(results[results.length - 1]).toEqual({
      appId: "app-1",
      payload: {
        request_id: "plc_undock_1",
        host_id: registeredHostId,
        ok: true,
        zone: null,
        target: "floating",
        mode: "floating",
        reopened_collapsed: false,
      },
    });
  });

  it("keeps host registration intact across hostReady transitions, peer changes, and stream reconnects", () => {
    const hostCalls: Array<{ peerId: string | null; payload: WorkspaceAppPlacementHostPayload }> = [];
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: async () => ({ active: [], saved: [] }),
      localOrigin: async () => "http://127.0.0.1:41000",
      releaseLocalOrigin: async () => undefined,
      updatePlacementHost: async (payload) => {
        hostCalls.push({ peerId, payload });
      },
    }));

    function SyncProbe({ hostReady, peers }: { hostReady: boolean; peers: string }) {
      const wsRef = useRef<string | null>("ws-1");
      useWorkspaceAppPlacementSync({
        subscribedPeersKey: peers,
        activeWorkspaceIdRef: wsRef,
        getViewport: () => ({ width: 1280, height: 800 }),
        hostReady,
        onRefused: () => {},
      });
      return null;
    }

    // Not ready yet: zero registrations.
    act(() => {
      root.render(<SyncProbe hostReady={false} peers="" />);
    });
    expect(hostCalls).toHaveLength(0);

    // Becoming ready registers the local host once with no remove race.
    act(() => {
      root.render(<SyncProbe hostReady={true} peers="" />);
    });
    expect(hostCalls).toHaveLength(1);
    const localHost1 = hostCalls[0].payload.host_id;
    expect(hostCalls[0]).toEqual({
      peerId: null,
      payload: { host_id: localHost1, action: "upsert" },
    });

    // Adding and removing remote peers never unregisters or re-registers the local host or unchanged peers.
    act(() => {
      root.render(<SyncProbe hostReady={true} peers="peer-a" />);
    });
    expect(hostCalls).toHaveLength(2);
    const peerAHost = hostCalls[1].payload.host_id;
    expect(hostCalls[1]).toEqual({
      peerId: "peer-a",
      payload: { host_id: peerAHost, action: "upsert" },
    });

    act(() => {
      root.render(<SyncProbe hostReady={true} peers="peer-a,peer-b" />);
    });
    expect(hostCalls).toHaveLength(3);
    const peerBHost = hostCalls[2].payload.host_id;
    expect(hostCalls[2]).toEqual({
      peerId: "peer-b",
      payload: { host_id: peerBHost, action: "upsert" },
    });

    act(() => {
      root.render(<SyncProbe hostReady={true} peers="peer-a" />);
    });
    expect(hostCalls).toHaveLength(4);
    expect(hostCalls[3]).toEqual({
      peerId: "peer-b",
      payload: { host_id: peerBHost, action: "remove" },
    });
    expect(hostCalls.some((c) => c.peerId === null && c.payload.action === "remove")).toBe(false);
    expect(hostCalls.some((c) => c.peerId === "peer-a" && c.payload.action === "remove")).toBe(
      false,
    );

    // Local stream_id announcement re-registers the active local host bound to that stream_id.
    act(() => {
      setEventStreamId("pstr_local_2");
    });
    expect(hostCalls[hostCalls.length - 1]).toEqual({
      peerId: null,
      payload: { host_id: localHost1, action: "upsert", stream_id: "pstr_local_2" },
    });

    // Re-activating hostReady mints a fresh host_id so a late remove of the old ID cannot delete the new one.
    act(() => {
      root.render(<SyncProbe hostReady={false} peers="peer-a" />);
    });
    act(() => {
      root.render(<SyncProbe hostReady={true} peers="peer-a" />);
    });
    const localUpserts = hostCalls
      .filter((c) => c.peerId === null && c.payload.action === "upsert")
      .map((c) => c.payload.host_id);
    const localHost2 = localUpserts[localUpserts.length - 1];
    expect(localHost2).not.toBe(localHost1);
  });

  it("re-upserts host on peer reconcile and when submitPlacementResult returns delivered: false", async () => {
    const hostCalls: Array<{ peerId: string | null; payload: WorkspaceAppPlacementHostPayload }> = [];
    const peerObservers = new Map<string, Set<(ev: PeerEvent) => void>>();
    vi.spyOn(peerEventRail, "observe").mockImplementation((peerId, listener) => {
      const set = peerObservers.get(peerId) ?? new Set();
      set.add(listener);
      peerObservers.set(peerId, set);
      return () => {
        set.delete(listener);
      };
    });

    __setWorkspaceAppsClientForTest((peerId) => ({
      list: async () => ({ active: [], saved: [] }),
      localOrigin: async () => "http://127.0.0.1:41000",
      releaseLocalOrigin: async () => undefined,
      updatePlacementHost: async (payload) => {
        hostCalls.push({ peerId, payload });
      },
      submitPlacementResult: async () => ({ ok: true, delivered: false }),
    }));

    function SyncProbe() {
      const wsRef = useRef<string | null>("ws-1");
      useWorkspaceAppPlacementSync({
        subscribedPeersKey: "peer-a",
        activeWorkspaceIdRef: wsRef,
        getViewport: () => ({ width: 1280, height: 800 }),
        hostReady: true,
        onRefused: () => {},
      });
      return null;
    }

    act(() => {
      root.render(<SyncProbe />);
    });
    const localHostId = hostCalls.find((c) => c.peerId === null)?.payload.host_id;
    const peerAHostId = hostCalls.find((c) => c.peerId === "peer-a")?.payload.host_id;
    expect(localHostId).toBeTruthy();
    expect(peerAHostId).toBeTruthy();

    // Peer reconcile re-registers the remote peer host with the server-minted stream_id.
    act(() => {
      for (const listener of peerObservers.get("peer-a") ?? []) {
        listener({ type: "reconcile", streamId: "pstr_peer_42" });
      }
    });
    expect(hostCalls[hostCalls.length - 1]).toEqual({
      peerId: "peer-a",
      payload: { host_id: peerAHostId, action: "upsert", stream_id: "pstr_peer_42" },
    });

    // When submitPlacementResult reports delivered: false, the host re-upserts immediately.
    const beforeUndelivered = hostCalls.length;
    await act(async () => {
      emitPlacement({
        request_id: "plc_late_ack",
        target_host_id: localHostId,
        action: "dock",
        app_id: "app-1",
        workspace_id: "ws-1",
        zone: "top",
        actor: "agent",
        caller_tab_id: "tab-agent-1",
        reopen_collapsed: true,
      });
      await Promise.resolve();
    });
    expect(hostCalls.length).toBeGreaterThan(beforeUndelivered);
    expect(hostCalls[hostCalls.length - 1]).toEqual({
      peerId: null,
      payload: { host_id: localHostId, action: "upsert" },
    });
  });

  it("keeps an undocked tab app mounted and subscribed across dock, undock, reload, and float even while navigationReady is false", async () => {
    const appV1 = makeApp("app-1", "Echo");
    __seedAllAppsForTest({ active: [appV1], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [appV1], saved: [] });

    const renderLocked = async (apps: ActiveAppInstance[]) => {
      __seedAllAppsForTest({ active: apps, saved: [] });
      __seedWorkspaceAppsForTest("ws-1", { active: apps, saved: [] });
      await act(async () => {
        root.render(
          <WorkspaceAppHostLayer
            mainView="workspace"
            navigationReady={false}
            workspaces={[{ id: "ws-1", name: "Main", tabs: ["tab-chat-1"], active_tab_id: "tab-chat-1", cwd: "/tmp" }]}
            activeWorkspaceId={null}
            tabs={{
              "tab-chat-1": { id: "tab-chat-1", title: "Get started", cwd: "/tmp", pty_id: null } as never,
            }}
            onActivateWorkspace={() => {}}
            onClearOverlays={() => {}}
          >
            <div>First run gate</div>
          </WorkspaceAppHostLayer>,
        );
        await Promise.resolve();
      });
    };

    await renderLocked([appV1]);

    // Dock -> early message posted immediately before iframe loads is replayed on load.
    await act(async () => {
      emitPlacement({
        action: "dock",
        app_id: "app-1",
        workspace_id: "ws-1",
        zone: "right",
        actor: "agent",
        ts: 100,
      });
      emitEvent("workspace-app-message", {
        app_id: "app-1",
        workspace_id: "ws-1",
        payload: { seq: "docked-early-1" },
      });
      await Promise.resolve();
    });

    const surfaceDocked = byTestId("workspace-app-surface-app-1");
    expect(surfaceDocked).not.toBeNull();
    expect(surfaceDocked?.getAttribute("data-window-mode")).toBe("docked");
    const iframe = surfaceDocked?.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();

    const posted: Array<{ message: { type?: string; payload?: unknown }; origin: string }> = [];
    const fakeWin = {
      postMessage: (message: { type?: string; payload?: unknown }, origin: string) => {
        posted.push({ message, origin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
      await Promise.resolve();
    });
    expect(
      posted.filter((entry) => entry.message.type === "domios:message").map((entry) => entry.message.payload),
    ).toEqual([{ seq: "docked-early-1" }]);

    // Undock into its own tab (full mode): surface stays mounted (hidden under first-run gate) and keeps receiving events.
    await act(async () => {
      emitPlacement({
        action: "undock",
        app_id: "app-1",
        workspace_id: "ws-1",
        target: "tab",
        actor: "agent",
        ts: 200,
      });
      await Promise.resolve();
    });
    const surfaceFull = byTestId("workspace-app-surface-app-1");
    expect(surfaceFull).toBe(surfaceDocked);
    expect(surfaceFull?.getAttribute("data-window-mode")).toBe("full");
    expect(surfaceFull?.getAttribute("aria-hidden")).toBe("true");

    await act(async () => {
      emitEvent("workspace-app-message", {
        app_id: "app-1",
        workspace_id: "ws-1",
        payload: { seq: "undocked-tab-1" },
      });
    });
    expect(
      posted.filter((entry) => entry.message.type === "domios:message").map((entry) => entry.message.payload),
    ).toEqual([{ seq: "docked-early-1" }, { seq: "undocked-tab-1" }]);

    // Reload (revision bump) while undocked keeps the surface mounted and subscribed.
    await renderLocked([{ ...appV1, revision: 2 }]);
    await act(async () => {
      emitEvent("workspace-app-message", {
        app_id: "app-1",
        workspace_id: "ws-1",
        payload: { seq: "reloaded-1" },
      });
    });
    expect(byTestId("workspace-app-surface-app-1")).toBe(surfaceDocked);
    expect(
      posted.filter((entry) => entry.message.type === "domios:message").map((entry) => entry.message.payload),
    ).toEqual([{ seq: "docked-early-1" }, { seq: "undocked-tab-1" }, { seq: "reloaded-1" }]);

    // Undock to floating: surface stays mounted and subscribed.
    await act(async () => {
      emitPlacement({
        action: "undock",
        app_id: "app-1",
        workspace_id: "ws-1",
        target: "floating",
        actor: "agent",
        ts: 300,
      });
      await Promise.resolve();
    });
    expect(byTestId("workspace-app-surface-app-1")).toBe(surfaceDocked);
    expect(byTestId("workspace-app-surface-app-1")?.getAttribute("data-window-mode")).toBe("floating");
    await act(async () => {
      emitEvent("workspace-app-message", {
        app_id: "app-1",
        workspace_id: "ws-1",
        payload: { seq: "floating-1" },
      });
    });
    expect(
      posted.filter((entry) => entry.message.type === "domios:message").map((entry) => entry.message.payload),
    ).toEqual([
      { seq: "docked-early-1" },
      { seq: "undocked-tab-1" },
      { seq: "reloaded-1" },
      { seq: "floating-1" },
    ]);
  });

  it("preserves relative order of plain and delivery_id messages queued before iframe load", async () => {
    const appA = makeApp("app-order", "Order");
    renderHost([appA]);

    await act(async () => {
      emitPlacement({
        action: "dock",
        app_id: "app-order",
        workspace_id: "ws-1",
        zone: "right",
        actor: "agent",
        ts: 100,
      });
      await Promise.resolve();
    });

    const iframe = byTestId("workspace-app-surface-app-order")!.querySelector("iframe") as HTMLIFrameElement;
    const posted: Array<{ message: { type?: string; payload?: unknown } }> = [];
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage: (message: { type?: string; payload?: unknown }) => posted.push({ message }) },
    });

    await act(async () => {
      emitEvent("workspace-app-message", {
        app_id: "app-order",
        workspace_id: "ws-1",
        payload: { seq: "plain-1" },
      });
      emitEvent("workspace-app-message", {
        delivery_id: "deliv-2",
        app_id: "app-order",
        workspace_id: "ws-1",
        handle: "open",
        payload: { seq: "link-2" },
      });
      emitEvent("workspace-app-message", {
        app_id: "app-order",
        workspace_id: "ws-1",
        payload: { seq: "plain-3" },
      });
      iframe.dispatchEvent(new Event("load"));
      await Promise.resolve();
    });

    expect(
      posted.filter((entry) => entry.message.type === "domios:message").map((entry) => entry.message.payload),
    ).toEqual([{ seq: "plain-1" }, { seq: "link-2" }, { seq: "plain-3" }]);
  });

  it("keeps local arms across peer changes and disarms detached or closed apps", async () => {
    function PeerSyncHarness({ peers }: { peers: string }) {
      const wsRef = useRef<string | null>("ws-1");
      useWorkspaceAppPlacementSync({
        subscribedPeersKey: peers,
        activeWorkspaceIdRef: wsRef,
        getViewport: () => ({ width: 1200, height: 800 }),
        onRefused: () => {},
      });
      return null;
    }

    await act(async () => {
      root.render(<PeerSyncHarness peers="peer-1" />);
      await Promise.resolve();
    });

    // Local placement arms capture; changing subscribedPeersKey must not disarm it.
    await act(async () => {
      emitPlacement({
        action: "dock",
        app_id: "app-keep",
        workspace_id: "ws-1",
        zone: "right",
        actor: "agent",
        ts: 100,
      });
      root.render(<PeerSyncHarness peers="peer-1,peer-2" />);
      await Promise.resolve();
    });
    expect(daemonListeners.get("workspace-app-message")?.size ?? 0).toBe(1);

    // Detaching an app disarms capture, and an event while detached is not replayed when re-attached.
    const appDetached = makeApp("app-detach", "Detached");
    renderHost([appDetached]);
    armEarlyAppEventCapture(nativeSurfaceKey("app-detach", null), "app-detach");
    await act(async () => {
      workspaceAppWindowStore.detachToOsWindow("app-detach", "ws-1", { width: 1200, height: 800 });
      await Promise.resolve();
    });
    emitEvent("workspace-app-message", {
      app_id: "app-detach",
      workspace_id: "ws-1",
      payload: { seq: "sent-while-detached" },
    });

    await act(async () => {
      emitPlacement({
        action: "dock",
        app_id: "app-detach",
        workspace_id: "ws-1",
        zone: "right",
        actor: "agent",
        ts: 200,
      });
      await Promise.resolve();
    });
    const iframe = byTestId("workspace-app-surface-app-detach")!.querySelector("iframe") as HTMLIFrameElement;
    const posted: Array<{ message: { type?: string; payload?: unknown } }> = [];
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage: (message: { type?: string; payload?: unknown }) => posted.push({ message }) },
    });
    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
      await Promise.resolve();
    });
    expect(posted.filter((entry) => entry.message.type === "domios:message")).toEqual([]);

    // Leaving the active feed disarms capture for closed apps.
    const appClosing = makeApp("app-close", "Closing");
    renderHost([appDetached, appClosing]);
    armEarlyAppEventCapture(nativeSurfaceKey("app-close", null), "app-close");
    expect(daemonListeners.get("workspace-app-message")?.size ?? 0).toBeGreaterThanOrEqual(1);
    renderHost([appDetached]);
    await act(async () => {
      await Promise.resolve();
    });
    // Only the live mounted app-detach listener remains; app-close's capture listener is released.
    expect(daemonListeners.get("workspace-app-message")?.size ?? 0).toBe(1);
  });
});

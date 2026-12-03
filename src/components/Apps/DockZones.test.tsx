import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setListenForTest } from "../../lib/bridge";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __seedWorkspaceAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type WorkspaceAppPlacementEvent,
} from "../../lib/workspaceApps";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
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
    serve_url: `http://127.0.0.1:41000/apps/${id}/index.html`,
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

  beforeEach(() => {
    placementListeners.clear();
    __setListenForTest((async (eventName, handler) => {
      if (eventName === "workspace-app-placement") {
        const fn = (payload: WorkspaceAppPlacementEvent) =>
          (handler as (event: { payload: WorkspaceAppPlacementEvent }) => void)({ payload });
        placementListeners.add(fn);
        return () => {
          placementListeners.delete(fn);
        };
      }
      return () => {};
    }) as Parameters<typeof __setListenForTest>[0]);
    workspaceAppWindowStore.reset();
    workspaceAppsSelectionStore.close();
    __resetWorkspaceAppsStoreForTest();
    __setWorkspaceAppsClientForTest({
      list: async () => ({ active: [], saved: [] }),
      localOrigin: async () => "http://127.0.0.1:41000",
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
    placementListeners.clear();
  });

  function emitPlacement(event: WorkspaceAppPlacementEvent): void {
    for (const fn of placementListeners) fn(event);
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

  it("hides the activity bar at 0 docked apps and shows it when apps dock", () => {
    const appA = makeApp("app-a", "Alpha");
    renderHost([appA]);

    expect(byTestId("dock-activity-bar")).toBeNull();

    act(() => {
      workspaceAppWindowStore.dockApp("app-a", "ws-1", "top");
    });

    expect(byTestId("dock-activity-bar")).not.toBeNull();
    expect(byTestId("dock-activity-tile-app-a")).not.toBeNull();
    expect(byTestId("dock-zone-slot-top")).not.toBeNull();

    // Undocking removes the activity bar cleanly.
    act(() => {
      workspaceAppWindowStore.undockToTab("app-a", "ws-1");
    });
    expect(byTestId("dock-activity-bar")).toBeNull();
  });

  it("keeps the exact iframe DOM node identity when hiding, unhiding, and moving across all 4 zones", () => {
    const appA = makeApp("app-a", "Alpha");
    renderHost([appA]);

    act(() => {
      workspaceAppWindowStore.dockApp("app-a", "ws-1", "right");
    });

    const surface = byTestId("workspace-app-surface-app-a")!;
    const iframeBefore = surface.querySelector("iframe");
    expect(iframeBefore).not.toBeNull();

    // Hide via activity bar click: zone collapses, iframe stays the exact same DOM node (visibility hidden).
    act(() => {
      byTestId("dock-activity-tile-app-a")!.click();
    });
    expect(byTestId("workspace-app-docked-slot")).toBeNull();
    expect(byTestId("dock-activity-bar")).not.toBeNull();
    expect(byTestId("dock-activity-tile-app-a")!.getAttribute("data-visible")).toBe("false");
    expect(byTestId("workspace-app-surface-app-a")!.querySelector("iframe")).toBe(iframeBefore);

    // Show again via activity bar click: exact same iframe node.
    act(() => {
      byTestId("dock-activity-tile-app-a")!.click();
    });
    expect(byTestId("dock-activity-tile-app-a")!.getAttribute("data-visible")).toBe("true");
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

    // Open activity bar context menu for app-1 (currently in Right; Bottom-right is full at 2/2).
    const tile = byTestId("dock-activity-tile-app-1")!;
    act(() => {
      tile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 1410, clientY: 80 }));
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

    // Moving to Top succeeds and updates activity bar group.
    act(() => {
      moveTop.click();
    });
    expect(byTestId("dock-activity-tile-app-1")!.getAttribute("data-dock-zone")).toBe("top");
  });

  it("reopens an owner-collapsed zone on agent dock event and records reopenedCollapsed", () => {
    const appA = makeApp("app-a", "Alpha");
    renderHost([appA]);

    act(() => {
      workspaceAppWindowStore.dockApp("app-a", "ws-1", "top");
    });
    // Owner collapses via header Hide button.
    act(() => {
      byTestId("workspace-app-hide-btn")!.click();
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
});

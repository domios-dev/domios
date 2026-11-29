import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DragEndEvent } from "@dnd-kit/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { clearRelayTarget, setRelayTarget, WebApiError } from "../../lib/webApi";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedWorkspaceAppsForTest,
  __setWorkspaceAppsClientForTest,
  partitionWorkspaceAppsByController,
  reorderApps,
  workspaceAppsOrderStore,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
  type WorkspaceAppsClient,
} from "../../lib/workspaceApps";
import {
  APP_OWNER_DROP_PREFIX,
  APP_PREFIX,
  TAB_PREFIX,
  commitSidebarDrag,
  type ReorderHandlers,
  type SortableGroupData,
} from "../Sidebar/sidebarReorderModel";
import { sameGroupCollision } from "../Sidebar/sortable";
import { SurfaceOwnerBlock } from "../Sidebar/SurfaceAttachments";
import { WorkspaceNavigationActions } from "../Sidebar/WorkspaceNavigationActions";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import { WorkspaceAppsPanel } from "./WorkspaceAppsPanel";
import { WorkspaceAppsSidebarList } from "./WorkspaceAppsSidebarList";
import { WorkspaceAppView } from "./WorkspaceAppView";
import { buildAppIframeUrl, resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeActiveApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-1",
    slug: null,
    workspace_id: "ws-1",
    title: "Sprite Studio",
    description: "Interactive sprite editor",
    icon: "sparkles",
    saved: false,
    source: { kind: "dir", path: "/tmp/sprite-studio" },
    serve_url: "http://127.0.0.1:45123/index.html?view=main",
    controller_tab_id: "tab-main",
    controller_tab_title: "Main",
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeSavedApp(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-1",
    slug: "sprite-studio",
    workspace_id: "ws-1",
    title: "Sprite Studio",
    description: "Saved sprite tool",
    icon: "gamepad",
    source: { kind: "dir", path: "/tmp/sprite-studio" },
    protocol_version: 1,
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

let mounted: { host: HTMLElement; root: Root } | null = null;
const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

function emitDaemonEvent(name: string, payload: unknown) {
  const listeners = eventListeners.get(name);
  if (!listeners) return;
  for (const listener of listeners) listener({ payload });
}

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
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
  eventListeners.clear();
  __setListenForTest(async (event, handler) => {
    let set = eventListeners.get(event);
    if (!set) {
      set = new Set();
      eventListeners.set(event, set);
    }
    set.add(handler as (e: { payload: unknown }) => void);
    return () => {
      set?.delete(handler as (e: { payload: unknown }) => void);
    };
  });
  __setInvokeForTest(async () => ({ ok: true }) as never);
});

afterEach(async () => {
  vi.useRealTimers();
  await unmountNode();
  clearRelayTarget();
  __resetWorkspaceAppsStoreForTest();
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("Workspace Apps sidebar surfaces", () => {
  it("renders Apps alongside Map and Jobs with accessible count and click wiring", async () => {
    const opened: string[] = [];
    const host = await renderNode(
      <WorkspaceNavigationActions
        workspaceId="ws-1"
        workspaceName="Demo"
        onOpenMap={(id) => opened.push(`map:${id}`)}
        onOpenJobs={(id) => opened.push(`jobs:${id}`)}
        onOpenApps={(id) => opened.push(`apps:${id}`)}
        apps={{ count: 3, running: 1 }}
      />,
    );

    const appsButton = host.querySelector<HTMLButtonElement>('button[aria-label="Apps, 3, 1 running"]');
    expect(appsButton).not.toBeNull();
    expect(appsButton?.textContent).toContain("Apps");
    expect(appsButton?.textContent).toContain("3");

    await act(async () => {
      appsButton?.click();
    });
    expect(opened).toEqual(["apps:ws-1"]);
  });

  it("renders only owner/unbound apps in top list without Owner or Bound pills and respects custom order", async () => {
    const closeSpy = vi.fn(async () => undefined);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      close: closeSpy,
    });
    const boundApp = makeActiveApp({ app_id: "app-bound", title: "Shader Lab", controller_tab_id: "tab-1", controller_tab_title: "Main" });
    const ownerApp = makeActiveApp({ app_id: "app-owner", title: "Color Picker", controller_tab_id: null, controller_tab_title: null });
    const orphanApp = makeActiveApp({ app_id: "app-orphan", title: "Orphan Tool", controller_tab_id: "tab-gone", controller_tab_title: "Gone" });
    __seedWorkspaceAppsForTest("ws-1", { active: [boundApp, ownerApp, orphanApp], saved: [] });

    const host = await renderNode(<WorkspaceAppsSidebarList workspaceId="ws-1" workspaceTabIds={["tab-1"]} />);
    const rows = [...host.querySelectorAll('[data-testid="workspace-app-sidebar-row"]')];
    expect(rows.map((row) => row.getAttribute("data-app-id"))).toEqual(["app-owner", "app-orphan"]);
    expect(rows[0].textContent).toContain("Color Picker");
    expect(rows[1].textContent).toContain("Orphan Tool");
    expect(host.textContent).not.toContain("Shader Lab");
    expect(host.textContent).not.toContain("Owner");
    expect(host.textContent).not.toContain("Bound:");
    expect(host.querySelector(".workspace-app-controller-pill")).toBeNull();

    await act(async () => {
      reorderApps("ws-1", ["app-orphan", "app-owner"]);
    });
    const reorderedRows = [...host.querySelectorAll('[data-testid="workspace-app-sidebar-row"]')];
    expect(reorderedRows.map((row) => row.getAttribute("data-app-id"))).toEqual(["app-orphan", "app-owner"]);
    expect(workspaceAppsOrderStore.get("ws-1")).toEqual(["app-orphan", "app-owner"]);

    const openOwner = host.querySelector<HTMLButtonElement>('button[aria-label="Color Picker"]');
    await act(async () => {
      openOwner?.click();
    });
    expect(workspaceAppsSelectionStore.get()).toEqual({
      appsPanelWorkspaceId: null,
      activeAppId: "app-owner",
      activeAppWorkspaceId: "ws-1",
    });

    const closeOwner = host.querySelector<HTMLButtonElement>('button[aria-label="Close app Color Picker"]');
    await act(async () => {
      closeOwner?.click();
    });
    expect(closeSpy).toHaveBeenCalledWith("app-owner");
  });

  it("renders agent-bound apps tethered inside SurfaceOwnerBlock under their controlling tab without Bound pills", async () => {
    const boundApp = makeActiveApp({ app_id: "app-bound", title: "Shader Lab", controller_tab_id: "tab-1", controller_tab_title: "Main" });
    const ownerApp = makeActiveApp({ app_id: "app-owner", title: "Color Picker", controller_tab_id: null, controller_tab_title: null });
    const { ownerApps, boundByTab } = partitionWorkspaceAppsByController([boundApp, ownerApp], ["tab-1"]);
    expect(ownerApps.map((app) => app.app_id)).toEqual(["app-owner"]);
    expect(boundByTab.get("tab-1")?.map((app) => app.app_id)).toEqual(["app-bound"]);

    const closeSpy = vi.fn();
    const host = await renderNode(
      <SurfaceOwnerBlock
        ownerId="tab-1"
        attachments={[]}
        extraAttachments={[
          {
            id: `${APP_PREFIX}${boundApp.app_id}`,
            node: (
              <WorkspaceAppAttachmentRow
                app={boundApp}
                workspaceId="ws-1"
                isActive={false}
                insetPx={30}
                onOpen={(wsId, appId) => workspaceAppsSelectionStore.openApp(wsId, appId)}
                onClose={closeSpy}
              />
            ),
          },
        ]}
        compact={false}
        renderOwner={() => (
          <div data-testid="owner-row">
            <span data-testid="tab-tab-icon" />
            <span>Main</span>
          </div>
        )}
        renderAttachment={() => null}
      />,
    );

    const attachment = host.querySelector('[data-tether-attachment="app:app-bound"]');
    expect(attachment).not.toBeNull();
    expect(attachment?.querySelector('[data-testid="tab-tab-icon"]')).not.toBeNull();
    expect(attachment?.textContent).toContain("Shader Lab");
    expect(attachment?.textContent).not.toContain("Bound");
    expect(attachment?.textContent).not.toContain("Owner");

    const openBtn = attachment?.querySelector<HTMLButtonElement>('button[aria-label="Shader Lab"]');
    await act(async () => {
      openBtn?.click();
    });
    expect(workspaceAppsSelectionStore.get()).toEqual({
      appsPanelWorkspaceId: null,
      activeAppId: "app-bound",
      activeAppWorkspaceId: "ws-1",
    });

    const closeBtn = attachment?.querySelector<HTMLButtonElement>('button[aria-label="Close app Shader Lab"]');
    await act(async () => {
      closeBtn?.click();
    });
    expect(closeSpy).toHaveBeenCalledWith("app-bound");
  });

  it("handles app drag reorder, drag-onto-tab bind, and drag-onto-owner-zone unbind via commitSidebarDrag", () => {
    const reorderAppsSpy = vi.fn();
    const bindAppSpy = vi.fn();
    const handlers: ReorderHandlers = {
      reorderWorkspaces: vi.fn(),
      reorderTabs: vi.fn(),
      reorderDisplay: vi.fn(),
      reorderApps: reorderAppsSpy,
      onBindApp: bindAppSpy,
    };

    const makeDrag = (
      activeId: string,
      activeData: SortableGroupData & { sortable?: { items: string[] } },
      overId: string,
      overData: SortableGroupData,
    ): DragEndEvent => ({
      active: { id: activeId, data: { current: activeData } },
      over: { id: overId, data: { current: overData } },
    }) as unknown as DragEndEvent;

    // 1. Reorder within Owner apps list
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}a1`,
        {
          group: "app",
          groupKey: "owner:ws-1",
          workspaceId: "ws-1",
          controllerTabId: null,
          sortable: { items: [`${APP_PREFIX}a1`, `${APP_PREFIX}a2`] },
        },
        `${APP_PREFIX}a2`,
        { group: "app", groupKey: "owner:ws-1", workspaceId: "ws-1", controllerTabId: null },
      ),
      handlers,
    );
    expect(reorderAppsSpy).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      controllerTabId: null,
      orderedAppIds: ["a2", "a1"],
    });
    expect(bindAppSpy).not.toHaveBeenCalled();

    // 2. Drag Owner app onto Tab row -> bind to that tab
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}a1`,
        { group: "app", groupKey: "owner:ws-1", workspaceId: "ws-1", controllerTabId: null },
        `${TAB_PREFIX}tab-coder`,
        { group: "team", groupKey: "team-1:1", workspaceId: "ws-1" },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-1", "a1", "tab-coder");

    // 3. Drag Owner app onto an app bound to tab-coder -> bind to tab-coder
    bindAppSpy.mockClear();
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}a1`,
        { group: "app", groupKey: "owner:ws-1", workspaceId: "ws-1", controllerTabId: null },
        `${APP_PREFIX}b1`,
        { group: "app", groupKey: "tab:ws-1:tab-coder", workspaceId: "ws-1", controllerTabId: "tab-coder" },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-1", "a1", "tab-coder");

    // 4. Drag Bound app onto Owner Apps drop zone -> unbind (controllerTabId = null)
    bindAppSpy.mockClear();
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}b1`,
        { group: "app", groupKey: "tab:ws-1:tab-coder", workspaceId: "ws-1", controllerTabId: "tab-coder" },
        `${APP_OWNER_DROP_PREFIX}ws-1`,
        { group: "app-owner-drop", groupKey: "ws-1", workspaceId: "ws-1", controllerTabId: null },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-1", "b1", null);

    // 5. Drag Bound app onto Owner app -> unbind (controllerTabId = null)
    bindAppSpy.mockClear();
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}b1`,
        { group: "app", groupKey: "tab:ws-1:tab-coder", workspaceId: "ws-1", controllerTabId: "tab-coder" },
        `${APP_PREFIX}a1`,
        { group: "app", groupKey: "owner:ws-1", workspaceId: "ws-1", controllerTabId: null },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-1", "b1", null);

    // 6. Collision detection picks tab row for app drag over tab and owner drop zone when hovering top
    const activeApp = {
      id: `${APP_PREFIX}b1`,
      data: { current: { group: "app", groupKey: "tab:ws-1:tab-coder", workspaceId: "ws-1", controllerTabId: "tab-coder" } },
    };
    const ownerDropContainer = {
      id: `${APP_OWNER_DROP_PREFIX}ws-1`,
      disabled: false,
      data: { current: { group: "app-owner-drop", groupKey: "ws-1", workspaceId: "ws-1", controllerTabId: null } },
    };
    const tabContainer = {
      id: `${TAB_PREFIX}tab-reviewer`,
      disabled: false,
      data: { current: { group: "team", groupKey: "team-1:1", workspaceId: "ws-1" } },
    };
    const rects = new Map([
      [ownerDropContainer.id, { top: 0, bottom: 32 }],
      [tabContainer.id, { top: 80, bottom: 112 }],
    ]);
    const hitOwner = sameGroupCollision({
      active: activeApp,
      droppableContainers: [ownerDropContainer, tabContainer],
      droppableRects: rects,
      pointerCoordinates: { x: 20, y: 16 },
    } as unknown as Parameters<typeof sameGroupCollision>[0]);
    expect(hitOwner.map((c) => c.id)).toEqual([`${APP_OWNER_DROP_PREFIX}ws-1`]);

    const hitTab = sameGroupCollision({
      active: activeApp,
      droppableContainers: [ownerDropContainer, tabContainer],
      droppableRects: rects,
      pointerCoordinates: { x: 20, y: 96 },
    } as unknown as Parameters<typeof sameGroupCollision>[0]);
    expect(hitTab.map((c) => c.id)).toEqual([`${TAB_PREFIX}tab-reviewer`]);
  });
});

describe("WorkspaceAppsPanel", () => {
  it("shows empty state when workspace has no running or saved apps", async () => {
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
    });

    const host = await renderNode(<WorkspaceAppsPanel workspaceId="ws-empty" workspaceName="Empty" />);
    expect(host.querySelector('[data-testid="workspace-apps-empty"]')).not.toBeNull();
    expect(host.textContent).toContain("Just-in-Time apps");
  });

  it("manages running and saved apps, including 409 already-running launch and delete confirmation", async () => {
    const running = makeActiveApp({
      app_id: "app-live",
      slug: "tracker",
      title: "Issue Tracker",
      saved: false,
      controller_tab_id: "tab-1",
      controller_tab_title: "Builder",
    });
    const saved = makeSavedApp({
      id: "s-2",
      slug: "kanban",
      title: "Kanban Board",
      source: { kind: "url", url: "http://127.0.0.1:3000" },
    });
    const saveSpy = vi.fn(async () => ({ ...running, saved: true, slug: "issue-tracker" }));
    const launchSpy = vi.fn(async () => {
      throw new WebApiError(
        409,
        "/api/apps/launch",
        JSON.stringify({
          error: "app_already_running",
          app_id: "app-existing-kanban",
          controller_tab_id: "tab-2",
          controller_tab_title: "Reviewer",
        }),
      );
    });
    const deleteSpy = vi.fn(async () => undefined);
    const listSpy = vi.fn(async () => ({ active: [running], saved: [saved] }));

    __setWorkspaceAppsClientForTest({
      list: listSpy,
      save: saveSpy,
      launch: launchSpy,
      deleteSaved: deleteSpy,
    });

    const openedApps: string[] = [];
    const host = await renderNode(
      <WorkspaceAppsPanel
        workspaceId="ws-1"
        workspaceName="Project"
        onOpenApp={(id) => openedApps.push(id)}
      />,
    );

    expect(host.textContent).toContain("Controlled by Builder");
    expect(host.textContent).toContain("Local Server");

    const launchBtn = host.querySelector<HTMLButtonElement>('[data-testid="saved-app-launch-kanban"]');
    await act(async () => {
      launchBtn?.click();
    });
    expect(launchSpy).toHaveBeenCalledWith("ws-1", "kanban");
    expect(openedApps).toEqual(["app-existing-kanban"]);

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Save");
    await act(async () => {
      saveBtn?.click();
    });
    const form = host.querySelector("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(saveSpy).toHaveBeenCalledWith("app-live", { title: "Issue Tracker", slug: "tracker" });

    const deleteBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Delete");
    await act(async () => {
      deleteBtn?.click();
    });
    const confirmDelete = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Confirm delete",
    );
    await act(async () => {
      confirmDelete?.click();
    });
    expect(deleteSpy).toHaveBeenCalledWith("ws-1", "kanban");

    await act(async () => {
      emitDaemonEvent("workspace-apps-changed", { workspace_id: "ws-1" });
    });
    expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("WorkspaceAppView and isolated postMessage bridge", () => {
  it("preserves query params when appending revision to iframe URL", () => {
    expect(buildAppIframeUrl("http://127.0.0.1:43000/app?mode=dark", 3)).toBe(
      "http://127.0.0.1:43000/app?mode=dark&rev=3",
    );
    expect(buildAppIframeUrl("http://127.0.0.1:43000/app?rev=1#panel", 4)).toBe(
      "http://127.0.0.1:43000/app?rev=4#panel",
    );
  });

  it("enforces sandbox attributes, verifies event.source, forwards messages, debounces state, and binds/reloads/saves", async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.ctTheme = "dark";
    document.documentElement.style.setProperty("--ct-bg", "#0d1117");
    document.documentElement.style.setProperty("--ct-accent", "#58a6ff");

    const setStateSpy = vi.fn(async () => undefined);
    const bindSpy = vi.fn(async (_appId: string, controllerTabId: string | null) =>
      makeActiveApp({ controller_tab_id: controllerTabId, controller_tab_title: controllerTabId ? "Coder" : null }),
    );
    const saveSpy = vi.fn(async () => makeActiveApp({ saved: true, slug: "sprite-studio" }));
    const reloadSpy = vi.fn(async () => makeActiveApp({ revision: 2 }));
    const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];

    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      setState: setStateSpy,
      bind: bindSpy as WorkspaceAppsClient["bind"],
      save: saveSpy,
      reload: reloadSpy,
    });
    __setInvokeForTest(async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      return { send_id: "s-1" } as never;
    });

    const app = makeActiveApp({ revision: 2, open_handles: ["checkin", "todo_done"] });
    const host = await renderNode(
      <WorkspaceAppView
        app={app}
        agentTabs={[
          { id: "tab-main", title: "Main" },
          { id: "tab-coder", title: "Coder" },
        ]}
      />,
    );

    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock allow-modals allow-popups allow-popups-to-escape-sandbox",
    );
    expect(iframe.getAttribute("allow")).toBe("autoplay; fullscreen; pointer-lock");
    expect(iframe.getAttribute("src")).toBe("http://127.0.0.1:45123/index.html?view=main&rev=2");

    const posted: Array<{ message: unknown; origin: string }> = [];
    const fakeFrameWindow = {
      postMessage: (message: unknown, origin: string) => {
        posted.push({ message, origin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(posted.length).toBeGreaterThanOrEqual(1);
    expect(posted[posted.length - 1]).toEqual({
      origin: "http://127.0.0.1:45123",
      message: expect.objectContaining({
        protocol: "domios.app/1",
        type: "domios:init",
        appId: "app-1",
        title: "Sprite Studio",
        controllerTabId: "tab-main",
        openHandles: ["checkin", "todo_done"],
        theme: expect.objectContaining({
          mode: "dark",
          vars: expect.objectContaining({ "--ct-bg": "#0d1117", "--ct-accent": "#58a6ff" }),
        }),
      }),
    });

    const beforeForeign = posted.length;
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:send", text: "spoofed message" },
          source: {} as Window,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/99", type: "domios:send", text: "wrong protocol version" },
          source: fakeFrameWindow,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "domios:state", state: { hacked: true } },
          source: {} as Window,
        }),
      );
    });
    vi.advanceTimersByTime(400);
    expect(invokeCalls).toEqual([]);
    expect(setStateSpy).not.toHaveBeenCalled();
    expect(posted.length).toBe(beforeForeign);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:ready" },
          source: fakeFrameWindow,
        }),
      );
    });
    expect(posted.length).toBe(beforeForeign + 1);

    await act(async () => {
      emitDaemonEvent("workspace-app-message", {
        app_id: "app-1",
        workspace_id: "ws-1",
        handle: "checkin",
        sender_tab_id: "tab-coder",
        sender_tab_title: "Coder",
        payload: { frame: 42 },
      });
      emitDaemonEvent("workspace-app-message", {
        app_id: "other-app",
        workspace_id: "ws-1",
        payload: { ignored: true },
      });
    });
    expect(posted[posted.length - 1]).toEqual({
      origin: "http://127.0.0.1:45123",
      message: {
        protocol: "domios.app/1",
        type: "domios:message",
        handle: "checkin",
        sender_tab_id: "tab-coder",
        sender_tab_title: "Coder",
        payload: { frame: 42 },
      },
    });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:state", state: { zoom: 1 } },
          source: fakeFrameWindow,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "domios:state", state: { zoom: 2 } },
          source: fakeFrameWindow,
        }),
      );
      vi.advanceTimersByTime(300);
    });
    expect(setStateSpy).toHaveBeenCalledTimes(1);
    expect(setStateSpy).toHaveBeenCalledWith("app-1", { zoom: 2 });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:action", action: "export_sprite", payload: { format: "png" } },
          source: fakeFrameWindow,
        }),
      );
      await Promise.resolve();
    });
    expect(invokeCalls).toEqual([
      {
        cmd: "chat_send_text",
        args: {
          tabId: "tab-main",
          text: '[App "Sprite Studio" (app-1) action: export_sprite]\n{"format":"png"}',
        },
      },
    ]);
    expect(host.querySelector('[data-testid="workspace-app-bridge-notice"]')?.textContent).toContain("Sent to Main");

    const bindTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-bind-trigger"]');
    await act(async () => {
      bindTrigger?.click();
    });
    const coderItem = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes("Coder"),
    );
    await act(async () => {
      coderItem?.click();
    });
    expect(bindSpy).toHaveBeenCalledWith("app-1", "tab-coder");

    const saveTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-save-trigger"]');
    await act(async () => {
      saveTrigger?.click();
    });
    const saveForm = host.querySelector('form[aria-label="Save app to workspace"]');
    await act(async () => {
      saveForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(saveSpy).toHaveBeenCalledWith("app-1", { title: "Sprite Studio", slug: "sprite-studio" });

    const reloadBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reload app"]');
    await act(async () => {
      reloadBtn?.click();
    });
    expect(reloadSpy).toHaveBeenCalledWith("app-1");

    await renderNode(
      <WorkspaceAppView
        app={makeActiveApp({ controller_tab_id: null, controller_tab_title: null })}
        agentTabs={[{ id: "tab-main", title: "Main" }]}
      />,
    );
    const unboundIframe = host.querySelector("iframe") as HTMLIFrameElement;
    Object.defineProperty(unboundIframe, "contentWindow", { configurable: true, value: fakeFrameWindow });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "domios:send", text: "please help" },
          source: fakeFrameWindow,
        }),
      );
    });
    expect(invokeCalls.length).toBe(1);
    expect(host.querySelector('[data-testid="workspace-app-bridge-notice"]')?.textContent).toBe(
      "Bind an agent to send actions",
    );
  });

  it("rewrites remote Mesh peer apps to local isolated /mesh-apps/ origin and never targets remote localhost port", async () => {
    const remoteDirApp = makeActiveApp({
      app_id: "app_1234",
      source: { kind: "dir", path: "/work/game", entry: "dist/index.html" },
      serve_url: "http://127.0.0.1:49999/apps/app_1234/dist/index.html?view=scene",
      revision: 3,
    });
    const remoteUrlApp = makeActiveApp({
      app_id: "app_5678",
      source: { kind: "url", url: "http://127.0.0.1:5173/editor?mode=3d" },
      serve_url: "http://127.0.0.1:5173/editor?mode=3d",
      revision: 2,
    });

    expect(resolveWorkspaceAppIframeUrl(remoteDirApp, "peer-blackstar", null)).toBeNull();
    expect(resolveWorkspaceAppIframeUrl(remoteDirApp, "peer-blackstar", "http://127.0.0.1:54321")).toEqual({
      serveUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_1234/dist/index.html?view=scene",
      iframeUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_1234/dist/index.html?view=scene&rev=3",
    });
    expect(resolveWorkspaceAppIframeUrl(remoteUrlApp, "peer-blackstar", "http://127.0.0.1:54321")).toEqual({
      serveUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_5678/editor?mode=3d",
      iframeUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_5678/editor?mode=3d&rev=2",
    });

    let resolveOrigin!: (origin: string) => void;
    const localOriginSpy = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveOrigin = resolve;
        }),
    );
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      localOrigin: localOriginSpy,
    });
    setRelayTarget("peer-blackstar", "BLACKSTAR");

    const host = await renderNode(
      <WorkspaceAppView
        app={remoteDirApp}
        agentTabs={[{ id: "tab-main", title: "Main" }]}
      />,
    );

    // Must NEVER mount an iframe pointed at the remote peer's 127.0.0.1:49999 before local origin resolves.
    expect(host.querySelector("iframe")).toBeNull();
    expect(localOriginSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveOrigin("http://127.0.0.1:54321");
      await Promise.resolve();
    });

    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("src")).toBe(
      "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_1234/dist/index.html?view=scene&rev=3",
    );
    expect(iframe.getAttribute("src")).not.toContain("49999");

    const posted: Array<{ message: unknown; origin: string }> = [];
    const fakeFrameWindow = {
      postMessage: (message: unknown, origin: string) => {
        posted.push({ message, origin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
      emitDaemonEvent("workspace-app-message", {
        app_id: "app_1234",
        workspace_id: "ws-1",
        payload: { remote: true },
      });
    });

    expect(posted.length).toBeGreaterThanOrEqual(2);
    expect(posted.every((entry) => entry.origin === "http://127.0.0.1:54321")).toBe(true);
    expect(posted[posted.length - 1]).toEqual({
      origin: "http://127.0.0.1:54321",
      message: {
        protocol: "domios.app/1",
        type: "domios:message",
        handle: null,
        sender_tab_id: null,
        sender_tab_title: null,
        payload: { remote: true },
      },
    });
  });
});

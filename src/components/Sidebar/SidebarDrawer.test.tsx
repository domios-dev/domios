import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../lib/types";
import { SidebarDrawer } from "./SidebarDrawer";
import { SidebarDnd } from "./sortable";
import { WorkspaceCardGrid } from "./WorkspaceCardGrid";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("sidebar drawer wiring", () => {
  it.each([true, false])("keeps navigation available when shown (phone=%s)", async (phone) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onNavigate = vi.fn();
    try {
      await act(async () => root.render(
        <SidebarDrawer phone={phone} shown>
          <aside aria-label="Sidebar">
            <nav aria-label="Sidebar views"><button aria-label="Memory" onClick={onNavigate}>Memory</button></nav>
          </aside>
        </SidebarDrawer>,
      ));
      const navigation = host.querySelector('nav[aria-label="Sidebar views"]');
      expect(navigation).not.toBeNull();
      const button = navigation!.querySelector<HTMLButtonElement>('button[aria-label="Memory"]')!;
      expect(button).not.toBeNull();
      expect(button.closest('[aria-hidden="true"]')).toBeNull();
      await act(async () => button.click());
      expect(onNavigate).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("slides only when it opens or closes, never when it first renders closed", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const drawer = () => host.querySelector<HTMLElement>('[data-testid="sidebar-drawer"]')!;
    try {
      await act(async () => root.render(<SidebarDrawer phone shown={false}><aside aria-label="Sidebar" /></SidebarDrawer>));
      expect(drawer().hasAttribute("data-sliding")).toBe(false);
      await act(async () => root.render(<SidebarDrawer phone shown><aside aria-label="Sidebar" /></SidebarDrawer>));
      expect(drawer().hasAttribute("data-sliding")).toBe(true);
      await act(async () => drawer().dispatchEvent(Object.assign(new Event("transitionend", { bubbles: true }), { propertyName: "transform" })));
      expect(drawer().hasAttribute("data-sliding")).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("hides retained navigation from accessibility and interaction while closed", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(
        <SidebarDrawer phone shown={false}><aside aria-label="Sidebar" /></SidebarDrawer>,
      ));
      const sidebar = host.querySelector('aside[aria-label="Sidebar"]')!;
      expect(sidebar.closest('[aria-hidden="true"]')).not.toBeNull();
      expect(sidebar.closest("[inert]")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("skips WorkspaceCardGrid clientWidth reads and ResizeObserver while phone drawer is closed, then sizes columns on the first open frame", async () => {
    let gridObserves = 0;
    let clientWidthReads = 0;
    let width = 260;
    let roCallback: ResizeObserverCallback | null = null;
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset?.testid === "workspace-card-scroll") {
          clientWidthReads += 1;
          return width;
        }
        return origClientWidth?.get?.call(this) ?? 0;
      },
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(private cb: ResizeObserverCallback) {}
      observe(target: Element) {
        if ((target as HTMLElement).dataset?.testid === "workspace-card-scroll") {
          gridObserves += 1;
          roCallback = this.cb;
        }
      }
      disconnect() {}
    });

    const workspaces: Workspace[] = [
      { id: "w1", name: "Alpha", tabs: [], active_tab_id: null, cwd: null },
      { id: "w2", name: "Beta", tabs: [], active_tab_id: null, cwd: null },
    ];
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const renderDrawer = (phone: boolean, shown: boolean) => (
      <SidebarDrawer phone={phone} shown={shown}>
        <SidebarDnd handlers={{ reorderTabs: () => {}, reorderDisplay: () => {}, reorderWorkspaces: () => {} }}>
          <WorkspaceCardGrid
            workspaces={workspaces}
            selectedWorkspaceId="w1"
            statuses={{}}
            workingByWorkspace={{}}
            sortIds={["ws:w1", "ws:w2"]}
            onSelect={() => {}}
            onCreate={() => {}}
          />
        </SidebarDnd>
      </SidebarDrawer>
    );

    try {
      // Closed phone drawer: zero layout reads and zero grid ResizeObservers.
      await act(async () => root.render(renderDrawer(true, false)));
      expect(clientWidthReads).toBe(0);
      expect(gridObserves).toBe(0);

      // Opening drawer computes exact columns synchronously in useLayoutEffect (first frame).
      await act(async () => root.render(renderDrawer(true, true)));
      expect(clientWidthReads).toBe(1);
      expect(gridObserves).toBe(1);
      const grid = host.querySelector<HTMLElement>('[data-testid="workspace-card-grid"]')!;
      expect(grid.style.gridTemplateColumns).toBe("repeat(5, 42px)");

      // Subsequent resize uses ResizeObserver entry.contentRect.width without reading host.clientWidth.
      await act(async () => {
        const scrollHost = host.querySelector<HTMLElement>('[data-testid="workspace-card-scroll"]')!;
        roCallback?.([{ target: scrollHost, contentRect: { width: 170 } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      });
      expect(clientWidthReads).toBe(1);
      expect(grid.style.gridTemplateColumns).toBe("repeat(3, 42px)");

      // Desktop sidebar (phone=false, shown=true) continues to measure on mount as before.
      width = 260;
      await act(async () => root.render(renderDrawer(false, true)));
      expect(grid.style.gridTemplateColumns).toBe("repeat(3, 42px)");
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

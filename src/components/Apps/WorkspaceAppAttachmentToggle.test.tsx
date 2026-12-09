import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceAppsStoreForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const app: ActiveAppInstance = {
  app_id: "app-browser",
  slug: "browser",
  workspace_id: "ws-1",
  title: "Browser",
  description: "",
  icon: "layout",
  open_handles: [],
  saved: true,
  source: { kind: "dir", path: "/tmp/app-browser" },
  serve_url: "http://127.0.0.1:45123/index.html",
  frame_url: "http://127.0.0.1:45123/index.html",
  controller_tab_id: null,
  controller_tab_title: null,
  scope: { kind: "general" },
  revision: 1,
  state: null,
  created_at: 1000,
};

let host: HTMLElement;
let root: Root;

function chip(): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>('button[aria-label="Browser"]')!;
}

async function renderChip(onOpen = vi.fn()) {
  await act(async () => {
    root.render(
      <WorkspaceAppAttachmentRow
        app={app}
        workspaceId="ws-1"
        isActive={false}
        insetPx={0}
        sortable={false}
        onOpen={onOpen}
        onClose={vi.fn()}
      />,
    );
  });
  return onOpen;
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  workspaceAppWindowStore.reset();
  __resetWorkspaceAppsStoreForTest();
});

describe("attachment chip toggle", () => {
  it("reports unpressed while the panel is closed and opens it on click", async () => {
    const onOpen = await renderChip();
    expect(chip().getAttribute("aria-pressed")).toBe("false");
    await act(async () => chip().click());
    expect(onOpen).toHaveBeenCalledWith("ws-1", "app-browser");
  });

  it("follows a docked panel's open state and closes it on the second click", async () => {
    workspaceAppWindowStore.dockApp(app.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });
    const onOpen = await renderChip();
    expect(chip().getAttribute("aria-pressed")).toBe("true");

    await act(async () => chip().click());
    expect(onOpen).not.toHaveBeenCalled();
    expect(workspaceAppWindowStore.get().zones.right.order).not.toContain("app-browser");
    expect(chip().getAttribute("aria-pressed")).toBe("false");

    await act(async () => chip().click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("clears the active selection when the active panel is toggled off", async () => {
    workspaceAppsSelectionStore.openApp("ws-1", app.app_id);
    await act(async () => {
      root.render(
        <WorkspaceAppAttachmentRow app={app} workspaceId="ws-1" isActive insetPx={0} sortable={false} onOpen={vi.fn()} onClose={vi.fn()} />,
      );
    });
    expect(chip().getAttribute("aria-pressed")).toBe("true");
    await act(async () => chip().click());
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
  });
});

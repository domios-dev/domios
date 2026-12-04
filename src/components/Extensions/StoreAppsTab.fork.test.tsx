import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { StoreAppsTab, type StoreAppsData } from "./StoreAppsTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const coreCanvas: SavedWorkspaceApp = {
  id: "core:canvas",
  slug: "canvas",
  workspace_id: "ws-general",
  scope: { kind: "general" },
  installed_scopes: [{ kind: "general" }],
  core: true,
  title: "Canvas",
  description: "Visual board",
  icon: "layout",
  source: { kind: "core", slug: "canvas", entry: "index.html" },
  protocol_version: 1,
  created_at: 0,
  updated_at: 0,
};

const forkedCanvas: SavedWorkspaceApp = {
  ...coreCanvas,
  id: "app_fork0001",
  core: false,
  source: { kind: "dir", path: "/data/apps/canvas", entry: "index.html" },
  forked_from: { slug: "canvas", revision: 2, version: "h1", upstream_updated: true },
};

describe("StoreAppsTab bundled-app forks", () => {
  let host: HTMLDivElement;
  let root: Root;
  let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let fork: ReturnType<typeof vi.fn<(slug: string) => Promise<unknown>>>;
  let unfork: ReturnType<typeof vi.fn<(slug: string) => Promise<SavedWorkspaceApp>>>;

  beforeEach(() => {
    refresh = vi.fn(async () => undefined);
    fork = vi.fn(async () => ({}));
    unfork = vi.fn(async () => coreCanvas);
    __resetWorkspaceAppsStoreForTest();
    __setWorkspaceAppsClientForTest({ fork, unfork });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    __resetWorkspaceAppsStoreForTest();
  });

  async function render(saved: SavedWorkspaceApp[]) {
    const data: StoreAppsData = { response: { active: [], saved }, loading: false, loaded: true, error: null, refresh };
    await act(async () => {
      root.render(
        <StoreAppsTab
          data={data}
          filter="all"
          query=""
          onClearSearch={() => {}}
          onShowAll={() => {}}
          selectedId={null}
          onSelectId={() => {}}
        />,
      );
    });
  }

  async function openMenu(appId: string) {
    const button = host.querySelector<HTMLButtonElement>(
      `[data-testid="store-app-card"][data-app-id="${appId}"] [data-testid="store-app-menu-btn"]`,
    )!;
    await act(async () => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
  }

  async function click(selector: string) {
    await act(async () => {
      document.querySelector<HTMLButtonElement>(selector)!.click();
    });
  }

  it("offers Fork on a bundled app and forks once, only after the owner confirms", async () => {
    await render([coreCanvas]);
    await openMenu("core:canvas");
    expect(document.querySelector('[data-testid="store-app-unfork-item"]')).toBeNull();
    expect(document.querySelector('[data-testid="store-app-delete-item"]')).toBeNull();

    await click('[data-testid="store-app-fork-item"]');
    expect(fork).not.toHaveBeenCalled();
    await click('[data-testid="store-app-fork-confirm-confirm"]');
    expect(fork).toHaveBeenCalledExactlyOnceWith("canvas");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("marks a fork whose upstream moved and unforks it after confirmation instead of deleting", async () => {
    await render([forkedCanvas]);
    const card = host.querySelector('[data-testid="store-app-card"][data-app-id="app_fork0001"]')!;
    expect(card.querySelector('[data-testid="store-app-upstream-updated"]')).not.toBeNull();

    await openMenu("app_fork0001");
    expect(document.querySelector('[data-testid="store-app-fork-item"]')).toBeNull();
    expect(document.querySelector('[data-testid="store-app-delete-item"]')).toBeNull();
    await click('[data-testid="store-app-unfork-item"]');
    expect(unfork).not.toHaveBeenCalled();
    await click('[data-testid="store-app-unfork-confirm-confirm"]');
    expect(unfork).toHaveBeenCalledExactlyOnceWith("canvas");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("recognizes a consent-created fork after loading the saved catalog", async () => {
    await render([{ ...forkedCanvas, id: "app_55e41e88", slug: "canvas-copy" }]);
    await openMenu("app_55e41e88");
    expect(document.querySelector('[data-testid="store-app-delete-item"]')).toBeNull();
    await click('[data-testid="store-app-unfork-item"]');
    await click('[data-testid="store-app-unfork-confirm-confirm"]');
    expect(unfork).toHaveBeenCalledExactlyOnceWith("canvas-copy");
  });

  it("shows no upstream badge while the fork is current", async () => {
    await render([{ ...forkedCanvas, forked_from: { slug: "canvas", revision: 2 } }]);
    expect(host.querySelector('[data-testid="store-app-fork-origin"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="store-app-upstream-updated"]')).toBeNull();
  });
});

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { __emitAppSurfaceCrashedForTest, isAppSurfaceCrash } from "./appSurfaceFaults";
import { isAppMessageOrigin } from "./workspaceAppBridgeModel";
import { WorkspaceAppView } from "./WorkspaceAppView";

const SITE_A = "http://app-a.localhost:17685";
const SITE_B = "http://app-b.localhost:17685";

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app_a",
    slug: null,
    workspace_id: "ws-1",
    title: "Stroika",
    description: null,
    icon: null,
    saved: false,
    source: { kind: "dir", path: "/tmp/stroika" },
    serve_url: `${SITE_A}/apps/app_a/index.html`,
    controller_tab_id: null,
    controller_tab_title: null,
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

let mounted: { host: HTMLDivElement; root: Root } | null = null;

async function render(app: ActiveAppInstance): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  mounted = { host, root: createRoot(host) };
  await act(async () => {
    mounted!.root.render(<WorkspaceAppView app={app} agentTabs={[]} />);
  });
  return host;
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  __setWorkspaceAppsClientForTest({ list: vi.fn(async () => ({ active: [], saved: [] })) });
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
});

afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  __resetWorkspaceAppsStoreForTest();
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("app identity", () => {
  it("trusts a message only from the exact origin of the app's own site", () => {
    const serveUrl = `${SITE_A}/apps/app_a/index.html`;
    expect(isAppMessageOrigin(SITE_A, serveUrl)).toBe(true);
    expect(isAppMessageOrigin(SITE_B, serveUrl)).toBe(false);
    expect(isAppMessageOrigin("http://127.0.0.1:17685", serveUrl)).toBe(false);
    expect(isAppMessageOrigin("null", serveUrl)).toBe(false);
  });

  it("attributes a renderer crash to the app by id or by its site origin only", () => {
    const serveUrl = `${SITE_A}/apps/app_a/index.html`;
    expect(isAppSurfaceCrash({ app_ids: [], origins: [SITE_A] }, "app_a", serveUrl)).toBe(true);
    expect(isAppSurfaceCrash({ app_ids: ["app_a"], origins: [] }, "app_a", serveUrl)).toBe(true);
    expect(isAppSurfaceCrash({ app_ids: ["app_b"], origins: [SITE_B] }, "app_a", serveUrl)).toBe(false);
  });
});

describe("WorkspaceAppView isolation", () => {
  it("ignores a message from the app's frame window once it is no longer on the app's origin", async () => {
    const host = await render(makeApp());
    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    const posted: string[] = [];
    const frameWindow = { postMessage: (_message: unknown, origin: string) => posted.push(origin) } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: frameWindow });
    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });
    const afterInit = posted.length;
    const ready = (origin: string) =>
      new MessageEvent("message", { data: { protocol: "domios.app/1", type: "domios:ready" }, source: frameWindow, origin });

    await act(async () => {
      window.dispatchEvent(ready(SITE_B));
    });
    expect(posted.length).toBe(afterInit);

    await act(async () => {
      window.dispatchEvent(ready(SITE_A));
    });
    expect(posted.slice(afterInit)).toEqual([SITE_A]);
  });

  it("shows a stopped state when only this app's renderer dies, and Reload brings up a fresh frame", async () => {
    const host = await render(makeApp());
    const firstSrc = host.querySelector("iframe")?.getAttribute("src");

    await act(async () => {
      __emitAppSurfaceCrashedForTest({ app_ids: [], origins: [SITE_B] });
    });
    expect(host.querySelector('[data-testid="workspace-app-stopped"]')).toBeNull();

    await act(async () => {
      __emitAppSurfaceCrashedForTest({ app_ids: [], origins: [SITE_A] });
    });
    const stopped = host.querySelector('[data-testid="workspace-app-stopped"]');
    expect(stopped?.getAttribute("role")).toBe("alert");

    await act(async () => {
      stopped?.querySelector("button")?.click();
    });
    expect(host.querySelector('[data-testid="workspace-app-stopped"]')).toBeNull();
    const srcs = [...host.querySelectorAll("iframe")].map((frame) => frame.getAttribute("src"));
    expect(srcs.some((src) => src !== firstSrc)).toBe(true);
  });
});

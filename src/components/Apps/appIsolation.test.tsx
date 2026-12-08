import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { __setNativeShellForAppFramesForTest } from "../../lib/appFrameAdmission";

const shellInvoke = vi.hoisted(() => ({
  handler: (async () => undefined) as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: (cmd: string, args?: Record<string, unknown>) => shellInvoke.handler(cmd, args),
}));
import { clearRelayTarget, setRelayTarget } from "../../lib/webApi";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { __emitAppSurfaceCrashedForTest, isAppSurfaceCrash } from "./appSurfaceFaults";
import { isEmbedMessageOrigin } from "../../../packages/chat-ui/src/blocks/chatEmbedBridgeRouter";
import { appTargetOrigin, isAppMessageOrigin } from "./workspaceAppBridgeModel";
import { WorkspaceAppView } from "./WorkspaceAppView";

const SITE_A = "http://app-a.localhost:17685";
const SITE_B = "http://app-b.localhost:17685";
// serve_url: what processes use. Shared by every app on Windows, so it must never be framed or trusted.
const TOOLING = "http://127.0.0.1:17685";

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
    serve_url: `${TOOLING}/apps/app_a/index.html`,
    frame_url: `${SITE_A}/apps/app_a/index.html`,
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
  clearRelayTarget();
  __setNativeShellForAppFramesForTest(null);
  shellInvoke.handler = async () => undefined;
});

describe("app identity", () => {
  it("trusts a message only from the exact origin of the app's own site", () => {
    const serveUrl = `${SITE_A}/apps/app_a/index.html`;
    expect(isAppMessageOrigin(SITE_A, serveUrl)).toBe(true);
    expect(isAppMessageOrigin(SITE_B, serveUrl)).toBe(false);
    expect(isAppMessageOrigin("http://127.0.0.1:17685", serveUrl)).toBe(false);
    expect(isAppMessageOrigin("null", serveUrl)).toBe(false);
  });

  it("fails closed when a frame URL has no concrete origin", () => {
    for (const unusable of ["", "not a url", "about:blank", "data:text/html,x"]) {
      expect(appTargetOrigin(unusable)).toBeNull();
      expect(isAppMessageOrigin("null", unusable)).toBe(false);
      expect(isAppMessageOrigin(SITE_A, unusable)).toBe(false);
    }
    expect(isEmbedMessageOrigin(SITE_A, SITE_A)).toBe(true);
    expect(isEmbedMessageOrigin(SITE_B, SITE_A)).toBe(false);
    expect(isEmbedMessageOrigin(SITE_A, "*")).toBe(false);
    expect(isEmbedMessageOrigin("null", "null")).toBe(false);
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
    expect(new URL(iframe.getAttribute("src") ?? "").origin).toBe(SITE_A);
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
      window.dispatchEvent(ready(TOOLING));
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

  it("does not render a hidden app unless the app holds the keepalive lease", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
    await act(async () => {
      mounted!.root.render(<WorkspaceAppView app={makeApp()} agentTabs={[]} surfaceVisible={false} />);
    });
    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe.style.display).toBe("none");
    const frameWindow = { postMessage: () => undefined } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: frameWindow });
    const keepalive = (origin: string, active: boolean) =>
      new MessageEvent("message", {
        data: { protocol: "domios.app/1", type: "domios:keepalive", active },
        source: frameWindow,
        origin,
      });

    await act(async () => {
      window.dispatchEvent(keepalive(TOOLING, true));
    });
    expect(iframe.style.display).toBe("none");

    await act(async () => {
      window.dispatchEvent(keepalive(SITE_A, true));
    });
    expect(iframe.style.display).toBe("");
    expect(iframe.style.visibility).toBe("hidden");

    await act(async () => {
      window.dispatchEvent(keepalive(SITE_A, false));
    });
    expect(iframe.style.display).toBe("none");

    // A new document (reload, in-frame navigation) starts without a lease until its bridge restates it.
    await act(async () => {
      window.dispatchEvent(keepalive(SITE_A, true));
    });
    expect(iframe.style.visibility).toBe("hidden");
    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(iframe.style.display).toBe("none");
    await act(async () => {
      window.dispatchEvent(keepalive(SITE_A, true));
    });
    expect(iframe.style.visibility).toBe("hidden");
  });

  it("clears the stopped state when the app reloads to a new revision", async () => {
    const host = await render(makeApp());
    await act(async () => {
      __emitAppSurfaceCrashedForTest({ app_ids: ["app_a"], origins: [] });
    });
    expect(host.querySelector('[data-testid="workspace-app-stopped"]')).not.toBeNull();

    await act(async () => {
      mounted!.root.render(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} />);
    });
    expect(host.querySelector('[data-testid="workspace-app-stopped"]')).toBeNull();
  });
});

describe("remote app sites", () => {
  it("asks the daemon on every showing and holds the site only while the frame shows it", async () => {
    const localOrigin = vi.fn(async (_peer: string, _app: string, _frame?: string) => "http://127.0.0.1:41001");
    const releaseLocalOrigin = vi.fn(async (_peer: string, _app: string, _frame: string) => undefined);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      localOrigin,
      releaseLocalOrigin,
    });
    setRelayTarget("peer-b", "PEER B");
    const remote = makeApp();

    await render(remote);
    expect(localOrigin.mock.calls).toEqual([["peer-b", "app_a", expect.any(String)]]);
    const firstFrame = localOrigin.mock.calls[0][2];

    await act(async () => mounted!.root.unmount());
    mounted!.host.remove();
    mounted = null;
    expect(releaseLocalOrigin.mock.calls).toEqual([["peer-b", "app_a", firstFrame]]);

    // A cached origin is only a first-paint hint: the next showing asks again, under a new frame id.
    await render(remote);
    expect(localOrigin).toHaveBeenCalledTimes(2);
    expect(localOrigin.mock.calls[1][2]).not.toBe(firstFrame);
  });
});

describe("native shell navigation guard", () => {
  it("mounts an app frame only after the shell admits the app's site", async () => {
    let admit!: (ok: boolean) => void;
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    shellInvoke.handler = (cmd, args) => {
      calls.push([cmd, args]);
      return new Promise((resolve) => {
        admit = resolve;
      });
    };
    __setNativeShellForAppFramesForTest(true);

    const host = await render(makeApp());
    expect(host.querySelector("iframe")).toBeNull();
    expect(calls).toEqual([["admit_app_frame_origin", { origin: SITE_A, urlSource: false }]]);

    await act(async () => {
      admit(true);
    });
    expect(host.querySelector("iframe")?.getAttribute("src")).toContain(SITE_A);
  });

  it("admits a url app's local dev server as a url source", async () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    shellInvoke.handler = async (_cmd, args) => {
      calls.push(args);
      return true;
    };
    __setNativeShellForAppFramesForTest(true);
    const dev = "http://localhost:5173/";
    const host = await render(makeApp({ source: { kind: "url", url: dev }, serve_url: dev, frame_url: dev }));
    expect(calls).toEqual([{ origin: "http://localhost:5173", urlSource: true }]);
    expect(host.querySelector("iframe")?.getAttribute("src")).toContain("http://localhost:5173/");
  });
});

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { __setNativeShellForAppFramesForTest } from "../../lib/appFrameAdmission";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { clearRelayTarget, setRelayTarget, WebApiError } from "../../lib/webApi";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
  type RemoteAppFrameRequest,
  type RemoteAppFrameResponse,
} from "../../lib/workspaceApps";
import { APP_FRAME_OPAQUE_SANDBOX, APP_FRAME_SANDBOX } from "./appSurfaceHost";
import {
  __setRemoteAppFrameModeForTest,
  buildRemoteAppFrameUrl,
  describeRemoteFrameError,
  isLoopbackHostname,
  REMOTE_FRAME_BRIDGE_TIMEOUT_MS,
  REMOTE_FRAME_LOAD_STALL_MS,
  remoteFrameExpectsBridge,
  remoteFrameRenewDelayMs,
  shouldUseRemoteAppFrame,
} from "./remoteAppFrameModel";
import {
  isAppMessageOrigin,
  isAuthorizedAppMessage,
  isAuthorizedOpaqueBridgeHandshake,
} from "./workspaceAppBridgeModel";
import { WorkspaceAppView } from "./WorkspaceAppView";

const SITE_A = "http://app-a.localhost:17685";
const TOOLING = "http://127.0.0.1:17685";

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app_video",
    slug: "video-studio",
    workspace_id: "ws-1",
    title: "Video Studio",
    description: null,
    icon: null,
    saved: true,
    source: { kind: "dir", path: "/tmp/video-studio" },
    serve_url: `${TOOLING}/apps/app_video/index.html`,
    frame_url: `${SITE_A}/apps/app_video/index.html`,
    controller_tab_id: null,
    controller_tab_title: null,
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeTicket(overrides: Partial<RemoteAppFrameResponse> = {}): RemoteAppFrameResponse {
  const ticket = overrides.ticket ?? "a".repeat(64);
  return {
    ticket,
    url: `/app-frames/${ticket}/index.html`,
    base_url: `/app-frames/${ticket}`,
    expires_at: Date.now() + 600_000,
    ttl_ms: 600_000,
    nonce: "b".repeat(32),
    ...overrides,
  };
}

let mounted: { host: HTMLDivElement; root: Root } | null = null;

async function renderView(app: ActiveAppInstance, props: Partial<Parameters<typeof WorkspaceAppView>[0]> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  mounted = { host, root: createRoot(host) };
  await act(async () => {
    mounted!.root.render(<WorkspaceAppView app={app} agentTabs={[]} {...props} />);
  });
  return host;
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  __setRemoteAppFrameModeForTest(null);
  __setNativeShellForAppFramesForTest(false);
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
  __setRemoteAppFrameModeForTest(null);
  __setNativeShellForAppFramesForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  clearRelayTarget();
});

describe("remote app frame address decision", () => {
  it("recognizes loopback/localhost names and never enables remote frames on native shell or localhost", () => {
    for (const local of ["localhost", "app-1.localhost", "127.0.0.1", "127.0.1.9", "::1", "[::1]", "LOCALHOST."]) {
      expect(isLoopbackHostname(local)).toBe(true);
      expect(shouldUseRemoteAppFrame({ isWeb: true, hostname: local })).toBe(false);
    }
    for (const remote of ["198.51.100.5", "my-pc.example.test", "192.0.2.40", "domios.example.com"]) {
      expect(isLoopbackHostname(remote)).toBe(false);
      expect(shouldUseRemoteAppFrame({ isWeb: false, hostname: remote })).toBe(false);
      expect(shouldUseRemoteAppFrame({ isWeb: true, hostname: remote })).toBe(true);
    }
    expect(shouldUseRemoteAppFrame({ isWeb: true, hostname: "" })).toBe(false);
  });

  it("keeps remote frame URLs strictly relative while preserving query, hash, revision, and reload", () => {
    const app = makeApp({
      serve_url: `${TOOLING}/apps/app_video/index.html?project=demo#timeline`,
      revision: 3,
    });
    expect(buildRemoteAppFrameUrl("/app-frames/t1/index.html", app, 0)).toBe(
      "/app-frames/t1/index.html?project=demo&rev=3#timeline",
    );
    expect(buildRemoteAppFrameUrl("/app-frames/t1/index.html", app, 2)).toBe(
      "/app-frames/t1/index.html?project=demo&rev=3&reload=2#timeline",
    );
  });

  it("schedules renewal ahead of expiry and redacts ticket paths from error text", () => {
    const now = 1_000_000;
    expect(remoteFrameRenewDelayMs(now + 600_000, 600_000, now)).toBe(300_000);
    expect(remoteFrameRenewDelayMs(now + 30_000, 600_000, now)).toBe(0);
    expect(remoteFrameRenewDelayMs(now - 5_000, 600_000, now)).toBe(0);
    expect(describeRemoteFrameError(new Error("GET /app-frames/secret_ticket_123/index.html failed"), "Video")).toBe(
      "GET /app-frames/<redacted>/index.html failed",
    );
  });
});

describe("opaque remote frame authority", () => {
  it("keeps strict concrete-origin trust on desktop/local and requires origin=null + exact nonce for opaque frames", () => {
    const serveUrl = `${SITE_A}/apps/app_video/index.html`;
    expect(isAppMessageOrigin("null", serveUrl)).toBe(false);
    expect(isAuthorizedAppMessage("null", { mode: "origin", frameUrl: serveUrl }, "nonce123")).toBe(false);
    expect(isAuthorizedAppMessage(SITE_A, { mode: "origin", frameUrl: serveUrl })).toBe(true);

    expect(isAuthorizedOpaqueBridgeHandshake("null", "nonce123", "nonce123")).toBe(true);
    expect(isAuthorizedOpaqueBridgeHandshake("null", "wrong", "nonce123")).toBe(false);
    expect(isAuthorizedOpaqueBridgeHandshake("null", undefined, "nonce123")).toBe(false);
    expect(isAuthorizedOpaqueBridgeHandshake("https://my-pc.example.test", "nonce123", "nonce123")).toBe(false);
    expect(isAuthorizedOpaqueBridgeHandshake("null", "", "")).toBe(false);
  });

  it("frames remote apps under /app-frames/<ticket>/ without allow-same-origin and trusts only the verified MessagePort", async () => {
    const ticket = makeTicket();
    const requestRemoteFrame = vi.fn(async (_appId: string, _req?: RemoteAppFrameRequest) => ticket);
    const revokeRemoteFrame = vi.fn(async (_appId: string, _ticket: string) => undefined);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      requestRemoteFrame,
      revokeRemoteFrame,
    });
    __setRemoteAppFrameModeForTest(true);

    const host = await renderView(makeApp());
    expect(requestRemoteFrame).toHaveBeenCalledWith("app_video", { peer_id: null, entry: null });

    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("src")).toBe(`/app-frames/${ticket.ticket}/index.html?rev=1`);
    expect(iframe.getAttribute("sandbox")).toBe(APP_FRAME_OPAQUE_SANDBOX);
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

    const postMessageSpy = vi.fn();
    const frameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: frameWindow });

    // Wrong nonce and non-null origin handshakes are rejected and their offered ports are closed.
    const badNonce = new MessageChannel();
    const badClose = vi.spyOn(badNonce.port2, "close");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: frameWindow,
          data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: "wrong-nonce" },
          ports: [badNonce.port2],
        }),
      );
    });
    expect(badClose).toHaveBeenCalledTimes(1);
    badNonce.port1.close();

    const badOrigin = new MessageChannel();
    const badOriginClose = vi.spyOn(badOrigin.port2, "close");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example",
          source: frameWindow,
          data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: ticket.nonce },
          ports: [badOrigin.port2],
        }),
      );
    });
    expect(badOriginClose).toHaveBeenCalledTimes(1);
    badOrigin.port1.close();

    // Verified handshake (origin="null", exact frameWindow, exact nonce) binds the private MessagePort.
    const good = new MessageChannel();
    const receivedByApp: Array<Record<string, unknown>> = [];
    good.port1.onmessage = (ev) => receivedByApp.push(ev.data as Record<string, unknown>);
    good.port1.start();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: frameWindow,
          data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: ticket.nonce },
          ports: [good.port2],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    // Host never falls back to window.postMessage(..., "*") for opaque frames.
    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(receivedByApp.some((msg) => msg.type === "domios:init" && msg.appId === "app_video")).toBe(true);
    good.port1.close();
  });

  it("uses the same remote-frame route for paired-machine (Mesh) apps on a remote web client", async () => {
    const ticket = makeTicket({ ticket: "c".repeat(64) });
    const requestRemoteFrame = vi.fn(async () => ticket);
    const localOrigin = vi.fn(async () => "http://mesh-peer.localhost:17685");
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      requestRemoteFrame,
      revokeRemoteFrame: vi.fn(async () => undefined),
      localOrigin,
    });
    __setRemoteAppFrameModeForTest(true);
    setRelayTarget("peer-mac", "Mac Studio");

    const host = await renderView(makeApp());
    expect(localOrigin).not.toHaveBeenCalled();
    expect(requestRemoteFrame).toHaveBeenCalledWith("app_video", { peer_id: "peer-mac", entry: "index.html" });
    expect(host.querySelector("iframe")?.getAttribute("src")).toBe(`/app-frames/${ticket.ticket}/index.html?rev=1`);
  });

  it("keeps desktop/local framing unchanged with APP_FRAME_SANDBOX and app.frame_url", async () => {
    const requestRemoteFrame = vi.fn();
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      requestRemoteFrame,
    });
    __setRemoteAppFrameModeForTest(false);

    const host = await renderView(makeApp());
    expect(requestRemoteFrame).not.toHaveBeenCalled();
    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe.getAttribute("src")).toBe(`${SITE_A}/apps/app_video/index.html?rev=1`);
    expect(iframe.getAttribute("sandbox")).toBe(APP_FRAME_SANDBOX);
  });
});

describe("remote frame renewal, wake, 404 re-mint, revocation, and load failure UI", () => {
  it("renews in place on reconnect without reloading, re-mints on 404, and revokes on unmount", async () => {
    const first = makeTicket({ ticket: "1".repeat(64), nonce: "a".repeat(32) });
    const second = makeTicket({ ticket: "2".repeat(64), nonce: "d".repeat(32) });
    let call = 0;
    const requestRemoteFrame = vi.fn(async (_appId: string, req?: RemoteAppFrameRequest) => {
      call += 1;
      if (call === 1) return first;
      if (call === 2) {
        expect(req?.ticket).toBe(first.ticket);
        return { ...first, expires_at: Date.now() + 900_000 };
      }
      if (call === 3) {
        expect(req?.ticket).toBe(first.ticket);
        throw new WebApiError(404, "/api/apps/app_video/remote-frame", "Ticket expired");
      }
      expect(req?.ticket).toBeUndefined();
      return second;
    });
    const revokeRemoteFrame = vi.fn(async () => undefined);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      requestRemoteFrame,
      revokeRemoteFrame,
    });
    __setRemoteAppFrameModeForTest(true);

    const host = await renderView(makeApp());
    const initialIframe = host.querySelector("iframe") as HTMLIFrameElement;
    const initialSrc = initialIframe.getAttribute("src");
    expect(initialSrc).toContain(first.ticket);

    // Reconnect renews the same ticket in place -> same iframe src, zero reload.
    await act(async () => {
      window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT));
      await Promise.resolve();
    });
    expect(requestRemoteFrame).toHaveBeenCalledTimes(2);
    expect(host.querySelector("iframe")?.getAttribute("src")).toBe(initialSrc);

    // BFCache pagehide (persisted=true) must NOT revoke the dormant ticket.
    await act(async () => {
      const ev = new Event("pagehide") as PageTransitionEvent;
      Object.defineProperty(ev, "persisted", { value: true });
      window.dispatchEvent(ev);
    });
    expect(revokeRemoteFrame).not.toHaveBeenCalled();

    // 404 on next wake re-mints a fresh ticket and swaps the iframe src.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requestRemoteFrame).toHaveBeenCalledTimes(4);
    const srcs = [...host.querySelectorAll("iframe")].map((el) => el.getAttribute("src"));
    expect(srcs.some((src) => src?.includes(second.ticket))).toBe(true);

    // Unmount revokes the active ticket.
    await act(async () => mounted!.root.unmount());
    mounted!.host.remove();
    mounted = null;
    expect(revokeRemoteFrame).toHaveBeenCalledWith("app_video", second.ticket);
  });

  it("shows a plain failure message with Reload when ticket minting fails and recovers on click", async () => {
    const ticket = makeTicket({ ticket: "9".repeat(64) });
    let failNext = true;
    const requestRemoteFrame = vi.fn(async () => {
      if (failNext) {
        failNext = false;
        throw new Error("Daemon unreachable");
      }
      return ticket;
    });
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      requestRemoteFrame,
      revokeRemoteFrame: vi.fn(async () => undefined),
    });
    __setRemoteAppFrameModeForTest(true);

    const host = await renderView(makeApp());
    const alert = host.querySelector('[data-testid="workspace-app-load-error"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Could not load Video Studio");
    expect(host.querySelector("iframe")).toBeNull();

    await act(async () => {
      alert?.querySelector("button")?.click();
    });
    expect(host.querySelector('[data-testid="workspace-app-load-error"]')).toBeNull();
    expect(host.querySelector("iframe")?.getAttribute("src")).toContain(ticket.ticket);
  });

  it("shows Reload when an HTML remote frame loads without bridge.js (e.g. HTTP 404/502) and clears if bridge connects later", async () => {
    vi.useFakeTimers();
    try {
      const ticket = makeTicket({ ticket: "7".repeat(64), nonce: "7".repeat(32) });
      __setWorkspaceAppsClientForTest({
        list: vi.fn(async () => ({ active: [], saved: [] })),
        requestRemoteFrame: vi.fn(async () => ticket),
        revokeRemoteFrame: vi.fn(async () => undefined),
      });
      __setRemoteAppFrameModeForTest(true);

      const host = await renderView(makeApp());
      const iframe = host.querySelector("iframe") as HTMLIFrameElement;
      const frameWindow = { postMessage: vi.fn() } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: frameWindow });

      await act(async () => {
        iframe.dispatchEvent(new Event("load"));
      });
      expect(host.querySelector('[data-testid="workspace-app-load-error"]')).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(REMOTE_FRAME_BRIDGE_TIMEOUT_MS + 50);
      });
      // Error overlay appears with Reload while the iframe stays mounted underneath.
      expect(host.querySelector('[data-testid="workspace-app-load-error"]')).not.toBeNull();
      expect(host.querySelector("iframe")).toBe(iframe);

      // Slow phone finishes loading and connects bridge.js -> error overlay disappears automatically.
      const ch = new MessageChannel();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "null",
            source: frameWindow,
            data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: ticket.nonce },
            ports: [ch.port2],
          }),
        );
      });
      expect(host.querySelector('[data-testid="workspace-app-load-error"]')).toBeNull();
      ch.port1.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a recoverable stall alert after 15s and clears automatically when a slow phone finishes loading", async () => {
    vi.useFakeTimers();
    try {
      const ticket = makeTicket({ ticket: "6".repeat(64), nonce: "6".repeat(32) });
      __setWorkspaceAppsClientForTest({
        list: vi.fn(async () => ({ active: [], saved: [] })),
        requestRemoteFrame: vi.fn(async () => ticket),
        revokeRemoteFrame: vi.fn(async () => undefined),
      });
      __setRemoteAppFrameModeForTest(true);

      const host = await renderView(makeApp());
      const iframe = host.querySelector("iframe") as HTMLIFrameElement;
      const frameWindow = { postMessage: vi.fn() } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: frameWindow });

      await act(async () => {
        vi.advanceTimersByTime(REMOTE_FRAME_LOAD_STALL_MS + 50);
      });
      expect(host.querySelector('[data-testid="workspace-app-load-error"]')).not.toBeNull();
      expect(host.querySelector("iframe")).toBe(iframe);

      const ch = new MessageChannel();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "null",
            source: frameWindow,
            data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: ticket.nonce },
            ports: [ch.port2],
          }),
        );
      });
      expect(host.querySelector('[data-testid="workspace-app-load-error"]')).toBeNull();
      ch.port1.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never covers non-bridge remote pages (external url apps or non-HTML entries) after onLoad", async () => {
    expect(remoteFrameExpectsBridge(makeApp({ source: { kind: "url", url: "http://localhost:5173/" } }))).toBe(false);
    expect(
      remoteFrameExpectsBridge(
        makeApp({ source: { kind: "dir", path: "/tmp/svg", entry: "diagram.svg" }, serve_url: `${TOOLING}/apps/app_video/diagram.svg` }),
      ),
    ).toBe(false);
    expect(remoteFrameExpectsBridge(makeApp())).toBe(true);

    vi.useFakeTimers();
    try {
      const ticket = makeTicket({ ticket: "5".repeat(64), nonce: "5".repeat(32) });
      __setWorkspaceAppsClientForTest({
        list: vi.fn(async () => ({ active: [], saved: [] })),
        requestRemoteFrame: vi.fn(async () => ticket),
        revokeRemoteFrame: vi.fn(async () => undefined),
      });
      __setRemoteAppFrameModeForTest(true);

      const host = await renderView(
        makeApp({
          source: { kind: "url", url: "http://localhost:5173/" },
          serve_url: "http://localhost:5173/",
          frame_url: "http://localhost:5173/",
        }),
      );
      const iframe = host.querySelector("iframe") as HTMLIFrameElement;
      await act(async () => {
        iframe.dispatchEvent(new Event("load"));
      });
      await act(async () => {
        vi.advanceTimersByTime(REMOTE_FRAME_LOAD_STALL_MS + REMOTE_FRAME_BRIDGE_TIMEOUT_MS + 100);
      });
      expect(host.querySelector('[data-testid="workspace-app-load-error"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("promotes pending opaque MessagePort on seamless revision reload even without domios:ready", async () => {
    const ticket = makeTicket({ ticket: "4".repeat(64), nonce: "4".repeat(32) });
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      requestRemoteFrame: vi.fn(async () => ticket),
      revokeRemoteFrame: vi.fn(async () => undefined),
    });
    __setRemoteAppFrameModeForTest(true);

    const host = await renderView(makeApp({ revision: 1 }), { surfaceVisible: false });
    const firstIframe = host.querySelector('iframe[data-frame-role="active"]') as HTMLIFrameElement;
    const firstWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(firstIframe, "contentWindow", { configurable: true, value: firstWindow });

    const firstCh = new MessageChannel();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: firstWindow,
          data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: ticket.nonce },
          ports: [firstCh.port2],
        }),
      );
      firstIframe.dispatchEvent(new Event("load"));
    });

    // Bump revision -> useSeamlessAppFrame mounts a pending iframe.
    await act(async () => {
      mounted!.root.render(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} surfaceVisible={false} />);
    });
    const pendingIframe = host.querySelector('iframe[data-frame-role="pending"]') as HTMLIFrameElement;
    expect(pendingIframe).not.toBeNull();
    const pendingWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(pendingIframe, "contentWindow", { configurable: true, value: pendingWindow });

    const secondCh = new MessageChannel();
    const secondReceived: Array<Record<string, unknown>> = [];
    secondCh.port1.onmessage = (ev) => secondReceived.push(ev.data as Record<string, unknown>);
    secondCh.port1.start();

    // Pending iframe hands over its MessagePort and finishes loading WITHOUT calling domios:ready().
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: pendingWindow,
          data: { protocol: "domios.app/1", type: "domios:bridge-port", frameNonce: ticket.nonce },
          ports: [secondCh.port2],
        }),
      );
      pendingIframe.dispatchEvent(new Event("load"));
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(secondReceived.some((msg) => msg.type === "domios:init" && msg.appId === "app_video")).toBe(true);

    // Inbound messages over the promoted port continue to work (e.g. keepalive updates hidden frame style).
    await act(async () => {
      secondCh.port1.postMessage({ protocol: "domios.app/1", type: "domios:keepalive", active: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    const promoted = host.querySelector('iframe[data-frame-role="active"]') as HTMLIFrameElement;
    expect(promoted.style.visibility).toBe("hidden");
    expect(promoted.style.display).toBe("");

    firstCh.port1.close();
    secondCh.port1.close();
  });
});

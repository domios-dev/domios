import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { clearRelayTarget } from "../../lib/webApi";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { WorkspaceAppView } from "./WorkspaceAppView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-live-1",
    slug: null,
    workspace_id: "ws-1",
    title: "Sprite Studio",
    description: "Live-reloading workspace app",
    icon: "sparkles",
    saved: false,
    source: { kind: "dir", path: "/tmp/sprite-studio" },
    serve_url: "http://127.0.0.1:45123/apps/app-live-1/index.html", frame_url: "http://127.0.0.1:45123/apps/app-live-1/index.html",
    controller_tab_id: "tab-main",
    controller_tab_title: "Main",
    revision: 1,
    state: { count: 42 },
    created_at: 1000,
    ...overrides,
  };
}

function makeFakeWindow() {
  const posted: Array<{ message: Record<string, unknown>; origin: string }> = [];
  const win = {
    postMessage: (message: unknown, origin: string) => {
      posted.push({ message: message as Record<string, unknown>, origin });
    },
  } as unknown as Window;
  return { win, posted };
}

function dispatchOpacityTransitionEnd(el: Element) {
  const event = new Event("transitionend", { bubbles: true }) as TransitionEvent;
  Object.defineProperty(event, "propertyName", { value: "opacity" });
  el.dispatchEvent(event);
}

// happy-dom runs no CSS transitions: a leaving element gets a live opacity fade that its transitionend ends.
let fadesRun = true;
const originalGetAnimations = HTMLElement.prototype.getAnimations;
function fakeLeaveFades(this: HTMLElement): Animation[] {
  if (!fadesRun || !(this.classList.contains("is-exiting") || this.classList.contains("is-leaving"))) return [];
  let finish = () => {};
  const fade = { transitionProperty: "opacity", playState: "running" as AnimationPlayState, finished: new Promise<void>((resolve) => { finish = resolve; }) };
  this.addEventListener("transitionend", (event) => {
    if ((event as TransitionEvent).propertyName === "opacity") finish();
  });
  return [fade as unknown as Animation];
}

let mounted: { host: HTMLElement; root: Root } | null = null;
const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
let originalMatchMedia: typeof window.matchMedia | undefined;

function setReducedMotion(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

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
  fadesRun = true;
  HTMLElement.prototype.getAnimations = fakeLeaveFades;
  originalMatchMedia = window.matchMedia;
  setReducedMotion(false);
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
  HTMLElement.prototype.getAnimations = originalGetAnimations;
  if (originalMatchMedia) {
    window.matchMedia = originalMatchMedia;
  }
});

describe("Seamless workspace app frame swap", () => {
  it("keeps old frame mounted until load, rebinds bridge with state, moves focus only if focused, and unmounts on transitionend", async () => {
    const v1 = makeApp({ revision: 1, state: { count: 42 } });
    const host = await renderNode(<WorkspaceAppView app={v1} agentTabs={[]} />);

    const frame1 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="active"]')!;
    expect(frame1).not.toBeNull();
    expect(frame1.getAttribute("src")).toContain("rev=1");

    const w1 = makeFakeWindow();
    Object.defineProperty(frame1, "contentWindow", { configurable: true, value: w1.win });
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    const v2 = makeApp({ revision: 2, state: { count: 42 } });
    await renderNode(<WorkspaceAppView app={v2} agentTabs={[]} />);

    const iframesMidLoad = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(iframesMidLoad).toHaveLength(2);
    expect(iframesMidLoad[0]).toBe(frame1);
    expect(iframesMidLoad[0]?.getAttribute("data-frame-role")).toBe("active");
    const frame2 = iframesMidLoad[1]!;
    expect(frame2.getAttribute("data-frame-role")).toBe("pending");
    expect(frame2.getAttribute("aria-hidden")).toBe("true");
    expect(frame2.tabIndex).toBe(-1);
    expect(frame2.getAttribute("src")).toContain("rev=2");

    const w2 = makeFakeWindow();
    Object.defineProperty(frame2, "contentWindow", { configurable: true, value: w2.win });

    // Bridge stays bound to the interactive old frame while the new revision loads.
    await act(async () => {
      emitDaemonEvent("workspace-app-message", {
        app_id: "app-live-1",
        workspace_id: "ws-1",
        payload: { phase: "before-swap" },
      });
    });
    expect(w1.posted.some((m) => m.message.type === "domios:message")).toBe(true);
    expect(w2.posted).toHaveLength(0);

    frame1.focus();
    expect(document.activeElement).toBe(frame1);

    await act(async () => {
      frame2.dispatchEvent(new Event("load"));
    });

    const iframesMidFade = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(iframesMidFade).toHaveLength(2);
    expect(iframesMidFade[0]).toBe(frame1);
    expect(iframesMidFade[0]?.getAttribute("data-frame-role")).toBe("exiting");
    expect(iframesMidFade[1]).toBe(frame2);
    expect(iframesMidFade[1]?.getAttribute("data-frame-role")).toBe("active");
    expect(document.activeElement).toBe(frame2);

    const initMsg = w2.posted.find((m) => m.message.type === "domios:init");
    expect(initMsg?.message).toMatchObject({
      protocol: "domios.app/1",
      type: "domios:init",
      appId: "app-live-1",
      state: { count: 42 },
    });

    await act(async () => {
      dispatchOpacityTransitionEnd(frame1);
    });
    const iframesAfterFade = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(iframesAfterFade).toHaveLength(1);
    expect(iframesAfterFade[0]).toBe(frame2);

    const w1CountBefore = w1.posted.length;
    await act(async () => {
      emitDaemonEvent("workspace-app-message", {
        app_id: "app-live-1",
        workspace_id: "ws-1",
        payload: { phase: "after-swap" },
      });
    });
    expect(w1.posted).toHaveLength(w1CountBefore);
    expect(
      w2.posted.some(
        (m) =>
          m.message.type === "domios:message" &&
          (m.message.payload as { phase?: string })?.phase === "after-swap",
      ),
    ).toBe(true);
  });

  it("does not steal focus when focus is outside the old frame and swaps on domios:ready before load", async () => {
    const v1 = makeApp({ revision: 1 });
    const host = await renderNode(<WorkspaceAppView app={v1} agentTabs={[]} />);
    const frame1 = host.querySelector<HTMLIFrameElement>("iframe")!;
    const w1 = makeFakeWindow();
    Object.defineProperty(frame1, "contentWindow", { configurable: true, value: w1.win });
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
    moreBtn.focus();
    expect(document.activeElement).toBe(moreBtn);

    await renderNode(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} />);
    const frame2 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="pending"]')!;
    const w2 = makeFakeWindow();
    Object.defineProperty(frame2, "contentWindow", { configurable: true, value: w2.win });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: w2.win,
          origin: "http://127.0.0.1:45123",
          data: { protocol: "domios.app/1", type: "domios:ready" },
        }),
      );
    });

    expect(frame2.getAttribute("data-frame-role")).toBe("active");
    expect(frame1.getAttribute("data-frame-role")).toBe("exiting");
    expect(document.activeElement).toBe(moreBtn);
    expect(w2.posted.some((m) => m.message.type === "domios:init")).toBe(true);
  });

  it("coalesces two revisions arriving mid-load into one swap to the newest revision", async () => {
    const host = await renderNode(<WorkspaceAppView app={makeApp({ revision: 1 })} agentTabs={[]} />);
    const frame1 = host.querySelector<HTMLIFrameElement>("iframe")!;
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    await renderNode(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} />);
    const pendingV2 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="pending"]')!;
    expect(pendingV2.getAttribute("src")).toContain("rev=2");

    await renderNode(<WorkspaceAppView app={makeApp({ revision: 3 })} agentTabs={[]} />);
    const iframes = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(iframes).toHaveLength(2);
    expect(iframes[0]).toBe(frame1);
    expect(iframes[1]).not.toBe(pendingV2);
    expect(iframes[1]?.getAttribute("data-frame-role")).toBe("pending");
    expect(iframes[1]?.getAttribute("src")).toContain("rev=3");

    await act(async () => {
      iframes[1]?.dispatchEvent(new Event("load"));
    });
    expect(iframes[1]?.getAttribute("data-frame-role")).toBe("active");
    expect(frame1.getAttribute("data-frame-role")).toBe("exiting");
  });

  it("swaps immediately without exiting transition under reduced motion", async () => {
    setReducedMotion(true);
    const host = await renderNode(<WorkspaceAppView app={makeApp({ revision: 1 })} agentTabs={[]} />);
    const frame1 = host.querySelector<HTMLIFrameElement>("iframe")!;
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    await renderNode(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} />);
    const frame2 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="pending"]')!;
    await act(async () => {
      frame2.dispatchEvent(new Event("load"));
    });

    const iframes = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(iframes).toHaveLength(1);
    expect(iframes[0]).toBe(frame2);
    expect(iframes[0]?.getAttribute("data-frame-role")).toBe("active");
  });

  it("hides the hairline under 400ms, shows it on slow load, and handles 8s timeout with Not updated popover", async () => {
    vi.useFakeTimers();
    const reloadSpy = vi.fn(async () => makeApp({ revision: 4 }));
    __setWorkspaceAppsClientForTest({ reload: reloadSpy });

    const host = await renderNode(<WorkspaceAppView app={makeApp({ revision: 1 })} agentTabs={[]} />);
    const frame1 = host.querySelector<HTMLIFrameElement>("iframe")!;
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    // Fast swap (< 400ms): hairline never renders.
    await renderNode(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} />);
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(host.querySelector('[data-testid="workspace-app-reload-hairline"]')).toBeNull();
    const frame2 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="pending"]')!;
    await act(async () => {
      frame2.dispatchEvent(new Event("load"));
    });
    await act(async () => {
      dispatchOpacityTransitionEnd(frame1);
    });
    expect(host.querySelector('[data-testid="workspace-app-reload-hairline"]')).toBeNull();

    // Slow swap that times out at 8s: hairline appears at 400ms, then stops and shows "Not updated".
    await renderNode(<WorkspaceAppView app={makeApp({ revision: 3 })} agentTabs={[]} />);
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    const hairline = host.querySelector('[data-testid="workspace-app-reload-hairline"]');
    expect(hairline).not.toBeNull();
    expect(hairline?.getAttribute("data-state")).toBe("visible");

    await act(async () => {
      vi.advanceTimersByTime(7600);
    });
    const framesAfterTimeout = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(framesAfterTimeout).toHaveLength(1);
    expect(framesAfterTimeout[0]).toBe(frame2);
    expect(framesAfterTimeout[0]?.getAttribute("data-frame-role")).toBe("active");
    expect(
      host.querySelector('[data-testid="workspace-app-reload-hairline"]')?.getAttribute("data-state"),
    ).toBe("leaving");

    const staleBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-stale-status"]')!;
    expect(staleBtn).not.toBeNull();
    expect(staleBtn.textContent).toContain("Not updated");

    await act(async () => {
      staleBtn.click();
    });
    const popover = document.querySelector('[data-testid="workspace-app-stale-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain("Couldn’t load the latest version of Sprite Studio.");
    expect(popover.querySelector("details")?.open).toBe(false);
    expect(popover.querySelector("pre")?.textContent).toContain("Timed out");

    // Clicking Reload in the popover triggers reload; next successful swap clears "Not updated".
    const popoverReloadBtn = popover.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      popoverReloadBtn.click();
    });
    expect(reloadSpy).toHaveBeenCalledWith("app-live-1");

    await renderNode(<WorkspaceAppView app={makeApp({ revision: 4 })} agentTabs={[]} />);
    const frame4 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="pending"]')!;
    await act(async () => {
      frame4.dispatchEvent(new Event("load"));
    });
    expect(host.querySelector('[data-testid="workspace-app-stale-status"]')).toBeNull();
  });

  it("finishes the hairline and exiting frame at once when their fade never runs", async () => {
    vi.useFakeTimers();
    fadesRun = false;
    const host = await renderNode(<WorkspaceAppView app={makeApp({ revision: 1 })} agentTabs={[]} />);
    const frame1 = host.querySelector<HTMLIFrameElement>("iframe")!;
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    await renderNode(<WorkspaceAppView app={makeApp({ revision: 2 })} agentTabs={[]} />);
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(host.querySelector('[data-testid="workspace-app-reload-hairline"]')?.getAttribute("data-state")).toBe("visible");
    const frame2 = host.querySelector<HTMLIFrameElement>('iframe[data-frame-role="pending"]')!;
    await act(async () => {
      frame2.dispatchEvent(new Event("load"));
    });

    expect(host.querySelector('[data-testid="workspace-app-reload-hairline"]')).toBeNull();
    expect(host.querySelector(".app-frame-hairline-bar")).toBeNull();
    const frames = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(frames).toEqual([frame2]);
    expect(frame2.getAttribute("data-frame-role")).toBe("active");
  });

  it("routes manual Reload on a url source through the seamless hidden-iframe swap", async () => {
    const urlV1 = makeApp({
      source: { kind: "url", url: "http://127.0.0.1:5173" },
      serve_url: "http://127.0.0.1:5173/", frame_url: "http://127.0.0.1:5173/",
      revision: 1,
    });
    const urlV2 = { ...urlV1, revision: 2 };
    __setWorkspaceAppsClientForTest({
      reload: vi.fn(async () => urlV2),
    });

    let latest = urlV1;
    const host = await renderNode(
      <WorkspaceAppView
        app={latest}
        agentTabs={[]}
        onAppUpdated={(next) => {
          latest = next;
        }}
      />,
    );
    const frame1 = host.querySelector<HTMLIFrameElement>("iframe")!;
    await act(async () => {
      frame1.dispatchEvent(new Event("load"));
    });

    const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
    const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
    await act(async () => {
      moreBtn.dispatchEvent(new EventCtor("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-reload-item"]')!.click();
      await Promise.resolve();
    });
    await renderNode(<WorkspaceAppView app={latest} agentTabs={[]} />);

    const iframes = Array.from(host.querySelectorAll<HTMLIFrameElement>("iframe"));
    expect(iframes).toHaveLength(2);
    expect(iframes[0]).toBe(frame1);
    expect(iframes[1]?.getAttribute("data-frame-role")).toBe("pending");
    expect(iframes[1]?.getAttribute("src")).toContain("rev=2");
  });
});

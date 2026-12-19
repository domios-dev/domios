import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import {
  browser,
  ChatBlockHostProvider,
  MessageBubble,
  MessagePartsContext,
  mount,
} from "../dsBlocks.testdata";
import type { ChatBlockHost } from "./ChatBlockHost";
import { createChatEmbedManager } from "./chatEmbedManager";
import { embedBridgeRouter, EMBED_APP_PROTOCOL } from "./chatEmbedBridgeRouter";
import type { AppEmbedSpec } from "./chatEmbedParams";
import type { EmbedAppsCatalogSnapshot } from "./chatEmbedResolver";
import type { EmbedOpenAppRequest } from "./chatEmbedActionModel";

// Deterministic IntersectionObserver controller (zero timers/sleeps).
class FakeIntersectionObserver {
  private readonly cb: IntersectionObserverCallback;
  private readonly targets = new Set<Element>();
  static instances = new Set<FakeIntersectionObserver>();

  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
    FakeIntersectionObserver.instances.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    FakeIntersectionObserver.instances.delete(this);
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  static trigger(target: Element, isIntersecting: boolean) {
    for (const inst of FakeIntersectionObserver.instances) {
      if (inst.targets.has(target)) {
        inst.cb(
          [{ target, isIntersecting } as IntersectionObserverEntry],
          inst as unknown as IntersectionObserver,
        );
      }
    }
  }
}

Object.defineProperty(globalThis, "IntersectionObserver", {
  value: FakeIntersectionObserver,
  configurable: true,
  writable: true,
});
Object.defineProperty(browser, "IntersectionObserver", {
  value: FakeIntersectionObserver,
  configurable: true,
  writable: true,
});

const CANVAS_VIEW: AppEmbedSpec = {
  id: "board",
  title: "Board preview",
  route: "/embed/board",
  params: {
    type: "object",
    required: ["boardId"],
    properties: { boardId: { type: "string", minLength: 1 } },
    additionalProperties: false,
  },
  height: { min: 180, max: 480, default: 320 },
  open_object: "boardId",
};

const METRICS_VIEW: AppEmbedSpec = {
  id: "sparkline",
  title: "Latency sparkline",
  route: "/embed/sparkline",
  live: true,
  throttle_ms: 500,
  params: {
    type: "object",
    required: ["series"],
    properties: { series: { type: "string", minLength: 1 } },
    additionalProperties: false,
  },
  height: { min: 140, max: 280, default: 180 },
  open_object: "series",
};

function makeCatalog(overrides?: Partial<EmbedAppsCatalogSnapshot>): EmbedAppsCatalogSnapshot {
  return {
    loaded: true,
    remoteAppOrigins: {},
    active: [
      {
        app_id: "app_canvas_1",
        slug: "canvas",
        title: "Canvas",
        scope: { kind: "general" },
        embeds: [CANVAS_VIEW],
        serve_url: "http://127.0.0.1:49000/apps/app_canvas_1/index.html",
        frame_url: "http://127.0.0.1:49000/apps/app_canvas_1/index.html",
        revision: 1,
      },
      {
        app_id: "app_metrics_1",
        slug: "metrics-widget",
        title: "Metrics Widget",
        scope: { kind: "general" },
        embeds: [METRICS_VIEW],
        serve_url: "http://127.0.0.1:49000/apps/app_metrics_1/index.html",
        frame_url: "http://127.0.0.1:49000/apps/app_metrics_1/index.html",
        revision: 1,
      },
    ],
    saved: [
      {
        slug: "stopped-studio",
        title: "Stopped Studio",
        scope: { kind: "general" },
        embeds: [METRICS_VIEW],
      },
    ],
    ...overrides,
  };
}

function makeHost(
  catalog: EmbedAppsCatalogSnapshot,
  opts?: {
    readOnly?: boolean;
    readyTimeoutMs?: number;
    manager?: ReturnType<typeof createChatEmbedManager>;
    onSendAction?: (text: string) => Promise<void>;
    onOpenLink?: (req: EmbedOpenAppRequest) => Promise<{ ok: true; appId: string; slug: string }>;
    onLaunchApp?: (slug: string) => Promise<void>;
  },
): ChatBlockHost {
  const manager = opts?.manager ?? createChatEmbedManager({ maxLive: 3 });
  return {
    appEmbed: {
      tabScope: { tabId: "tab-1", readOnly: opts?.readOnly ?? false },
      catalog: {
        subscribe: () => () => {},
        read: () => catalog,
      },
      manager,
      readyTimeoutMs: opts?.readyTimeoutMs ?? 0,
      sendTrackedAction: opts?.onSendAction ?? (async () => {}),
      openAppLink: opts?.onOpenLink,
      launchApp: opts?.onLaunchApp ? async (slug) => opts.onLaunchApp!(slug) : undefined,
      focusApp: () => {},
      openAppsCatalog: () => {},
    },
  };
}

test("AppEmbedBlock renders two distinct apps with strict sandbox and never remounts iframe while streaming", async () => {
  const view = await mount();
  const manager = createChatEmbedManager({ maxLive: 3 });
  const host = makeHost(makeCatalog(), { manager });

  const initialSource = [
    '<ds-app app="canvas" view="board" params=\'{"boardId":"brd_1"}\' />',
    "",
    '<ds-app app="metrics-widget" view="sparkline" params=\'{"series":"p95"}\' />',
  ].join("\n");

  const renderMsg = (content: string, streaming: boolean) =>
    view.render(
      <ChatBlockHostProvider value={host}>
        <MessagePartsContext.Provider value={{ id: "msg-two-apps", source: content }}>
          <MessageBubble message={{ id: "msg-two-apps", type: "assistant", content }} streaming={streaming} />
        </MessagePartsContext.Provider>
      </ChatBlockHostProvider>,
    );

  try {
    await renderMsg(initialSource, true);
    const viewports = Array.from(view.host.querySelectorAll<HTMLElement>('[data-testid="ds-app-viewport"]'));
    assert.equal(viewports.length, 2);
    assert.equal(viewports[0].style.height, "320px");
    assert.equal(viewports[1].style.height, "180px");
    // Before intersection, 0 iframes are mounted.
    assert.equal(view.host.querySelectorAll("iframe[data-ds-app-embed]").length, 0);

    // Reveal both viewports -> both mount (within global cap of 3).
    await act(async () => {
      FakeIntersectionObserver.trigger(viewports[0], true);
      FakeIntersectionObserver.trigger(viewports[1], true);
    });
    const frames = Array.from(view.host.querySelectorAll<HTMLIFrameElement>("iframe[data-ds-app-embed]"));
    assert.equal(frames.length, 2);
    assert.equal(frames[0].getAttribute("sandbox"), "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox");
    assert.equal(frames[1].getAttribute("sandbox"), "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox");
    assert.ok(frames[0].src.includes("/apps/app_canvas_1/embed/board?"));
    assert.ok(frames[1].src.includes("/apps/app_metrics_1/embed/sparkline?"));

    const canvasFrameRef = frames[0];
    const metricsFrameRef = frames[1];
    assert.equal(manager.getStats().mountCount, 2);

    // Stream 6 additional chunks after the committed <ds-app> blocks -> exact same iframe DOM elements!
    let content = initialSource;
    for (let i = 0; i < 6; i += 1) {
      content += `\n\nStreaming follow-up paragraph ${i}.`;
      await renderMsg(content, true);
      const after = Array.from(view.host.querySelectorAll<HTMLIFrameElement>("iframe[data-ds-app-embed]"));
      assert.equal(after.length, 2);
      assert.equal(after[0], canvasFrameRef, `chunk ${i}: canvas iframe identity preserved`);
      assert.equal(after[1], metricsFrameRef, `chunk ${i}: metrics iframe identity preserved`);
    }
    await renderMsg(content, false);
    assert.equal(manager.getStats().mountCount, 2);
  } finally {
    await view.close();
  }

  // Zero leaked listeners/observers after unmount.
  const diag = embedBridgeRouter.getDiagnostics();
  assert.equal(diag.registeredFrames, 0);
  assert.equal(diag.windowMessageListeners, 0);
  assert.equal(diag.themeObservers, 0);
  assert.equal(diag.intersectionObservers, 0);
});

test("AppEmbedBlock shows calm fallback cards, never auto-launches stopped apps, and freezes live snapshot offscreen", async () => {
  const view = await mount();
  const manager = createChatEmbedManager({ maxLive: 3 });
  const launched: string[] = [];
  const host = makeHost(makeCatalog(), {
    manager,
    onLaunchApp: async (slug) => {
      launched.push(slug);
    },
  });

  const content = [
    '<ds-app app="stopped-studio" view="sparkline" params=\'{"series":"fps"}\' />',
    "",
    '<ds-app app="canvas" view="board" params=\'{}\' />',
    "",
    '<ds-app app="metrics-widget" view="sparkline" params=\'{"series":"render"}\' />',
  ].join("\n");

  try {
    await view.render(
      <ChatBlockHostProvider value={host}>
        <MessagePartsContext.Provider value={{ id: "msg-fallbacks", source: content }}>
          <MessageBubble message={{ id: "msg-fallbacks", type: "assistant", content }} streaming={false} />
        </MessagePartsContext.Provider>
      </ChatBlockHostProvider>,
    );

    // Stopped app must NEVER auto-launch on mount.
    assert.deepEqual(launched, []);
    const launchBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="ds-app-launch-btn"]');
    assert.ok(launchBtn);
    await act(async () => launchBtn.click());
    assert.deepEqual(launched, ["stopped-studio"]);

    // Invalid params block renders calm schema-error fallback with collapsible details.
    const invalidSection = view.host.querySelector('[data-ds-app="canvas"][data-ds-app-status="invalid_params"]');
    assert.ok(invalidSection);
    assert.ok(invalidSection.querySelector("details"));

    // Live metrics embed: reveal -> receive snapshot -> scroll offscreen -> frozen placeholder at exact 180px height.
    const metricsViewport = view.host.querySelector<HTMLElement>(
      '[data-ds-app="metrics-widget"] [data-testid="ds-app-viewport"]',
    );
    assert.ok(metricsViewport);
    await act(async () => FakeIntersectionObserver.trigger(metricsViewport, true));
    const iframe = view.host.querySelector<HTMLIFrameElement>(
      '[data-ds-app="metrics-widget"] iframe[data-ds-app-embed]',
    );
    assert.ok(iframe);

    // Simulate domios:embed-state message from iframe.
    const fakeWin = { postMessage() {} } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
    // Re-trigger via direct manager publish & also test ready timeout teardown + Retry!
    await act(async () => {
      const slotKey = iframe.getAttribute("data-embed-slot")!;
      manager.publishSnapshot(slotKey, { status: "Stage 2 · 48%", progress: 48 }, "http://127.0.0.1:49000");
      FakeIntersectionObserver.trigger(metricsViewport, false);
    });

    assert.equal(view.host.querySelector('[data-ds-app="metrics-widget"] iframe'), null);
    assert.equal(metricsViewport.style.height, "180px");
    const placeholder = view.host.querySelector<HTMLElement>(
      '[data-ds-app="metrics-widget"] [data-testid="ds-app-placeholder"]',
    );
    assert.equal(placeholder?.getAttribute("data-frozen"), "true");
    assert.equal(
      view.host.querySelector('[data-testid="ds-app-snapshot-status"]')?.textContent,
      "Stage 2 · 48%",
    );

    // Scroll back into view -> reloads at exact 180px height; simulate ready() timeout -> shows Retry fallback.
    await act(async () => FakeIntersectionObserver.trigger(metricsViewport, true));
    const reloaded = view.host.querySelector<HTMLIFrameElement>(
      '[data-ds-app="metrics-widget"] iframe[data-ds-app-embed]',
    );
    assert.ok(reloaded);
    assert.equal(metricsViewport.style.height, "180px");
    const slotKey = reloaded.getAttribute("data-embed-slot")!;

    await act(async () => {
      manager.markReadyTimeout(slotKey);
    });
    assert.equal(view.host.querySelector('[data-ds-app="metrics-widget"] iframe'), null);
    const retryBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="ds-app-retry-btn"]');
    assert.ok(retryBtn);
    await act(async () => retryBtn.click());
    assert.ok(view.host.querySelector('[data-ds-app="metrics-widget"] iframe[data-ds-app-embed]'));
  } finally {
    await view.close();
  }
});

test("AppEmbedBlock delivers interactive actions as clean owner bubble + collapsed Embed action chip and deep links", async () => {
  const view = await mount();
  const manager = createChatEmbedManager({ maxLive: 3 });
  const sentMessages: string[] = [];
  const openLinks: EmbedOpenAppRequest[] = [];
  const host = makeHost(makeCatalog(), {
    manager,
    onSendAction: async (text) => {
      sentMessages.push(text);
    },
    onOpenLink: async (req) => {
      openLinks.push(req);
      return { ok: true, appId: "app_canvas_1", slug: req.slug };
    },
  });

  const assistantMsg = '<ds-app app="canvas" view="board" params=\'{"boardId":"brd_42"}\' />';

  try {
    await view.render(
      <ChatBlockHostProvider value={host}>
        <MessagePartsContext.Provider value={{ id: "msg-act", source: assistantMsg }}>
          <MessageBubble message={{ id: "msg-act", type: "assistant", content: assistantMsg }} streaming={false} />
        </MessagePartsContext.Provider>
      </ChatBlockHostProvider>,
    );

    const viewport = view.host.querySelector<HTMLElement>('[data-testid="ds-app-viewport"]')!;
    await act(async () => FakeIntersectionObserver.trigger(viewport, true));
    const iframe = view.host.querySelector<HTMLIFrameElement>("iframe[data-ds-app-embed]")!;
    assert.ok(iframe);

    // Set up focused iframe + transient userActivation and dispatch bridge domios:action & domios:open-app.
    const postedBack: unknown[] = [];
    const fakeSource = {
      postMessage(msg: unknown) {
        postedBack.push(msg);
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeSource, configurable: true });
    Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
    Object.defineProperty(globalThis.navigator, "userActivation", {
      value: { isActive: true },
      configurable: true,
    });

    // The embed's own window after it navigated to another origin is no longer the app.
    await act(async () => {
      const foreign = new (browser.MessageEvent as unknown as typeof MessageEvent)("message", {
        origin: "http://evil.example",
        source: fakeSource,
        data: { protocol: EMBED_APP_PROTOCOL, type: "domios:action", action: "approve", payload: { label: "x" } },
      });
      browser.dispatchEvent(foreign);
      await Promise.resolve();
    });
    assert.equal(sentMessages.length, 0, "a foreign origin is ignored even from the embed's window");

    await act(async () => {
      const evt = new (browser.MessageEvent as unknown as typeof MessageEvent)("message", {
        origin: "http://127.0.0.1:49000",
        source: fakeSource,
        data: {
          protocol: EMBED_APP_PROTOCOL,
          type: "domios:action",
          action: "approve",
          payload: { label: "Approve Board 42", boardId: "brd_42" },
        },
      });
      browser.dispatchEvent(evt);
      await Promise.resolve();
    });

    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].startsWith("Approve Board 42\n\n[domios:embed-action"));

    // Deep-link header "Open in app" button routes through openAppLink with open_object="brd_42".
    const openBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="ds-app-open-btn"]')!;
    await act(async () => openBtn.click());
    assert.equal(openLinks.length, 1);
    assert.equal(openLinks[0].slug, "canvas");
    assert.equal(openLinks[0].object, "brd_42");

    // Render the sent message as an owner bubble: shows clean human label + collapsed "Embed action" chip, NOT raw JSON.
    await view.render(
      <MessageBubble
        message={{ id: "msg-owner-action", type: "user", content: sentMessages[0] }}
        streaming={false}
      />,
    );
    assert.ok(view.host.textContent?.includes("Approve Board 42"));
    assert.equal(view.host.textContent?.includes("[domios:embed-action"), false);
    const chipBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="embed-action-chip-toggle"]');
    assert.ok(chipBtn);
    assert.equal(chipBtn.getAttribute("aria-expanded"), "false");
    assert.equal(view.host.querySelector('[data-testid="embed-action-chip-details"]'), null);

    // Expanding the chip reveals the structured metadata.
    await act(async () => chipBtn.click());
    assert.equal(chipBtn.getAttribute("aria-expanded"), "true");
    const details = view.host.querySelector('[data-testid="embed-action-chip-details"]');
    assert.ok(details?.textContent?.includes("brd_42"));

    // Committed segmented owner messages (as delivered by Claude) also show the label + collapsed chip without leaking protocol text.
    await view.render(
      <MessageBubble
        key="committed"
        message={{
          id: "msg-owner-action-committed",
          type: "user",
          content: sentMessages[0],
          segments: [{ type: "text", text: sentMessages[0] }],
        }}
        streaming={false}
      />,
    );
    assert.ok(view.host.textContent?.includes("Approve Board 42"));
    assert.equal(view.host.textContent?.includes("[domios:embed-action"), false);
    assert.equal(view.host.textContent?.includes("brd_42"), false);
    const segChipBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="embed-action-chip-toggle"]');
    assert.ok(segChipBtn);
    assert.equal(segChipBtn.getAttribute("aria-expanded"), "false");
    assert.equal(view.host.querySelector('[data-testid="embed-action-chip-details"]'), null);
    await act(async () => segChipBtn.click());
    assert.equal(segChipBtn.getAttribute("aria-expanded"), "true");
    assert.ok(view.host.querySelector('[data-testid="embed-action-chip-details"]')?.textContent?.includes("brd_42"));
  } finally {
    await view.close();
  }
});

test("AppEmbedBlock hides Active/Idle header badges, renders human overflow cards without raw params, and promotes on Show", async () => {
  const view = await mount();
  const manager = createChatEmbedManager({ maxLive: 2 });
  const renderProgressView: AppEmbedSpec = {
    id: "render-progress",
    title: "Render progress",
    route: "/embed/render-progress",
    live: true,
    params: {
      type: "object",
      required: ["jobId"],
      properties: {
        project: { type: "string", minLength: 1 },
        jobId: { type: "string", minLength: 1 },
        shotId: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
    height: { min: 140, max: 280, default: 180 },
    open_object: "shotId",
  };
  const catalog = makeCatalog({
    active: [
      ...makeCatalog().active,
      {
        app_id: "app_studio_1",
        slug: "video-studio",
        title: "Video Studio",
        scope: { kind: "general" },
        embeds: [renderProgressView],
        serve_url: "http://127.0.0.1:49000/apps/app_studio_1/index.html",
        frame_url: "http://127.0.0.1:49000/apps/app_studio_1/index.html",
        revision: 1,
      },
    ],
  });
  const host = makeHost(catalog, { manager });

  const content = [
    '<ds-app app="canvas" view="board" params=\'{"boardId":"brd_1"}\' />',
    "",
    '<ds-app app="metrics-widget" view="sparkline" params=\'{"series":"p95"}\' />',
    "",
    '<ds-app app="video-studio" view="render-progress" params=\'{"project":"domios-demo","jobId":"gen_s05","shotId":"S05"}\' />',
  ].join("\n");

  try {
    await view.render(
      <ChatBlockHostProvider value={host}>
        <MessagePartsContext.Provider value={{ id: "msg-overflow", source: content }}>
          <MessageBubble message={{ id: "msg-overflow", type: "assistant", content }} streaming={false} />
        </MessagePartsContext.Provider>
      </ChatBlockHostProvider>,
    );

    const viewports = Array.from(view.host.querySelectorAll<HTMLElement>('[data-testid="ds-app-viewport"]'));
    assert.equal(viewports.length, 3);

    await act(async () => {
      for (const vp of viewports) FakeIntersectionObserver.trigger(vp, true);
    });

    // First two are live; while booting they show Loading…, then once domios:ready arrives no badge at all.
    const frames = Array.from(view.host.querySelectorAll<HTMLIFrameElement>("iframe[data-ds-app-embed]"));
    assert.equal(frames.length, 2);
    const canvasSection = view.host.querySelector<HTMLElement>('[data-ds-app="canvas"]')!;
    assert.equal(canvasSection.querySelector('[data-testid="ds-app-status"]')?.textContent, "Loading…");

    const fakeCanvasWin = { postMessage() {} } as unknown as Window;
    Object.defineProperty(frames[0], "contentWindow", { value: fakeCanvasWin, configurable: true });
    await act(async () => {
      const evt = new (browser.MessageEvent as unknown as typeof MessageEvent)("message", {
        origin: "http://127.0.0.1:49000",
        source: fakeCanvasWin,
        data: { protocol: EMBED_APP_PROTOCOL, type: "domios:ready" },
      });
      browser.dispatchEvent(evt);
    });
    assert.equal(canvasSection.querySelector('[data-testid="ds-app-status"]'), null);

    // Third card is cap-overflowed: no header status (no Idle), no raw params, shows view title + "Shot S05" + quiet "Show".
    const studioSection = view.host.querySelector<HTMLElement>('[data-ds-app="video-studio"]')!;
    assert.equal(studioSection.querySelector('[data-testid="ds-app-status"]'), null);
    const placeholder = studioSection.querySelector<HTMLElement>('[data-testid="ds-app-placeholder"]')!;
    assert.ok(placeholder);
    assert.ok(placeholder.textContent?.includes("Render progress"));
    assert.ok(placeholder.textContent?.includes("Shot S05"));
    assert.ok(placeholder.textContent?.includes("Show"));
    assert.equal(placeholder.textContent?.includes("domios-demo"), false);
    assert.equal(placeholder.textContent?.includes("gen_s05"), false);
    assert.equal(placeholder.textContent?.includes("jobId:"), false);
    assert.equal(placeholder.textContent?.includes("Load view"), false);

    // Clicking Show promotes the overflow card and LRU-evicts the oldest live embed (canvas).
    const showBtn = studioSection.querySelector<HTMLButtonElement>('[data-testid="ds-app-load-btn"]')!;
    assert.ok(showBtn);
    await act(async () => showBtn.click());
    assert.ok(studioSection.querySelector("iframe[data-ds-app-embed]"));
    assert.equal(canvasSection.querySelector("iframe[data-ds-app-embed]"), null);
    assert.equal(canvasSection.querySelector('[data-testid="ds-app-status"]'), null);
    // Evicted canvas card has only opaque boardId -> omits summary (no "boardId: brd_1").
    const canvasPlaceholder = canvasSection.querySelector<HTMLElement>('[data-testid="ds-app-placeholder"]')!;
    assert.equal(canvasPlaceholder.textContent?.includes("brd_1"), false);
    assert.equal(canvasPlaceholder.textContent?.includes("boardId"), false);
  } finally {
    await view.close();
  }
});

test("AppEmbedBlock: remote web client frames /app-frames/<ticket>/ without allow-same-origin and trusts only verified MessagePort", async () => {
  embedBridgeRouter.reset();
  const manager = createChatEmbedManager();
  manager.setTabActive("tab-remote", true);
  const ticket = "d".repeat(64);
  const nonce = "c".repeat(32);
  const enabledCalls: boolean[] = [];

  let catalog = makeCatalog({ remoteFrameMode: true });
  const catalogListeners = new Set<() => void>();
  const host: ChatBlockHost = {
    appEmbed: {
      tabScope: { tabId: "tab-remote", readOnly: false },
      catalog: {
        subscribe: (fn) => {
          catalogListeners.add(fn);
          return () => catalogListeners.delete(fn);
        },
        read: () => catalog,
      },
      manager,
      sendTrackedAction: async () => {},
      useRemoteAppFrame(input) {
        enabledCalls.push(input.enabled);
        return input.enabled
          ? {
              session: { ticket, baseUrl: `/app-frames/${ticket}`, nonce, sessionKey: 1 },
              error: null,
              loading: false,
            }
          : { session: null, error: null, loading: false };
      },
    },
  };

  const view = await mount();
  const content = '<ds-app app="canvas" view="board" params=\'{"boardId":"brd_remote"}\' />';
  try {
    await view.render(
      <ChatBlockHostProvider value={host}>
        <MessagePartsContext.Provider value={{ id: "msg-remote-embed", source: content }}>
          <MessageBubble message={{ id: "msg-remote-embed", type: "assistant", content }} streaming={false} />
        </MessagePartsContext.Provider>
      </ChatBlockHostProvider>,
    );

    // Off-screen embed starts placeholder (no iframe mounted, hook enabled=false).
    assert.equal(view.host.querySelector("iframe[data-ds-app-embed]"), null);
    assert.equal(enabledCalls.includes(true), false);

    // Scrolling into view makes slot live -> mints ticket -> mounts opaque relative iframe.
    const viewport = view.host.querySelector<HTMLElement>('[data-testid="ds-app-viewport"]')!;
    await act(async () => {
      FakeIntersectionObserver.trigger(viewport, true);
    });

    const iframe = view.host.querySelector<HTMLIFrameElement>("iframe[data-ds-app-embed]")!;
    assert.ok(iframe);
    const src = iframe.getAttribute("src") ?? "";
    assert.ok(src.startsWith(`/app-frames/${ticket}/embed/board?`), `expected relative remote-frame src, got ${src}`);
    assert.equal(iframe.getAttribute("sandbox")?.includes("allow-same-origin"), false);

    let rawPostMessageCalls = 0;
    const fakeWin = {
      postMessage() {
        rawPostMessageCalls += 1;
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });

    // Wrong nonce and non-null origin ports are rejected and closed.
    const bad = new MessageChannel();
    let badClosed = false;
    const origBadClose = bad.port2.close.bind(bad.port2);
    bad.port2.close = () => {
      badClosed = true;
      origBadClose();
    };
    await act(async () => {
      const evt = new (browser.MessageEvent as unknown as typeof MessageEvent)("message", {
        origin: "null",
        source: fakeWin,
        data: { protocol: EMBED_APP_PROTOCOL, type: "domios:bridge-port", frameNonce: "wrong" },
        ports: [bad.port2],
      });
      browser.dispatchEvent(evt);
    });
    assert.equal(badClosed, true);
    bad.port1.close();

    // Verified handshake binds the private MessagePort and exchanges init + ready + resize.
    const good = new MessageChannel();
    const receivedByEmbed: Array<Record<string, unknown>> = [];
    good.port1.onmessage = (ev) => receivedByEmbed.push(ev.data as Record<string, unknown>);
    good.port1.start();

    await act(async () => {
      const evt = new (browser.MessageEvent as unknown as typeof MessageEvent)("message", {
        origin: "null",
        source: fakeWin,
        data: { protocol: EMBED_APP_PROTOCOL, type: "domios:bridge-port", frameNonce: nonce },
        ports: [good.port2],
      });
      browser.dispatchEvent(evt);
      await new Promise((r) => setTimeout(r, 15));
    });

    assert.equal(rawPostMessageCalls, 0);
    assert.equal(receivedByEmbed.some((m) => m.type === "domios:init" && m.appId === "app_canvas_1"), true);

    // bridgeReady flip (false -> true), visibility toggle, and catalog refresh (new `resolved`
    // identity) while live must NOT tear down `registerFrame` or close the one-shot MessagePort.
    await act(async () => {
      good.port1.postMessage({ protocol: EMBED_APP_PROTOCOL, type: "domios:ready" });
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(iframe.getAttribute("data-embed-ready"), "true");

    await act(async () => {
      FakeIntersectionObserver.trigger(viewport, false);
      FakeIntersectionObserver.trigger(viewport, true);
      catalog = makeCatalog({ remoteFrameMode: true });
      for (const fn of catalogListeners) fn();
    });

    const beforeAfterRefresh = receivedByEmbed.length;
    await act(async () => {
      good.port1.postMessage({ protocol: EMBED_APP_PROTOCOL, type: "domios:resize", height: 420 });
      good.port1.postMessage({ protocol: EMBED_APP_PROTOCOL, type: "domios:reveal", id: 7, path: "a.png" });
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(viewport.getAttribute("data-reserved-height"), "420");
    assert.equal(
      receivedByEmbed.slice(beforeAfterRefresh).some((m) => m.type === "domios:reveal-result" && m.id === 7),
      true,
    );
    good.port1.close();
  } finally {
    await view.close();
  }
});

test("AppEmbedBlock: remote ticket mint error renders Reload alert instead of an empty white area", async () => {
  embedBridgeRouter.reset();
  const manager = createChatEmbedManager();
  manager.setTabActive("tab-remote-err", true);
  let attempts = 0;

  const catalog = makeCatalog({ remoteFrameMode: true });
  const host: ChatBlockHost = {
    appEmbed: {
      tabScope: { tabId: "tab-remote-err", readOnly: false },
      catalog: { subscribe: () => () => {}, read: () => catalog },
      manager,
      sendTrackedAction: async () => {},
      useRemoteAppFrame(input) {
        if (!input.enabled) return { session: null, error: null, loading: false };
        attempts = input.reloadNonce + 1;
        if (input.reloadNonce === 0) {
          return { session: null, error: "Could not reach daemon", loading: false };
        }
        const ticket = "e".repeat(64);
        return {
          session: { ticket, baseUrl: `/app-frames/${ticket}`, nonce: "a".repeat(32), sessionKey: 2 },
          error: null,
          loading: false,
        };
      },
    },
  };

  const view = await mount();
  const content = '<ds-app app="canvas" view="board" params=\'{"boardId":"brd_err"}\' />';
  try {
    await view.render(
      <ChatBlockHostProvider value={host}>
        <MessagePartsContext.Provider value={{ id: "msg-remote-err", source: content }}>
          <MessageBubble message={{ id: "msg-remote-err", type: "assistant", content }} streaming={false} />
        </MessagePartsContext.Provider>
      </ChatBlockHostProvider>,
    );

    const viewport = view.host.querySelector<HTMLElement>('[data-testid="ds-app-viewport"]')!;
    await act(async () => {
      FakeIntersectionObserver.trigger(viewport, true);
    });

    const alert = view.host.querySelector<HTMLElement>('[data-testid="ds-app-remote-error"]');
    assert.ok(alert);
    assert.ok(alert.textContent?.includes("Could not reach daemon"));
    assert.equal(view.host.querySelector("iframe[data-ds-app-embed]"), null);

    await act(async () => {
      alert.querySelector<HTMLButtonElement>('[data-testid="ds-app-retry-btn"]')?.click();
    });
    assert.equal(attempts, 2);
    assert.ok(view.host.querySelector("iframe[data-ds-app-embed]"));
  } finally {
    await view.close();
  }
});

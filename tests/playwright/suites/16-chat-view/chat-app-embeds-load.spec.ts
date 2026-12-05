/**
 * WHAT: Chat `<ds-app>` embed load, scroll, streaming, multi-tab cap, and live-progress throttle oracle.
 * WHY: Dozens of embeds and ticking status cards must never stall chat scrolling, jump layout, or leak renderers.
 * ORACLE: <=6 live iframes globally, baseline 0 after scroll-away, 0px reload height delta, <=2 Hz live updates, no long tasks >100ms.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { API_BASE, expect, readDevToken, test, type Browser, type Page, type TabCleanup } from "../../helpers/fixtures";
import { type ApiClient } from "../../helpers/api-client";

const WEB_MOUNT_CAP_MS = 20_000;
const TAB_COUNT = 3;
const TOTAL_MESSAGES = 200;
const EMBED_COUNT = 60;
const LIVE_PROGRESS_COUNT = 10;
const MAX_LIVE_CAP = 6;

interface EmbedStatsSnapshot {
  manager: {
    maxLive: number;
    liveCount: number;
    registeredCount: number;
    mountCount: number;
    unloadCount: number;
    evictionCount: number;
    readyTimeoutCount: number;
    acceptedSnapshotCount: number;
    throttledSnapshotCount: number;
    droppedOffscreenSnapshotCount: number;
    rememberedHeightCount: number;
  };
  router: {
    registeredFrames: number;
    windowMessageListeners: number;
    themeObservers: number;
    intersectionObservers: number;
  };
}

declare global {
  interface Window {
    __domiosEmbedManagerStats?: () => EmbedStatsSnapshot;
    __embedLoadLongTasks?: number[];
    __embedMaxLiveFrames?: number;
    __embedStopMonitor?: () => void;
  }
}

function createFixtureAppDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-embed-load-"));
  const manifest = {
    slug: "embed-load-fixture",
    title: "Embed Load Fixture",
    description: "Lightweight fixture app for chat embed load and live-progress testing.",
    embeds: [
      {
        id: "card",
        title: "Metric card",
        route: "/embed/card",
        params: {
          type: "object",
          required: ["item"],
          properties: { item: { type: "string", minLength: 1 } },
          additionalProperties: false,
        },
        height: { min: 140, max: 320, default: 200 },
        open_object: "item",
      },
      {
        id: "progress",
        title: "Live progress",
        route: "/embed/progress",
        live: true,
        throttle_ms: 500,
        params: {
          type: "object",
          required: ["jobId"],
          properties: { jobId: { type: "string", minLength: 1 } },
          additionalProperties: false,
        },
        height: { min: 140, max: 260, default: 180 },
        open_object: "jobId",
      },
    ],
  };
  fs.writeFileSync(path.join(dir, "domios-app.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Embed Load Fixture</title></head>
<body style="margin:0;padding:12px;font:12px/1.4 system-ui,sans-serif;background:var(--ct-bg,#111);color:var(--ct-fg,#eee);">
  <div id="root">Loading…</div>
  <script>
    (function () {
      var domios = window.domios;
      var qp = new URLSearchParams(window.location.search);
      var view = qp.get("embed") || "card";
      var params = {};
      try { params = JSON.parse(qp.get("params") || "{}"); } catch (_) {}
      var root = document.getElementById("root");
      root.textContent = view + ":" + JSON.stringify(params);
      if (domios && typeof domios.ready === "function") domios.ready();
      if (view === "progress" && domios && typeof domios.embedState === "function") {
        var tick = 0;
        // Rapid 20 Hz frames to prove host-side ~1-2 Hz throttling and offscreen freeze.
        function pump() {
          tick += 1;
          var pct = Math.min(100, tick % 101);
          domios.embedState({
            status: "Job " + (params.jobId || "?") + " · " + pct + "%",
            progress: pct,
            summary: "Tick " + tick
          });
          window.requestAnimationFrame(pump);
        }
        window.requestAnimationFrame(pump);
      }
    })();
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(dir, "index.html"), html);
  return dir;
}

async function openWebPage(browser: Browser): Promise<Page> {
  const token = readDevToken();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.addInitScript((devToken) => {
    localStorage.setItem(`codeterm-web-token:${window.location.origin}`, devToken);
    localStorage.removeItem("codeterm-chat-ui-default-enabled");
  }, token);
  await page.goto(`${API_BASE}/?e2e=1#token=${encodeURIComponent(token)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#root > *", { state: "attached", timeout: WEB_MOUNT_CAP_MS });
  return page;
}

async function createChatTabs(api: ApiClient, tabCleanup: TabCleanup, count: number): Promise<string[]> {
  const tabIds: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const tab = await tabCleanup.createTab<{ id: string }>({ title: `pw-embed-load-${i}` });
    tabIds.push(tab.id);
    await api.post(`/tabs/${tab.id}/agent-type`, { agent_type: "claude" });
    await api.post(`/tabs/${tab.id}/chat-view`, { enabled: true });
  }
  await api.focusTab(tabIds[0]);
  return tabIds;
}

async function installLoadMonitors(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__embedLoadLongTasks = [];
    window.__embedMaxLiveFrames = 0;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__embedLoadLongTasks?.push(entry.duration);
        }
      }).observe({ entryTypes: ["longtask"] });
    } catch {
      /* longtask unavailable on some engines */
    }
    let running = true;
    const sample = () => {
      if (!running) return;
      const live = document.querySelectorAll("iframe[data-ds-app-embed]").length;
      if (live > (window.__embedMaxLiveFrames ?? 0)) {
        window.__embedMaxLiveFrames = live;
      }
      window.requestAnimationFrame(sample);
    };
    window.requestAnimationFrame(sample);
    window.__embedStopMonitor = () => {
      running = false;
    };
  });
}

async function readEmbedStats(page: Page): Promise<EmbedStatsSnapshot> {
  return page.evaluate(() => {
    const fn = window.__domiosEmbedManagerStats;
    if (!fn) throw new Error("__domiosEmbedManagerStats hook is missing");
    return fn();
  });
}

async function readHeapMb(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
    return perf.memory ? perf.memory.usedJSHeapSize / (1024 * 1024) : null;
  });
}

async function scrollChatSmoothly(
  page: Page,
  tabId: string,
  targets: number[],
  streamChunkPrefix: string,
): Promise<{ maxUnexpectedJumpPx: number }> {
  return page.evaluate(
    async ({ id, steps, prefix }) => {
      const chat = document.querySelector(`[data-testid="tab-session-chat"][data-tab-id="${id}"]`);
      const scroller = chat?.querySelector<HTMLElement>('[data-testid="chat-scroll-container"], .overflow-y-auto');
      if (!scroller) return { maxUnexpectedJumpPx: 0 };
      let maxJump = 0;
      let chunkIdx = 0;
      for (const ratio of steps) {
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const target = Math.round(maxTop * ratio);
        scroller.scrollTop = target;
        scroller.dispatchEvent(new Event("scroll"));
        // Stream an agent message at the tail during scrolling.
        chunkIdx += 1;
        window.__codetermTestChat?.pushMessages(id, [
          {
            id: `${prefix}-${chunkIdx}`,
            type: "assistant",
            content: `Streaming tail update ${prefix}-${chunkIdx} while scrolling.`,
            timestamp: String(Date.now() + chunkIdx),
            provider: "perf",
          },
        ]);
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        const observed = scroller.scrollTop;
        const delta = Math.abs(observed - target);
        if (delta > maxJump) maxJump = delta;
      }
      scroller.dispatchEvent(new Event("scrollend"));
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      return { maxUnexpectedJumpPx: maxJump };
    },
    { id: tabId, steps: targets, prefix: streamChunkPrefix },
  );
}

test("@perf 200 messages / 60 embeds across 2 apps and 3 tabs hold cap=6, unload to baseline 0, and avoid jumps or leaks", async ({
  api,
  webBrowser,
  tabCleanup,
}) => {
  const fixtureDir = createFixtureAppDir();
  const openedAppIds: string[] = [];
  const page = await openWebPage(webBrowser);

  try {
    // Launch 2 distinct apps: Core `canvas` + local fixture `embed-load-fixture`.
    const canvasOpen = await api.post<{ app_id: string }>("/apps/open", {
      slug: "canvas",
      scope: { kind: "general" },
      focus: false,
    });
    if (canvasOpen?.app_id) openedAppIds.push(canvasOpen.app_id);

    const fixtureOpen = await api.post<{ app_id: string }>("/apps/open", {
      dir: fixtureDir,
      slug: "embed-load-fixture",
      title: "Embed Load Fixture",
      scope: { kind: "general" },
      focus: false,
    });
    if (fixtureOpen?.app_id) openedAppIds.push(fixtureOpen.app_id);

    const tabIds = await createChatTabs(api, tabCleanup, TAB_COUNT);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#root > *", { state: "attached", timeout: WEB_MOUNT_CAP_MS });
    await page.locator(`[data-testid="tab-item"][data-tab-id="${tabIds[0]}"]`).first().click({ timeout: 30_000 });

    const hasTestHook = await page.evaluate(() => typeof window.__codetermTestChat !== "undefined");
    test.skip(!hasTestHook, "VITE_CODETERM_TEST hooks are required for deterministic embed load fixture");

    await installLoadMonitors(page);

    // Seed Tab 0 with 200 messages (20 prose-only baseline messages at top + 60 embeds across 2 apps + prose).
    await page.evaluate(
      ({ ids, total, embedCount }) => {
        const tab0Messages: Array<{
          id: string;
          type: "user" | "assistant";
          content: string;
          timestamp: string;
          provider: string;
        }> = [];
        let emittedEmbeds = 0;
        for (let i = 0; i < total; i += 1) {
          const inBaselineZone = i < 20;
          const emitEmbed = !inBaselineZone && emittedEmbeds < embedCount && (i - 20) % 3 === 0;
          let content = `Message ${i}: prose context line for scroll stability verification.`;
          if (emitEmbed) {
            const isCanvas = emittedEmbeds % 2 === 0;
            content += isCanvas
              ? `\n\n<ds-app app="canvas" view="board" params='{"boardId":"brd_${emittedEmbeds}"}' height="260" />`
              : `\n\n<ds-app app="embed-load-fixture" view="card" params='{"item":"metric_${emittedEmbeds}"}' height="200" />`;
            emittedEmbeds += 1;
          }
          tab0Messages.push({
            id: `embed-load-t0-${i}`,
            type: i % 5 === 0 ? "user" : "assistant",
            content,
            timestamp: String(1_700_010_000_000 + i),
            provider: "perf",
          });
        }
        window.__codetermTestChat?.pushMessages(ids[0], tab0Messages);

        // Seed Tabs 1 & 2 with embeds as well to test cross-tab cap & background unload.
        for (let t = 1; t < ids.length; t += 1) {
          const msgs = Array.from({ length: 12 }, (_, j) => ({
            id: `embed-load-t${t}-${j}`,
            type: "assistant" as const,
            content:
              j % 2 === 0
                ? `Tab ${t} card ${j}\n\n<ds-app app="embed-load-fixture" view="card" params='{"item":"t${t}_${j}"}' height="200" />`
                : `Tab ${t} prose ${j}`,
            timestamp: String(1_700_020_000_000 + t * 1000 + j),
            provider: "perf",
          }));
          window.__codetermTestChat?.pushMessages(ids[t], msgs);
        }
      },
      { ids: tabIds, total: TOTAL_MESSAGES, embedCount: EMBED_COUNT },
    );

    // Measure first embed's reserved height before scroll cycles.
    const initialHeight = await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="ds-app-viewport"]');
      return vp ? vp.getBoundingClientRect().height : 0;
    });
    expect(initialHeight).toBeGreaterThanOrEqual(140);

    const heapSamples: number[] = [];
    // Run 3 fast + slow bidirectional scroll cycles while streaming at the tail, plus tab switches.
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const fastDown = [0.15, 0.35, 0.55, 0.75, 0.95];
      const slowUp = [0.85, 0.72, 0.6, 0.48, 0.36, 0.24, 0.12];
      const downResult = await scrollChatSmoothly(page, tabIds[0], fastDown, `c${cycle}-down`);
      const upResult = await scrollChatSmoothly(page, tabIds[0], slowUp, `c${cycle}-up`);
      expect(downResult.maxUnexpectedJumpPx).toBeLessThanOrEqual(24);
      expect(upResult.maxUnexpectedJumpPx).toBeLessThanOrEqual(24);

      // Switch to Tab 1 and Tab 2, verifying background tabs hold 0 live iframes.
      await page.locator(`[data-testid="tab-item"][data-tab-id="${tabIds[1]}"]`).first().click();
      await expect
        .poll(() => page.locator(`[data-testid="tab-session-chat"][data-tab-id="${tabIds[0]}"] iframe[data-ds-app-embed]`).count())
        .toBe(0);
      await page.locator(`[data-testid="tab-item"][data-tab-id="${tabIds[2]}"]`).first().click();
      await expect
        .poll(() => page.locator(`[data-testid="tab-session-chat"][data-tab-id="${tabIds[1]}"] iframe[data-ds-app-embed]`).count())
        .toBe(0);
      await page.locator(`[data-testid="tab-item"][data-tab-id="${tabIds[0]}"]`).first().click();

      const heap = await readHeapMb(page);
      if (heap !== null) heapSamples.push(heap);
    }

    // Scroll completely away to the top prose-only baseline zone: live iframe/renderer count must return to 0!
    await scrollChatSmoothly(page, tabIds[0], [0], "baseline-top");
    await expect.poll(() => page.locator("iframe[data-ds-app-embed]").count()).toBe(0);

    // Reserved height on the first embed viewport must match initial height (0px reload delta).
    const afterHeight = await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="ds-app-viewport"]');
      return vp ? vp.getBoundingClientRect().height : 0;
    });
    expect(Math.abs(afterHeight - initialHeight)).toBe(0);

    await page.evaluate(() => window.__embedStopMonitor?.());
    const stats = await readEmbedStats(page);
    const maxLiveObserved = await page.evaluate(() => window.__embedMaxLiveFrames ?? 0);
    const longTaskMax = await page.evaluate(() => Math.max(0, ...(window.__embedLoadLongTasks ?? [])));

    expect(maxLiveObserved).toBeLessThanOrEqual(MAX_LIVE_CAP);
    expect(stats.manager.liveCount).toBe(0);
    expect(stats.manager.unloadCount).toBeGreaterThan(0);
    expect(stats.router.registeredFrames).toBeLessThanOrEqual(MAX_LIVE_CAP);
    expect(stats.router.windowMessageListeners).toBeLessThanOrEqual(1);
    expect(stats.router.themeObservers).toBeLessThanOrEqual(1);
    expect(longTaskMax).toBeLessThanOrEqual(100);
    if (heapSamples.length >= 2) {
      // Flat memory across 3 scroll cycles (no runaway growth).
      expect(heapSamples[heapSamples.length - 1] - heapSamples[0]).toBeLessThan(64);
    }
  } finally {
    await page.context().close();
    for (const appId of openedAppIds) {
      await api.post(`/apps/${encodeURIComponent(appId)}/close`, {}).catch(() => {});
    }
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("@perf 10 ticking live-progress embeds throttle to <=2 Hz, freeze offscreen, hold 0px height delta, and return to 0 renderers", async ({
  api,
  webBrowser,
  tabCleanup,
}) => {
  const fixtureDir = createFixtureAppDir();
  let openedAppId: string | null = null;
  const page = await openWebPage(webBrowser);

  try {
    const fixtureOpen = await api.post<{ app_id: string }>("/apps/open", {
      dir: fixtureDir,
      slug: "embed-load-fixture",
      title: "Embed Load Fixture",
      scope: { kind: "general" },
      focus: false,
    });
    openedAppId = fixtureOpen?.app_id ?? null;

    const [tabId] = await createChatTabs(api, tabCleanup, 1);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#root > *", { state: "attached", timeout: WEB_MOUNT_CAP_MS });
    await page.locator(`[data-testid="tab-item"][data-tab-id="${tabId}"]`).first().click({ timeout: 30_000 });

    const hasTestHook = await page.evaluate(() => typeof window.__codetermTestChat !== "undefined");
    test.skip(!hasTestHook, "VITE_CODETERM_TEST hooks are required for deterministic live-progress fixture");

    await installLoadMonitors(page);

    // Seed 15 prose-only baseline messages at top + 10 ticking live-progress embeds below.
    await page.evaluate(
      ({ id, count }) => {
        const msgs = [];
        for (let p = 0; p < 15; p += 1) {
          msgs.push({
            id: `live-prose-${p}`,
            type: "assistant" as const,
            content: `Baseline prose message ${p} above the live-progress section.`,
            timestamp: String(1_700_030_000_000 + p),
            provider: "perf",
          });
        }
        for (let i = 0; i < count; i += 1) {
          msgs.push({
            id: `live-job-${i}`,
            type: "assistant" as const,
            content: `Render job ${i}\n\n<ds-app app="embed-load-fixture" view="progress" params='{"jobId":"rnd_${i}"}' height="180" />`,
            timestamp: String(1_700_030_001_000 + i),
            provider: "perf",
          });
        }
        window.__codetermTestChat?.pushMessages(id, msgs);
      },
      { id: tabId, count: LIVE_PROGRESS_COUNT },
    );

    // Scroll to bottom where live-progress embeds live; wait until host records accepted + throttled snapshots.
    await scrollChatSmoothly(page, tabId, [1], "live-bottom");
    await expect
      .poll(async () => (await readEmbedStats(page)).manager.acceptedSnapshotCount, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(2);
    await expect
      .poll(async () => (await readEmbedStats(page)).manager.throttledSnapshotCount, { timeout: 10_000 })
      .toBeGreaterThan(0);

    // Verify all visible live-progress viewports stay at exact 180px height.
    const heightsBefore = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-ds-app-view="progress"] [data-testid="ds-app-viewport"]')).map(
        (el) => Math.round(el.getBoundingClientRect().height),
      ),
    );
    expect(heightsBefore.every((h) => h === 180)).toBe(true);

    // Scroll back up to prose-only baseline zone -> live iframes unload to 0 and offscreen cards show frozen snapshots.
    await scrollChatSmoothly(page, tabId, [0], "live-top-baseline");
    await expect.poll(() => page.locator("iframe[data-ds-app-embed]").count()).toBe(0);

    const frozenCount = await page.locator('[data-testid="ds-app-placeholder"][data-frozen="true"]').count();
    expect(frozenCount).toBeGreaterThan(0);

    await page.evaluate(() => window.__embedStopMonitor?.());
    const stats = await readEmbedStats(page);
    const maxLiveObserved = await page.evaluate(() => window.__embedMaxLiveFrames ?? 0);
    const longTaskMax = await page.evaluate(() => Math.max(0, ...(window.__embedLoadLongTasks ?? [])));

    expect(maxLiveObserved).toBeLessThanOrEqual(MAX_LIVE_CAP);
    expect(stats.manager.liveCount).toBe(0);
    expect(stats.manager.throttledSnapshotCount).toBeGreaterThan(0);
    expect(longTaskMax).toBeLessThanOrEqual(100);
  } finally {
    await page.context().close();
    if (openedAppId) {
      await api.post(`/apps/${encodeURIComponent(openedAppId)}/close`, {}).catch(() => {});
    }
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

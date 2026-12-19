// Measures round-trip switching through 6 heavy chat tabs in Playwright Chromium:
// time to painted chat content, scroll position preservation, mounted surface count,
// long tasks, and optional CPU profile breakdown. Never point it at prod.
//   node scripts/dev-perf/chatRoundtrip6.mjs <frontend-url> --workspace NAME
//     [--tabs 6] [--rounds 2] [--scroll-offset 400] [--cpu-rate 1]
//     [--profile out.cpuprofile] [--json] [--block-service-workers]
import { writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { devApiToken } from "./cdp.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const target = args.find((arg) => /^https?:/.test(arg));
const workspace = option("--workspace");
if (!target || !workspace) {
  throw new Error("usage: chatRoundtrip6.mjs <frontend-url> --workspace NAME [--tabs 6] [--rounds 2] [--profile FILE]");
}
const tabLimit = Number(option("--tabs", 6));
const rounds = Number(option("--rounds", 2));
const scrollOffset = Number(option("--scroll-offset", 400));
const cpuRate = Number(option("--cpu-rate", 1));
const profilePath = option("--profile");

const browser = await chromium.launch();
const serviceWorkers = args.includes("--block-service-workers") ? "block" : "allow";
const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers })).newPage();
const cdp = await page.context().newCDPSession(page);
if (cpuRate > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });

await page.goto(`${target.replace(/#.*$/, "")}#token=${encodeURIComponent(devApiToken())}`);
await page.waitForSelector(".ct-sidebar-content [data-dnd-group]", { timeout: 60_000 });
await page.waitForTimeout(2000);
const more = page.locator('[aria-label^="Show all workspaces"]');
if (await more.count()) await more.click();
await page.locator(`[aria-label="Select workspace ${workspace}"]`).first().click();
const fewer = page.locator('[aria-label="Show fewer workspaces"]');
if (await fewer.count()) await fewer.click();
await page.waitForTimeout(1000);

await page.evaluate(() => {
  window.__longTasks = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) window.__longTasks.push(Math.round(entry.duration));
  }).observe({ type: "longtask" });
});

const allIds = await page.$$eval(".ct-sidebar-content [data-tab-id]", (rows) => rows.map((row) => row.dataset.tabId));
const ids = allIds.slice(0, tabLimit);
if (ids.length < 2) throw new Error(`Need at least 2 tabs in workspace "${workspace}", found ${ids.length}`);

async function waitForPaintedChat(tabId) {
  return page.evaluate((id) => new Promise((resolve) => {
    const start = performance.now();
    const check = () => {
      const surface = document.querySelector(`[data-tab-surface="${id}"]`);
      const visible = surface && getComputedStyle(surface).visibility === "visible";
      const chat = surface?.querySelector('[data-testid="tab-session-chat"][data-chat-ready="true"]');
      const scroller = surface?.querySelector('[data-testid="tab-session-chat-messages"]');
      const rows = scroller?.querySelectorAll("[data-message-id], [data-chat-row], article").length ?? 0;
      if (visible && chat && scroller && (rows > 0 || scroller.scrollHeight > 0)) {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          resolve({
            paintMs: Math.round((performance.now() - start) * 10) / 10,
            scrollTop: Math.round(scroller.scrollTop),
            scrollHeight: Math.round(scroller.scrollHeight),
            mountedSurfaces: document.querySelectorAll("[data-tab-surface]").length,
          });
        }));
        return;
      }
      if (performance.now() - start > 15_000) {
        resolve({ paintMs: -1, scrollTop: -1, scrollHeight: -1, mountedSurfaces: document.querySelectorAll("[data-tab-surface]").length });
        return;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }), tabId);
}

// Warm pass: visit each tab once and set a distinct scrolled-up position to verify scroll retention.
const expectedScroll = new Map();
for (const id of ids) {
  await page.locator(`.ct-sidebar-content [data-tab-id="${id}"] button`).first().click();
  await waitForPaintedChat(id);
  const placed = await page.evaluate(({ tabId, offset }) => {
    const scroller = document.querySelector(`[data-tab-surface="${tabId}"] [data-testid="tab-session-chat-messages"]`);
    if (!scroller) return null;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const targetTop = Math.max(0, maxScroll - offset);
    scroller.scrollTop = targetTop;
    scroller.dispatchEvent(new Event("scroll"));
    return Math.round(scroller.scrollTop);
  }, { tabId: id, offset: scrollOffset });
  if (placed !== null) expectedScroll.set(id, placed);
  await page.waitForTimeout(250);
}

await page.evaluate(() => { window.__longTasks.length = 0; });
if (profilePath) {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
  await cdp.send("Profiler.start");
}

const switches = [];
for (let round = 0; round < rounds; round++) {
  for (const id of ids) {
    const wasMounted = await page.evaluate((tabId) => Boolean(document.querySelector(`[data-tab-surface="${tabId}"]`)), id);
    const clickStarted = performance.now();
    await page.locator(`.ct-sidebar-content [data-tab-id="${id}"] button`).first().click();
    const painted = await waitForPaintedChat(id);
    const totalMs = Math.round((performance.now() - clickStarted) * 10) / 10;
    const saved = expectedScroll.get(id);
    const scrollDriftPx = saved !== undefined && painted.scrollTop >= 0 ? Math.abs(painted.scrollTop - saved) : null;
    const longTasks = await page.evaluate(() => window.__longTasks.splice(0));
    switches.push({ round: round + 1, id, wasMounted, totalMs, ...painted, scrollDriftPx, longTasks });
    await page.waitForTimeout(250);
  }
}

const percentile = (values, p) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
};
const paintTimes = switches.map((entry) => entry.totalMs);
const remountTimes = switches.filter((entry) => !entry.wasMounted).map((entry) => entry.totalMs);
const result = {
  url: target,
  workspace,
  tabs: ids.length,
  rounds,
  cpuRate,
  p50Ms: percentile(paintTimes, 0.5),
  p95Ms: percentile(paintTimes, 0.95),
  maxMs: Math.max(0, ...paintTimes),
  remountCount: remountTimes.length,
  remountP50Ms: percentile(remountTimes, 0.5),
  remountMaxMs: Math.max(0, ...remountTimes),
  maxScrollDriftPx: Math.max(0, ...switches.map((entry) => entry.scrollDriftPx ?? 0)),
  switches,
};

if (profilePath) {
  const { profile } = await cdp.send("Profiler.stop");
  writeFileSync(profilePath, JSON.stringify(profile));
}
await browser.close();

if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`6-chat roundtrip (${ids.length} tabs x ${rounds} rounds, cpu=${cpuRate}x): p50=${result.p50Ms}ms p95=${result.p95Ms}ms max=${result.maxMs}ms remounts=${result.remountCount} (p50=${result.remountP50Ms}ms max=${result.remountMaxMs}ms) maxScrollDrift=${result.maxScrollDriftPx}px`);
  for (const s of switches) {
    console.log(`  r${s.round} ${s.id} ${s.wasMounted ? "warm  " : "REMOUNT"} total=${s.totalMs}ms surfaces=${s.mountedSurfaces} scroll=${s.scrollTop} (drift=${s.scrollDriftPx ?? "-"}px) LT=${s.longTasks.join("/") || "-"}`);
  }
}

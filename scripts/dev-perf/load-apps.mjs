// Real-content Workspace App drivers and OS-window churn primitives for scripts/dev-perf/load.mjs.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { connectPage, sleep } from "./cdp.mjs";
import { moveDetachedWindowViaCdp } from "./load-metrics.mjs";

export const VIDEO_PROJECT_SLUG = "domios-city-ep01-r11h-promo-124";
export const AUDIO_PROJECT_SLUG = "solar-drift";
export const HEAVY_BROWSER_URLS = [
  "https://www.youtube.com/watch?v=aqz-KE-bpKQ",
  "https://github.com/facebook/react/commit/0cf22a56a18790ef34c71bef14f64695c0498619",
  "https://developer.mozilla.org/en-US/docs/Web/API/Window",
  "https://www.openstreetmap.org/#map=13/52.3676/4.9041",
];

function findCoreAppBin(dataDir, slug, binName) {
  const root = join(dataDir, "runtime/core-apps", slug);
  if (!existsSync(root)) return null;
  for (const ver of readdirSync(root)) {
    const candidate = join(root, ver, "bin", binName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function getActiveApps(ctx) {
  const res = await ctx.api("GET", "/api/apps");
  return res.json?.active || [];
}

const PROTECTED_APP_SLUGS = new Set(["stroika"]);

export async function closeAllApps(ctx, { preserveProtected = true } = {}) {
  const active = await getActiveApps(ctx);
  let closed = 0;
  for (const app of active) {
    if (preserveProtected && PROTECTED_APP_SLUGS.has(app.slug)) continue;
    await ctx.api("DELETE", `/api/apps/${app.app_id}`);
    closed++;
  }
  if (closed) await sleep(800);
}

export async function closeApp(ctx, appId) {
  if (!appId) return;
  await ctx.api("DELETE", `/api/apps/${appId}`);
  for (let i = 0; i < 20; i++) {
    const active = await getActiveApps(ctx);
    if (!active.some((a) => a.app_id === appId)) break;
    await sleep(250);
  }
}

export async function dockAndFocus(ctx, appId, zone = "right") {
  await ctx.api("POST", `/api/apps/${appId}/dock`, { zone });
  await ctx.api("POST", `/api/apps/${appId}/focus`, {});
  await sleep(1000);
}

// Compute the bounding rect of an app's visible surface on the main page (for mouse drag/wheel/click).
async function getSurfaceRect(page, appId) {
  return page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="workspace-app-surface-${appId}"]')
      || document.querySelector('[data-testid="workspace-app-view"][data-app-id="${appId}"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 20 && r.height > 20 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  })()`);
}

// --- Video Studio (copied real project domios-city-ep01-r11h-promo-124) ---
export async function launchVideoStudio(ctx, wsId, { exercise = true } = {}) {
  const launched = (await ctx.api("POST", "/api/apps/launch", {
    slug: "video-studio",
    scope: { kind: "general" },
    workspace_id: wsId,
  })).json;
  const appId = launched.app_id;
  await dockAndFocus(ctx, appId, "right");
  const baseUrl = String(launched.serve_url || "").replace(/\/index\.html.*$/, "");
  const vsBin = findCoreAppBin(ctx.dataDir, "video-studio", "vs.mjs");
  const info = { appId, slug: "video-studio", title: launched.title || "Video Studio", project: VIDEO_PROJECT_SLUG, clips: 0 };

  if (vsBin && baseUrl) {
    ctx.runNode(vsBin, ["projects", "use", VIDEO_PROJECT_SLUG], { extraEnv: { DOMIOS_APP_URL: baseUrl }, allowFail: true });
    const statusRes = ctx.runNode(vsBin, ["status", "--project", VIDEO_PROJECT_SLUG, "--json"], {
      extraEnv: { DOMIOS_APP_URL: baseUrl },
      allowFail: true,
    });
    try {
      const parsed = JSON.parse(statusRes.stdout || "{}");
      info.tracks = parsed.tracks?.length ?? parsed.trackCount ?? 0;
      info.clips = parsed.clips?.length ?? parsed.clipCount ?? 0;
    } catch { /* keep defaults */ }
  }
  await ctx.api("POST", `/api/apps/${appId}/post`, {
    handle: "open_project",
    payload: { project: VIDEO_PROJECT_SLUG },
  });
  await sleep(1800);
  return { ...info, baseUrl, vsBin, exercise };
}

export async function exerciseVideoStudio(page, vsInfo, { playSec = 25, scrubs = 20 } = {}) {
  const rect = await getSurfaceRect(page, vsInfo.appId);
  if (!rect) return { ok: false, reason: "no_surface_rect" };
  // Click inside preview area + send Space to toggle playback
  const cx = Math.round(rect.x + rect.w * 0.5);
  const cy = Math.round(rect.y + rect.h * 0.35);
  await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
  await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
  await sleep(300);
  await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
  await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  await sleep(playSec * 1000);
  // Pause before scrubbing
  await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
  await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });

  // Scrub timeline 20 times across the lower timeline pane (75% height)
  const ty = Math.round(rect.y + rect.h * 0.72);
  for (let i = 0; i < scrubs; i++) {
    const frac = 0.12 + ((i % 10) / 10) * 0.78;
    const tx = Math.round(rect.x + rect.w * frac);
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: tx, y: ty, button: "left", clickCount: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.min(rect.x + rect.w - 12, tx + 24), y: ty, buttons: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: Math.min(rect.x + rect.w - 12, tx + 24), y: ty, button: "left", clickCount: 1 });
    await sleep(180);
  }
  return { ok: true, playSec, scrubs };
}

// --- Audio Studio (real project solar-drift; undo any slice so owner's project stays clean) ---
export async function launchAudioStudio(ctx, wsId) {
  const launched = (await ctx.api("POST", "/api/apps/launch", {
    slug: "audio-studio",
    scope: { kind: "general" },
    workspace_id: wsId,
  })).json;
  const appId = launched.app_id;
  await dockAndFocus(ctx, appId, "right");
  const baseUrl = String(launched.serve_url || "").replace(/\/index\.html.*$/, "");
  const ausBin = findCoreAppBin(ctx.dataDir, "audio-studio", "aus.mjs");
  const info = { appId, slug: "audio-studio", title: launched.title || "Audio Studio", project: AUDIO_PROJECT_SLUG, sliced: false };

  if (ausBin && baseUrl) {
    const env = { AUS_URL: baseUrl, DOMIOS_APP_URL: baseUrl };
    ctx.runNode(ausBin, ["project", "use", AUDIO_PROJECT_SLUG], { extraEnv: env, allowFail: true });
    ctx.runNode(ausBin, ["open", "--project", AUDIO_PROJECT_SLUG], { extraEnv: env, allowFail: true });
  }
  await ctx.api("POST", `/api/apps/${appId}/post`, {
    handle: "open_project",
    payload: { project: AUDIO_PROJECT_SLUG },
  });
  await sleep(1800);
  return { ...info, baseUrl, ausBin };
}

export async function exerciseAudioStudio(ctx, page, ausInfo, { playSec = 15 } = {}) {
  const env = { AUS_URL: ausInfo.baseUrl, DOMIOS_APP_URL: ausInfo.baseUrl };
  let mutated = false;
  let actionDetail = "playback_only";
  if (ausInfo.ausBin && ausInfo.baseUrl) {
    const samplesRes = ctx.runNode(ausInfo.ausBin, ["sample", "ls", "--project", AUDIO_PROJECT_SLUG, "--json"], {
      extraEnv: env,
      allowFail: true,
    });
    let sampleId = null;
    try {
      const parsed = JSON.parse(samplesRes.stdout || "{}");
      const list = parsed.samples || parsed.items || (Array.isArray(parsed) ? parsed : []);
      sampleId = list[0]?.id || list[0]?.name || null;
    } catch { /* fallback to instrument */ }

    if (sampleId) {
      const sl = ctx.runNode(ausInfo.ausBin, ["slice", "auto", String(sampleId), "--project", AUDIO_PROJECT_SLUG], {
        extraEnv: env,
        allowFail: true,
      });
      if (sl.ok) { mutated = true; actionDetail = `slice_auto:${sampleId}`; }
    } else {
      const instRes = ctx.runNode(ausInfo.ausBin, ["instrument", "ls", "--project", AUDIO_PROJECT_SLUG, "--json"], {
        extraEnv: env,
        allowFail: true,
      });
      let instId = null;
      try {
        const parsed = JSON.parse(instRes.stdout || "{}");
        const list = parsed.instruments || parsed.items || (Array.isArray(parsed) ? parsed : []);
        instId = list[0]?.id || null;
      } catch { /* ignore */ }
      if (instId) {
        const mut = ctx.runNode(ausInfo.ausBin, ["instrument", "mutate", String(instId), "--project", AUDIO_PROJECT_SLUG], {
          extraEnv: env,
          allowFail: true,
        });
        if (mut.ok) { mutated = true; actionDetail = `instrument_mutate:${instId}`; }
      }
    }
  }

  // Trigger transport playback inside Audio Studio surface
  const rect = await getSurfaceRect(page, ausInfo.appId);
  if (rect) {
    const cx = Math.round(rect.x + rect.w * 0.5);
    const cy = Math.round(rect.y + rect.h * 0.5);
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
    await sleep(250);
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
    await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await sleep(playSec * 1000);
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
    await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  }
  if (mutated && ausInfo.ausBin) {
    ctx.runNode(ausInfo.ausBin, ["undo", "--project", AUDIO_PROJECT_SLUG], { extraEnv: env, allowFail: true });
  }
  return { ok: true, actionDetail, undone: mutated, playSec };
}

// --- Canvas (30 images + 5 HTML pages + 1 markdown doc + 1 .glb 3D model, pan & zoom 20x) ---
export async function ensureRichCanvasBoard(ctx, fixtures) {
  const created = ctx.perfCli([
    "canvas", "create",
    "--title", "Perf Real Content Board",
    "--scope", "general",
    "--open", "--json",
  ]);
  const parsed = JSON.parse(created.stdout);
  const boardId = parsed?.result?.board?.id || parsed?.result?.id || parsed?.board?.id || parsed?.id;
  if (!boardId) throw new Error(`Failed to resolve canvas boardId from: ${created.stdout.slice(0, 300)}`);

  let imagesAdded = 0;
  for (let i = 0; i < fixtures.images.length; i++) {
    const col = i % 6;
    const row = Math.floor(i / 6);
    const r = ctx.perfCli([
      "canvas", "add", boardId,
      "--kind", "image",
      "--title", `Asset ${i + 1}`,
      "--src", fixtures.images[i],
      "--x", String(col * 310),
      "--y", String(row * 210),
      "--w", "280",
      "--h", "180",
    ], { allowFail: true });
    if (r.ok) imagesAdded++;
  }

  let htmlAdded = 0;
  for (let i = 0; i < 5; i++) {
    const html = `<!doctype html><html><body style="margin:0;padding:12px;font-family:system-ui;background:#111827;color:#e5e7eb"><h3>Perf Panel ${i + 1}</h3><svg width="240" height="80"><rect x="4" y="10" width="${40 + i * 35}" height="24" fill="#38bdf8"/><rect x="4" y="42" width="${180 - i * 20}" height="24" fill="#a78bfa"/></svg><table style="width:100%;font-size:11px"><tr><td>Metric</td><td>Value</td></tr><tr><td>Batch</td><td>#${i + 1}</td></tr><tr><td>Status</td><td>Active</td></tr></table></body></html>`;
    const r = ctx.perfCli([
      "canvas", "add", boardId,
      "--kind", "html",
      "--title", `HTML Card ${i + 1}`,
      "--html", html,
      "--x", String(i * 340),
      "--y", "1120",
      "--w", "310",
      "--h", "220",
    ], { allowFail: true });
    if (r.ok) htmlAdded++;
  }

  let docAdded = false;
  const docRes = ctx.perfCli([
    "canvas", "add", boardId,
    "--kind", "document",
    "--title", "Architecture Report",
    "--src", fixtures.mdPath,
    "--x", "0", "--y", "1380", "--w", "560", "--h", "340",
  ], { allowFail: true });
  if (docRes.ok) {
    docAdded = true;
  } else {
    const noteRes = ctx.perfCli([
      "canvas", "add", boardId,
      "--kind", "note",
      "--title", "Architecture Report",
      "--markdown", "# Domios Perf Report\n\nReal markdown card with tables, code fences, and checkpoints.",
      "--x", "0", "--y", "1380", "--w", "560", "--h", "340",
    ], { allowFail: true });
    docAdded = noteRes.ok;
  }

  const glbRes = ctx.perfCli([
    "canvas", "add", boardId,
    "--kind", "model3d",
    "--title", "3D Octahedron Model",
    "--src", fixtures.glbPath,
    "--x", "600", "--y", "1380", "--w", "420", "--h", "340",
  ], { allowFail: true });

  const active = await getActiveApps(ctx);
  const canvasApp = active.find((a) => a.slug === "canvas");
  if (canvasApp) await dockAndFocus(ctx, canvasApp.app_id, "right");
  return {
    boardId,
    appId: canvasApp?.app_id || null,
    slug: "canvas",
    title: canvasApp?.title || "Canvas",
    imagesAdded,
    htmlAdded,
    docAdded,
    glbAdded: glbRes.ok,
  };
}

export async function reopenCanvasBoard(ctx, boardId) {
  ctx.perfCli(["canvas", "open", boardId, "--json"], { allowFail: true });
  await sleep(1200);
  const active = await getActiveApps(ctx);
  const canvasApp = active.find((a) => a.slug === "canvas");
  if (canvasApp) await dockAndFocus(ctx, canvasApp.app_id, "right");
  return { appId: canvasApp?.app_id || null, slug: "canvas", title: canvasApp?.title || "Canvas", boardId };
}

export async function exerciseCanvas(page, appId, { gestures = 20 } = {}) {
  const rect = await getSurfaceRect(page, appId);
  if (!rect) return { ok: false, reason: "no_surface_rect" };
  const cx = Math.round(rect.x + rect.w * 0.5);
  const cy = Math.round(rect.y + rect.h * 0.5);
  for (let i = 0; i < gestures; i++) {
    const dx = i % 2 === 0 ? 70 : -70;
    const dy = i % 3 === 0 ? 45 : -45;
    await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + dx, y: cy + dy, buttons: 1 });
    await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx + dx, y: cy + dy, button: "left", clickCount: 1 });
    await page.call("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: cx,
      y: cy,
      deltaX: 0,
      deltaY: i % 2 === 0 ? -180 : 180,
      modifiers: 2,
    });
    await sleep(140);
  }
  return { ok: true, gestures };
}

// --- Browser (4 heavy real pages) ---
export async function launchBrowserHeavy(ctx, { visitAll = true, ownerTabId = null } = {}) {
  const tabEnv = ownerTabId ? { CODETERM_TAB_ID: ownerTabId } : {};
  const openRes = ctx.perfCli(["app", "open", "browser", "--url", HEAVY_BROWSER_URLS[0], "--json"], {
    extraEnv: tabEnv,
    timeout: 45000,
    allowFail: true,
  });
  let appId = null;
  try {
    const parsed = JSON.parse(openRes.stdout || "{}");
    appId = parsed?.result?.app_id || parsed?.app_id || null;
  } catch { /* resolve from active apps below */ }
  await sleep(1500);
  const active = await getActiveApps(ctx);
  const br = active.find((a) => a.app_id === appId || a.slug === "browser");
  appId = br?.app_id || appId;
  if (appId) await dockAndFocus(ctx, appId, "right");

  const visited = [];
  if (visitAll) {
    for (const url of HEAVY_BROWSER_URLS) {
      const r = ctx.perfCli(["plugin", "browser", "goto", url], { extraEnv: tabEnv, timeout: 30000, allowFail: true });
      await sleep(2500);
      ctx.perfCli(["plugin", "browser", "scroll", "900"], { extraEnv: tabEnv, timeout: 15000, allowFail: true });
      await sleep(800);
      visited.push({ url, ok: r.ok });
    }
  } else {
    await sleep(1500);
    visited.push({ url: HEAVY_BROWSER_URLS[0], ok: openRes.ok });
  }
  return { appId, slug: "browser", title: br?.title || "Browser", visited };
}

function matchesDetachedAppTarget(target, appId) {
  if (target.type !== "page" || !target.url) return false;
  return target.url.includes(`appWindow=${appId}`) || target.url.includes(`appWindow=${encodeURIComponent(appId)}`);
}

// --- Window Churn primitives (OS pop-out -> move -> dock back -> float -> close) ---
export async function popOutToOsWindow(ctx, page, appId) {
  const clicked = await page.evaluate(`(async () => {
    const surf = document.querySelector('[data-testid="workspace-app-surface-${appId}"]')
      || document.querySelector('[data-testid="workspace-app-view"][data-app-id="${appId}"]');
    if (!surf) return { ok: false, reason: 'no_surface' };
    const tr = surf.querySelector('[data-testid="workspace-app-more-trigger"]');
    if (!tr) return { ok: false, reason: 'no_more_trigger' };
    tr.click();
    await new Promise(r => setTimeout(r, 250));
    const pop = document.querySelector('[data-testid="workspace-app-popout-item"]')
      || [...document.querySelectorAll('[role="menuitem"]')].find(m => /pop out/i.test(m.textContent || ''));
    if (!pop) return { ok: false, reason: 'no_popout_item' };
    pop.click();
    return { ok: true };
  })()`);
  if (!clicked.ok) return clicked;
  for (let i = 0; i < 25; i++) {
    const targets = await ctx.listCdpTargets();
    const match = targets.find((t) => matchesDetachedAppTarget(t, appId));
    if (match) {
      await sleep(500);
      return { ok: true, cdpPages: targets.filter((t) => t.type === "page").length, url: match.url };
    }
    await sleep(250);
  }
  return { ok: false, reason: "detached_target_timeout" };
}

export async function moveAndDockBackOsWindow(ctx, mainPage, appInfo, wsId, { dx = 120, dy = 60, dockBack = true } = {}) {
  const appId = appInfo.appId;
  const targets = await ctx.listCdpTargets();
  const match = targets.find((t) => matchesDetachedAppTarget(t, appId));
  if (!match) return { moved: false, redocked: false, reason: "no_detached_target" };
  let dPage = null;
  try {
    dPage = await connectPage(ctx.cdpPort, match.url);
    const moved = await moveDetachedWindowViaCdp(dPage, mainPage, appInfo, wsId, dx, dy);
    await sleep(300);
    if (!dockBack) {
      dPage.close();
      return { moved: moved.ok, moveDetail: moved, redocked: false };
    }
    const clicked = await dPage.evaluate(`(async () => {
      const tr = document.querySelector('[data-testid="workspace-app-more-trigger"]');
      if (!tr) return { ok: false, reason: 'no_detached_more' };
      tr.click();
      await new Promise(r => setTimeout(r, 250));
      const dock = document.querySelector('[data-testid="workspace-app-redock-right-item"]')
        || [...document.querySelectorAll('[role="menuitem"]')].find(m => /dock right/i.test(m.textContent || ''));
      if (!dock) return { ok: false, reason: 'no_redock_item' };
      dock.click();
      return { ok: true };
    })()`);
    dPage.close();
    dPage = null;
    if (!clicked.ok) return { moved: moved.ok, moveDetail: moved, redocked: false, reason: clicked.reason };
    for (let i = 0; i < 25; i++) {
      const after = await ctx.listCdpTargets();
      if (!after.some((t) => matchesDetachedAppTarget(t, appId))) {
        await sleep(500);
        return { moved: moved.ok, moveDetail: moved, redocked: true, cdpPages: after.filter((t) => t.type === "page").length };
      }
      await sleep(250);
    }
    return { moved: moved.ok, moveDetail: moved, redocked: false, reason: "redock_close_timeout" };
  } catch (e) {
    if (dPage) dPage.close();
    return { moved: false, redocked: false, reason: String(e.message) };
  }
}

export async function dockBackFromOsWindow(ctx, appId) {
  const res = await moveAndDockBackOsWindow(ctx, null, { appId }, "", { dx: 0, dy: 0, dockBack: true });
  return { ok: res.redocked, reason: res.reason };
}

export async function floatAppSurface(page, appId) {
  const res = await page.evaluate(`(async () => {
    const surf = document.querySelector('[data-testid="workspace-app-surface-${appId}"]');
    if (!surf) return { ok: false, reason: 'no_surface' };
    const btn = surf.querySelector('[data-testid="workspace-app-float-btn"]');
    if (!btn) return { ok: false, reason: 'no_float_btn' };
    btn.click();
    await new Promise(r => setTimeout(r, 400));
    return { ok: true, mode: surf.getAttribute('data-window-mode') };
  })()`);
  return res;
}

export async function runOneWindowChurnCycle(ctx, page, appState, cycleIdx, wsId, boardId, ownerTabId = null) {
  const results = [];
  const entries = [
    { key: "video-studio", reopen: () => launchVideoStudio(ctx, wsId, { exercise: false }) },
    { key: "audio-studio", reopen: () => launchAudioStudio(ctx, wsId) },
    { key: "canvas", reopen: () => reopenCanvasBoard(ctx, boardId) },
    { key: "browser", reopen: () => launchBrowserHeavy(ctx, { visitAll: false, ownerTabId }) },
  ];
  for (const entry of entries) {
    const cur = appState[entry.key];
    if (!cur?.appId) {
      appState[entry.key] = await entry.reopen();
    }
    const appInfo = appState[entry.key];
    const id = appInfo?.appId;
    if (!id) {
      results.push({ app: entry.key, error: "launch_failed" });
      continue;
    }
    await dockAndFocus(ctx, id, "right");
    const popped = await popOutToOsWindow(ctx, page, id);
    const md = popped.ok
      ? await moveAndDockBackOsWindow(ctx, page, appInfo, wsId, { dx: cycleIdx % 2 === 0 ? 110 : -110, dy: 50, dockBack: true })
      : { moved: false, redocked: false };
    const floated = await floatAppSurface(page, id);
    await closeApp(ctx, id);
    // Reopen with same content
    appState[entry.key] = await entry.reopen();
    results.push({
      app: entry.key,
      popped: popped.ok,
      moved: md.moved,
      redocked: md.redocked,
      floated: floated.ok,
      reopenedId: appState[entry.key]?.appId || null,
    });
  }
  return results;
}

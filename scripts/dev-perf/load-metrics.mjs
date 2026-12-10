// Shared CDP, heap/detached-DOM, observer, WebView2 process, trace, typing, and fixture helpers
// for scripts/dev-perf/load.mjs. Strictly targets a named DEV instance (never prod 7685 or QA 7686).
import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connectPage, reloadWithScript, sleep } from "./cdp.mjs";
import { READ_RENDERS, RENDER_HOOK_SOURCE, RESET_RENDERS } from "./renderHook.mjs";
import { devConnection } from "../../evals/_lib/connection.mjs";

export const FORBIDDEN_API_PORTS = new Set([7685, 7686]);
export const FORBIDDEN_CDP_PORTS = new Set([9222, 9223]);

export function assertSafePerfTarget(apiPort, cdpPort) {
  if (FORBIDDEN_API_PORTS.has(Number(apiPort))) {
    throw new Error(`REFUSED: apiPort ${apiPort} is prod (7685) or QA DEV (7686). Target DEV perf (7687).`);
  }
  if (FORBIDDEN_CDP_PORTS.has(Number(cdpPort))) {
    throw new Error(`REFUSED: cdpPort ${cdpPort} is prod/default DEV. Target DEV perf CDP (9253).`);
  }
}

export function createPerfContext({ instance = "perf", apiPort = 7687, cdpPort = 9253 } = {}) {
  assertSafePerfTarget(apiPort, cdpPort);
  const conn = devConnection({ instance, apiPort });
  const dataDir = `C:/Users/User/.domios-dev-${instance}`;
  const cliBin = `${dataDir}/bin/domios.exe`;
  const headers = {
    Authorization: `Bearer ${conn.token}`,
    "Content-Type": "application/json",
  };

  function cleanEnv(extra = {}) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith("CODETERM_") && !k.startsWith("DOMIOS_")) env[k] = v;
    }
    return {
      ...env,
      CODETERM_API_URL: conn.api,
      CODETERM_API_TOKEN: conn.token,
      CODETERM_INSTANCE: instance,
      ...extra,
    };
  }

  function perfCli(args, { extraEnv = {}, timeout = 30000, allowFail = false } = {}) {
    try {
      const stdout = execFileSync(cliBin, args, {
        env: cleanEnv(extraEnv),
        encoding: "utf8",
        timeout,
        windowsHide: true,
      });
      return { ok: true, stdout, stderr: "" };
    } catch (err) {
      const res = {
        ok: false,
        status: err.status ?? 1,
        stdout: String(err.stdout || ""),
        stderr: String(err.stderr || err.message || ""),
      };
      if (!allowFail) throw new Error(`perfCli failed (${args.join(" ")}): ${res.stderr || res.stdout}`);
      return res;
    }
  }

  function runNode(scriptPath, args, { extraEnv = {}, timeout = 30000, allowFail = false, cwd = dataDir } = {}) {
    try {
      const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
        cwd,
        env: cleanEnv(extraEnv),
        encoding: "utf8",
        timeout,
        windowsHide: true,
      });
      return { ok: true, stdout, stderr: "" };
    } catch (err) {
      const res = {
        ok: false,
        status: err.status ?? 1,
        stdout: String(err.stdout || ""),
        stderr: String(err.stderr || err.message || ""),
      };
      if (!allowFail) throw new Error(`runNode failed (${scriptPath} ${args.join(" ")}): ${res.stderr || res.stdout}`);
      return res;
    }
  }

  async function api(method, path, body) {
    const res = await fetch(`${conn.api}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = text;
    try { json = JSON.parse(text); } catch { /* keep text */ }
    return { ok: res.ok, status: res.status, json };
  }

  async function listCdpTargets() {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
    return res.json();
  }

  return { instance, apiPort, cdpPort, conn, dataDir, cliBin, headers, cleanEnv, perfCli, runNode, api, listCdpTargets };
}

// Pre-React instrumentation: combines React render hook + non-retaining WeakMap observer trackers.
const OBSERVER_HOOK_SOURCE = String.raw`(() => {
  if (window.__devPerfObservers) return;
  const stats = {
    mutation: { created: 0, disconnected: 0, activeInstances: 0, activeCalls: 0 },
    resize: { created: 0, disconnected: 0, activeInstances: 0, activeTargets: 0 },
    intersection: { created: 0, disconnected: 0, activeInstances: 0, activeTargets: 0 },
  };
  const moState = new WeakMap();
  const roState = new WeakMap();
  const ioState = new WeakMap();

  const OrigMO = window.MutationObserver;
  if (OrigMO) {
    const origObserve = OrigMO.prototype.observe;
    const origDisconnect = OrigMO.prototype.disconnect;
    window.MutationObserver = function MutationObserver(cb) {
      stats.mutation.created++;
      const inst = new OrigMO(cb);
      moState.set(inst, { calls: 0 });
      return inst;
    };
    window.MutationObserver.prototype = OrigMO.prototype;
    OrigMO.prototype.observe = function (target, options) {
      let s = moState.get(this);
      if (!s) { s = { calls: 0 }; moState.set(this, s); }
      if (s.calls === 0) stats.mutation.activeInstances++;
      s.calls++;
      stats.mutation.activeCalls++;
      return origObserve.call(this, target, options);
    };
    OrigMO.prototype.disconnect = function () {
      const s = moState.get(this);
      if (s && s.calls > 0) {
        stats.mutation.activeInstances = Math.max(0, stats.mutation.activeInstances - 1);
        stats.mutation.activeCalls = Math.max(0, stats.mutation.activeCalls - s.calls);
        s.calls = 0;
        stats.mutation.disconnected++;
      }
      return origDisconnect.call(this);
    };
  }

  function wrapTargetObserver(name, Ctor, map, bucket) {
    if (!Ctor) return;
    const origObs = Ctor.prototype.observe;
    const origUnobs = Ctor.prototype.unobserve;
    const origDisc = Ctor.prototype.disconnect;
    window[name] = function (cb, opts) {
      bucket.created++;
      const inst = new Ctor(cb, opts);
      map.set(inst, { targets: new WeakSet(), count: 0 });
      return inst;
    };
    window[name].prototype = Ctor.prototype;
    Ctor.prototype.observe = function (target, opts) {
      let s = map.get(this);
      if (!s) { s = { targets: new WeakSet(), count: 0 }; map.set(this, s); }
      if (target && !s.targets.has(target)) {
        s.targets.add(target);
        if (s.count === 0) bucket.activeInstances++;
        s.count++;
        bucket.activeTargets++;
      }
      return origObs.call(this, target, opts);
    };
    Ctor.prototype.unobserve = function (target) {
      const s = map.get(this);
      if (s && target && s.targets.has(target)) {
        s.targets.delete(target);
        s.count = Math.max(0, s.count - 1);
        bucket.activeTargets = Math.max(0, bucket.activeTargets - 1);
        if (s.count === 0) bucket.activeInstances = Math.max(0, bucket.activeInstances - 1);
      }
      return origUnobs.call(this, target);
    };
    Ctor.prototype.disconnect = function () {
      const s = map.get(this);
      if (s && s.count > 0) {
        bucket.activeInstances = Math.max(0, bucket.activeInstances - 1);
        bucket.activeTargets = Math.max(0, bucket.activeTargets - s.count);
        s.targets = new WeakSet();
        s.count = 0;
        bucket.disconnected++;
      }
      return origDisc.call(this);
    };
  }
  wrapTargetObserver("ResizeObserver", window.ResizeObserver, roState, stats.resize);
  wrapTargetObserver("IntersectionObserver", window.IntersectionObserver, ioState, stats.intersection);

  window.__devPerfObservers = {
    snapshot() {
      return {
        mutation: { ...stats.mutation },
        resize: { ...stats.resize },
        intersection: { ...stats.intersection },
      };
    },
  };
})();`;

export const PERF_INSTRUMENTATION_SOURCE = `${RENDER_HOOK_SOURCE}\n${OBSERVER_HOOK_SOURCE}`;

export async function ensureInstrumentedPage(cdpPort, urlMatch = "?ws=") {
  const page = await connectPage(cdpPort, urlMatch);
  const ready = await page.evaluate("!!window.__devPerfRenders && !!window.__devPerfObservers");
  if (!ready) {
    await reloadWithScript(
      page,
      PERF_INSTRUMENTATION_SOURCE,
      "document.querySelectorAll('[data-testid=workspace-detail]').length > 0 && !!window.__devPerfObservers",
    );
  }
  await page.call("Performance.enable");
  await page.call("HeapProfiler.enable");
  return page;
}

export async function forceGc(page) {
  await page.call("HeapProfiler.collectGarbage");
  await sleep(250);
  await page.call("HeapProfiler.collectGarbage");
  await sleep(250);
}

const pageListenerSlots = new WeakMap();

function getPageSlots(page) {
  let slots = pageListenerSlots.get(page);
  if (!slots) {
    slots = { heapChunk: null, traceComplete: null };
    page.on("HeapProfiler.addHeapSnapshotChunk", (params) => {
      if (slots.heapChunk) slots.heapChunk(params);
    });
    page.on("Tracing.tracingComplete", (params) => {
      if (slots.traceComplete) slots.traceComplete(params);
    });
    pageListenerSlots.set(page, slots);
  }
  return slots;
}

// Stream a V8 heap snapshot (saving to disk only when savePath is set) and count exact Detached DOM nodes.
export async function takeSnapshotAndCountDetached(page, savePath = null) {
  let stream = null;
  if (savePath) {
    mkdirSync(dirname(savePath), { recursive: true });
    stream = createWriteStream(savePath, { encoding: "utf8" });
  }
  const chunks = [];
  const slots = getPageSlots(page);
  slots.heapChunk = ({ chunk }) => {
    chunks.push(chunk);
    if (stream) stream.write(chunk);
  };
  try {
    await page.call("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
  } finally {
    slots.heapChunk = null;
    if (stream) {
      await new Promise((resolve) => stream.end(resolve));
    }
  }
  const raw = chunks.join("");
  const snap = JSON.parse(raw);
  const meta = snap.snapshot.meta;
  const nf = meta.node_fields;
  const stride = nf.length;
  const nameIdx = nf.indexOf("name");
  const selfIdx = nf.indexOf("self_size");
  const nodes = snap.nodes;
  const strings = snap.strings;
  let detachedDomNodes = 0;
  let detachedSelfBytes = 0;
  let totalSelfBytes = 0;
  const detachedByName = {};
  for (let i = 0; i < nodes.length; i += stride) {
    const self = nodes[i + selfIdx];
    totalSelfBytes += self;
    const name = strings[nodes[i + nameIdx]] || "";
    if (name.startsWith("Detached ")) {
      detachedDomNodes++;
      detachedSelfBytes += self;
      detachedByName[name] = (detachedByName[name] || 0) + 1;
    }
  }
  const topDetached = Object.entries(detachedByName)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k}:${v}`);
  return {
    nodeCount: Math.floor(nodes.length / stride),
    selfMiB: +(totalSelfBytes / 1048576).toFixed(2),
    detachedDomNodes,
    detachedSelfKiB: +(detachedSelfBytes / 1024).toFixed(1),
    topDetached,
    savedPath: savePath,
  };
}

export async function getEventListenerCounts(page) {
  const inspectTarget = async (expr) => {
    const evalRes = await page.call("Runtime.evaluate", { expression: expr, returnByValue: false });
    const objectId = evalRes.result?.objectId;
    if (!objectId) return { total: 0, byType: {} };
    const { listeners } = await page.call("DOMDebugger.getEventListeners", { objectId, depth: 0 });
    await page.call("Runtime.releaseObject", { objectId }).catch(() => {});
    const byType = {};
    for (const l of listeners || []) byType[l.type] = (byType[l.type] || 0) + 1;
    return { total: (listeners || []).length, byType };
  };
  const win = await inspectTarget("window");
  const doc = await inspectTarget("document");
  return {
    windowTotal: win.total,
    documentTotal: doc.total,
    documentTop: Object.entries(doc.byType).sort((a, b) => b[1] - a[1]).slice(0, 8),
    windowTop: Object.entries(win.byType).sort((a, b) => b[1] - a[1]).slice(0, 8),
  };
}

export function getWebViewProcesses(instance = "perf") {
  const ps = `
$root = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like '*com.domios.dev.${instance}*' -and $_.CommandLine -notlike '*--type=*' } | Select-Object -First 1
if (-not $root) { '{}' ; exit 0 }
$all = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'"
$byParent = @{}
foreach ($p in $all) {
  $pp = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = New-Object System.Collections.ArrayList }
  [void]$byParent[$pp].Add($p)
}
$queue = New-Object System.Collections.Queue
$queue.Enqueue($root)
$seen = @{}
$tree = New-Object System.Collections.ArrayList
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  if ($seen.ContainsKey([int]$cur.ProcessId)) { continue }
  $seen[[int]$cur.ProcessId] = $true
  [void]$tree.Add($cur)
  if ($byParent.ContainsKey([int]$cur.ProcessId)) {
    foreach ($ch in $byParent[[int]$cur.ProcessId]) { $queue.Enqueue($ch) }
  }
}
$byType = @{}
foreach ($p in $tree) {
  $cmd = [string]$p.CommandLine
  $type = 'browser'
  if ($cmd -match '--type=([a-z-]+)') { $type = $Matches[1] }
  if (-not $byType.ContainsKey($type)) { $byType[$type] = @{ count = 0; wsBytes = [int64]0; privateBytes = [int64]0; pids = @() } }
  $byType[$type].count++
  $byType[$type].wsBytes += [int64]$p.WorkingSetSize
  $byType[$type].privateBytes += [int64]$p.PrivatePageCount
  $byType[$type].pids += [int]$p.ProcessId
}
@{ browserPid = [int]$root.ProcessId; totalProcs = $tree.Count; byType = $byType } | ConvertTo-Json -Depth 5 -Compress
`;
  const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  }).trim();
  const d = JSON.parse(raw || "{}");
  const mb = (b) => +((b || 0) / 1048576).toFixed(1);
  const bt = d.byType || {};
  const bucket = (name) => ({
    count: bt[name]?.count || 0,
    wsMiB: mb(bt[name]?.wsBytes),
    privMiB: mb(bt[name]?.privateBytes),
    pids: bt[name]?.pids || [],
  });
  const browser = bucket("browser");
  const renderer = bucket("renderer");
  const gpu = bucket("gpu-process");
  const utility = bucket("utility");
  const totalWs = Object.values(bt).reduce((s, v) => s + (v.wsBytes || 0), 0);
  const totalPriv = Object.values(bt).reduce((s, v) => s + (v.privateBytes || 0), 0);
  return {
    browserPid: d.browserPid || null,
    totalProcs: d.totalProcs || 0,
    browser,
    renderer,
    gpu,
    utility,
    totalWsMiB: mb(totalWs),
    totalPrivMiB: mb(totalPriv),
  };
}

export async function moveDetachedWindowViaCdp(dPage, mainPage, appInfo, wsId, dx = 120, dy = 60) {
  // Primary: CDP Browser.getWindowForTarget + Browser.setWindowBounds (cross-platform, works from any session).
  try {
    const { windowId, bounds } = await dPage.call("Browser.getWindowForTarget", {});
    if (windowId && bounds) {
      const left = Math.max(40, Math.min(1100, (bounds.left ?? 160) + dx));
      const top = Math.max(40, Math.min(520, (bounds.top ?? 100) + dy));
      await dPage.call("Browser.setWindowBounds", {
        windowId,
        bounds: { left, top, width: bounds.width ?? 640, height: bounds.height ?? 520, windowState: "normal" },
      });
      return { ok: true, method: "cdp", from: { left: bounds.left, top: bounds.top }, to: { left, top } };
    }
  } catch { /* fallback to Tauri reposition below */ }
  // Fallback: invoke Domios open_workspace_app_window with updated bounds on the main Tauri window.
  try {
    const x = 140 + (dx > 0 ? 120 : 0);
    const y = 90 + (dy > 0 ? 60 : 0);
    const res = await mainPage.evaluate(`window.__TAURI_INTERNALS__?.invoke("open_workspace_app_window", {
      appId: ${JSON.stringify(appInfo.appId)},
      workspaceId: ${JSON.stringify(wsId)},
      title: ${JSON.stringify(appInfo.title || appInfo.slug || "App")},
      x: ${x},
      y: ${y},
      width: 640,
      height: 520,
    })`);
    return { ok: Boolean(res), method: "tauri_open_bounds", res };
  } catch (e) {
    return { ok: false, method: "none", detail: String(e.message) };
  }
}

const FOCUS_COMPOSER = `(() => {
  const boxes = [...document.querySelectorAll("textarea, [contenteditable=true]")]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 60 && r.height > 16 && r.bottom > innerHeight * 0.55;
    });
  const box = boxes.at(-1);
  if (!box) return false;
  box.focus();
  return true;
})()`;
const NEXT_FRAME = "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))";

export async function measureTyping(page, text = "perf check 01234567 ") {
  const focused = await page.evaluate(FOCUS_COMPOSER);
  if (!focused) return { ok: false, reason: "no_visible_composer", p50: null, p95: null, max: null };
  await page.evaluate("if (window.__devPerfRenders) window.__devPerfRenders.longTasks = []");
  const latencies = [];
  for (const ch of text) {
    const t0 = performance.now();
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch, key: ch });
    await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
    await page.evaluate(NEXT_FRAME);
    latencies.push(performance.now() - t0);
  }
  const longTasks = (await page.evaluate("window.__devPerfRenders ? [...window.__devPerfRenders.longTasks] : []")) || [];
  // Clear composer cleanly
  await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
  await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
  await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });

  const sorted = [...latencies].sort((a, b) => a - b);
  const q = (p) => +sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))].toFixed(1);
  const lt50 = longTasks.filter((d) => d > 50);
  const lt100 = longTasks.filter((d) => d > 100);
  return {
    ok: true,
    chars: text.length,
    p50: q(0.5),
    p95: q(0.95),
    max: +sorted.at(-1).toFixed(1),
    longTasksOver50ms: lt50.length,
    longTasksOver100ms: lt100.length,
    longestTaskMs: longTasks.length ? +Math.max(...longTasks).toFixed(1) : 0,
  };
}

export async function captureTraceWindow(page, durationMs = 10000, savePath = null) {
  await page.evaluate(RESET_RENDERS);
  let streamHandle = null;
  let resolveComplete;
  const completePromise = new Promise((r) => { resolveComplete = r; });
  const slots = getPageSlots(page);
  slots.traceComplete = (params) => {
    streamHandle = params.stream || null;
    resolveComplete();
  };
  try {
    await page.call("Tracing.start", {
      transferMode: "ReturnAsStream",
      traceConfig: {
        recordMode: "recordUntilFull",
        includedCategories: [
          "devtools.timeline",
          "disabled-by-default-devtools.timeline",
          "v8.execute",
          "gpu",
          "viz",
          "toplevel",
        ],
      },
    });
    await sleep(durationMs);
    const renders = await page.evaluate(READ_RENDERS);
    await page.call("Tracing.end");
    await Promise.race([completePromise, sleep(20000)]);
    slots.traceComplete = null;

    let raw = "";
    if (streamHandle) {
      const parts = [];
      while (true) {
        const chunk = await page.call("IO.read", { handle: streamHandle, size: 1024 * 1024 });
        if (chunk.data) parts.push(chunk.data);
        if (chunk.eof) break;
      }
      await page.call("IO.close", { handle: streamHandle }).catch(() => {});
      raw = parts.join("");
      if (savePath) {
        mkdirSync(dirname(savePath), { recursive: true });
        writeFileSync(savePath, raw);
      }
    }
    return parseTraceMetrics(raw, durationMs, renders);
  } finally {
    slots.traceComplete = null;
  }
}

function parseTraceMetrics(raw, durationMs, renders) {

  let long50 = 0, long100 = 0, maxTask = 0, tbt = 0, gpuPresents = 0, windowSec = durationMs / 1000;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const events = parsed.traceEvents || [];
      const procs = new Map();
      const threads = new Map();
      let minTs = Infinity, maxTs = 0;
      for (const e of events) {
        if (e.ph === "M" && e.name === "process_name") procs.set(e.pid, e.args?.name);
        if (e.ph === "M" && e.name === "thread_name") threads.set(`${e.pid}:${e.tid}`, e.args?.name);
        if (e.ts > 0 && (e.ph === "X" || e.ph === "B" || e.ph === "E")) {
          if (e.ts < minTs) minTs = e.ts;
          if (e.ts > maxTs) maxTs = e.ts;
        }
      }
      if (maxTs > minTs) windowSec = +((maxTs - minTs) / 1e6).toFixed(2);
      const mainThreads = new Set();
      for (const [k, tname] of threads) {
        const pid = Number(k.split(":")[0]);
        if (tname === "CrRendererMain" && procs.get(pid) === "Renderer") mainThreads.add(k);
      }
      const runTasks = new Set(["ThreadControllerImpl::RunTask", "RunTask", "TaskQueueManager::ProcessTaskFromWorkQueue"]);
      let dcompPresents = 0, dxgiPresents = 0;
      for (const e of events) {
        if (e.name === "DCompPresenter::Present" && (e.ph === "X" || e.ph === "B" || e.ph === "i")) dcompPresents++;
        if (e.name === "DXGISwapChainImageBacking::Present" && (e.ph === "X" || e.ph === "B" || e.ph === "i")) dxgiPresents++;
        if (e.ph === "X" && e.dur && mainThreads.has(`${e.pid}:${e.tid}`) && runTasks.has(e.name)) {
          const ms = e.dur / 1000;
          if (ms > maxTask) maxTask = ms;
          if (ms > 50) { long50++; tbt += ms - 50; }
          if (ms > 100) long100++;
        }
      }
      gpuPresents = Math.max(dcompPresents, dxgiPresents);
    } catch { /* ignore parse failure */ }
  }
  return {
    windowSec,
    longTasksOver50ms: long50,
    longTasksOver100ms: long100,
    longestTaskMs: +maxTask.toFixed(1),
    tbtMs: +tbt.toFixed(1),
    reactCommits: renders?.commits ?? 0,
    reactRenders: renders?.renders ?? 0,
    reactTopTriggers: (renders?.triggers || []).slice(0, 6),
    gpuPresents,
    gpuPresentsPerSec: +(gpuPresents / Math.max(0.1, windowSec)).toFixed(1),
  };
}

export async function captureCheckpoint(ctx, page, label, {
  outDir,
  saveSnapshot = false,
  saveTrace = false,
  traceDurationMs = 10000,
  skipTyping = false,
  note = "",
} = {}) {
  await forceGc(page);
  const { metrics } = await page.call("Performance.getMetrics");
  const m = Object.fromEntries((metrics || []).map((x) => [x.name, x.value]));
  const dom = await page.evaluate(`(() => ({
    liveDomNodes: document.getElementsByTagName("*").length,
    iframes: document.querySelectorAll("iframe").length,
    observers: window.__devPerfObservers ? window.__devPerfObservers.snapshot() : null,
  }))()`);
  const listeners = await getEventListenerCounts(page);
  const snapPath = saveSnapshot && outDir ? join(outDir, `snap-${label.replace(/[^a-zA-Z0-9_-]/g, "_")}.heapsnapshot`) : null;
  const heapSnap = await takeSnapshotAndCountDetached(page, snapPath);
  const webview2 = getWebViewProcesses(ctx.instance);
  const cdpTargets = await ctx.listCdpTargets();
  const typing = skipTyping ? { ok: false, skipped: true } : await measureTyping(page);
  const tracePath = saveTrace && outDir ? join(outDir, `trace-${label.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`) : null;
  const trace10s = await captureTraceWindow(page, traceDurationMs, tracePath);

  const record = {
    label,
    ts: new Date().toISOString(),
    note,
    jsHeapUsedMiB: +((m.JSHeapUsedSize || 0) / 1048576).toFixed(2),
    jsHeapTotalMiB: +((m.JSHeapTotalSize || 0) / 1048576).toFixed(2),
    cdpNodes: m.Nodes || 0,
    liveDomNodes: dom.liveDomNodes,
    detachedDomNodes: heapSnap.detachedDomNodes,
    detachedSelfKiB: heapSnap.detachedSelfKiB,
    topDetached: heapSnap.topDetached,
    jsEventListeners: m.JSEventListeners || 0,
    windowListeners: listeners.windowTotal,
    documentListeners: listeners.documentTotal,
    documentTopListeners: listeners.documentTop,
    observers: dom.observers,
    iframes: dom.iframes,
    cdpFrames: m.Frames || 0,
    cdpDocuments: m.Documents || 0,
    cdpPageCount: cdpTargets.filter((t) => t.type === "page").length,
    cdpTargetTotal: cdpTargets.length,
    webview2,
    typing,
    trace10s,
    snapshotPath: heapSnap.savedPath,
  };

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "checkpoints.jsonl"), `${JSON.stringify(record)}\n`, { flag: "a" });
  }
  const obs = dom.observers;
  const obsStr = obs
    ? `MO=${obs.mutation.activeInstances}(${obs.mutation.activeCalls}) RO=${obs.resize.activeInstances}(${obs.resize.activeTargets}) IO=${obs.intersection.activeInstances}(${obs.intersection.activeTargets})`
    : "obs=n/a";
  console.log(
    `[M:${label}] heap=${record.jsHeapUsedMiB}MiB dom=${record.liveDomNodes}(cdp=${record.cdpNodes}) det=${record.detachedDomNodes} `
    + `lstn=${record.jsEventListeners}(doc=${record.documentListeners}) ${obsStr} ifr=${record.iframes} `
    + `wv2=${webview2.totalProcs}(R:${webview2.renderer.count}/${webview2.renderer.privMiB}MiB G:${webview2.gpu.count}/${webview2.gpu.privMiB}MiB B:${webview2.browser.count}/${webview2.browser.privMiB}MiB) `
    + `type=${typing.ok ? `p50=${typing.p50}/p95=${typing.p95}ms` : "skip"} `
    + `tr10s=LT50:${trace10s.longTasksOver50ms}/LT100:${trace10s.longTasksOver100ms}/max:${trace10s.longestTaskMs}ms/commits:${trace10s.reactCommits}/gpu:${trace10s.gpuPresentsPerSec}fps`,
  );
  return record;
}

// Create valid binary glTF 2.0 (.glb) 3D octahedron + rich Markdown doc + collect 30 real images from copied VS project.
export function ensurePerfFixtures(dataDir) {
  const dir = join(dataDir, "perf-fixtures");
  mkdirSync(dir, { recursive: true });

  const glbPath = join(dir, "octahedron-3d.glb");
  if (!existsSync(glbPath)) {
    const positions = new Float32Array([
      0, 1, 0,  -1, 0, 0,  0, 0, 1,
      0, 1, 0,   0, 0, 1,  1, 0, 0,
      0, 1, 0,   1, 0, 0,  0, 0, -1,
      0, 1, 0,   0, 0, -1, -1, 0, 0,
      0, -1, 0,  0, 0, 1, -1, 0, 0,
      0, -1, 0,  1, 0, 0,  0, 0, 1,
      0, -1, 0,  0, 0, -1, 1, 0, 0,
      0, -1, 0, -1, 0, 0,  0, 0, -1,
    ]);
    const indices = new Uint16Array(Array.from({ length: 24 }, (_, i) => i));
    const binLen = positions.byteLength + indices.byteLength;
    const binPad = (4 - (binLen % 4)) % 4;
    const binBuf = Buffer.alloc(binLen + binPad);
    Buffer.from(positions.buffer).copy(binBuf, 0);
    Buffer.from(indices.buffer).copy(binBuf, positions.byteLength);

    const gltf = {
      asset: { version: "2.0", generator: "domios-dev-perf" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: "PerfOctahedron" }],
      meshes: [{
        primitives: [{
          attributes: { POSITION: 0 },
          indices: 1,
          material: 0,
        }],
      }],
      materials: [{
        name: "DomiosAccent",
        pbrMetallicRoughness: { baseColorFactor: [0.22, 0.58, 0.96, 1.0], metallicFactor: 0.3, roughnessFactor: 0.4 },
      }],
      buffers: [{ byteLength: binBuf.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: positions.byteLength, target: 34962 },
        { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength, target: 34963 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min: [-1, -1, -1], max: [1, 1, 1] },
        { bufferView: 1, componentType: 5123, count: 24, type: "SCALAR", min: [0], max: [23] },
      ],
    };
    const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
    const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
    const jsonBuf = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
    const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0); // 'glTF'
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(totalLen, 8);
    const jsonHdr = Buffer.alloc(8);
    jsonHdr.writeUInt32LE(jsonBuf.length, 0);
    jsonHdr.writeUInt32LE(0x4e4f534a, 4); // 'JSON'
    const binHdr = Buffer.alloc(8);
    binHdr.writeUInt32LE(binBuf.length, 0);
    binHdr.writeUInt32LE(0x004e4942, 4); // 'BIN\0'
    writeFileSync(glbPath, Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binBuf]));
  }

  const mdPath = join(dir, "perf-architecture-report.md");
  writeFileSync(mdPath, [
    "# Domios Renderer Memory & Responsiveness Architecture",
    "",
    "## Executive Summary",
    "This benchmark document exercises Canvas Markdown rendering alongside 30 media assets, 5 HTML cards, and a 3D glTF model while 5+ Rotterdom Qwen agents stream concurrently.",
    "",
    "## Metric Checkpoints",
    "| Phase | Target | Pass Gate |",
    "|---|---|---|",
    "| M5 - M0 | Renderer Private RAM | <= +30 MiB, 0 extra WebView2 processes |",
    "| Phase 3/4 | Growth per cycle | <= 0.2 MiB/cycle, <= 1 listener/observer/cycle |",
    "| Typing | Keystroke-to-frame p95 | <= 50 ms, 0 long tasks > 100 ms |",
    "| Idle GPU | DXGI Presents | ~0 fps when screen unchanged |",
    "",
    "```ts",
    "export function plateauCheck(samples: number[]): boolean {",
    "  const half = Math.floor(samples.length / 2);",
    "  return Math.max(...samples.slice(half)) - Math.min(...samples.slice(half)) <= 30;",
    "}",
    "```",
  ].join("\n"), "utf8");

  // Collect up to 30 real images from copied Video Studio project (thumbs/media/sources)
  const vsProj = join(dataDir, "apps-data/video-studio/projects/domios-city-ep01-r11h-promo-124");
  const images = [];
  const walk = (d) => {
    if (!existsSync(d) || images.length >= 40) return;
    for (const ent of readdirSync(d)) {
      const full = join(d, ent);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(png|jpg|jpeg|webp)$/i.test(ent) && st.size > 1024) images.push(full.replace(/\\/g, "/"));
      if (images.length >= 40) break;
    }
  };
  walk(vsProj);
  return {
    dir: dir.replace(/\\/g, "/"),
    glbPath: glbPath.replace(/\\/g, "/"),
    mdPath: mdPath.replace(/\\/g, "/"),
    images: images.slice(0, 30),
  };
}

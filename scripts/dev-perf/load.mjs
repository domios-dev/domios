// Reproducible Domios renderer memory & UI responsiveness load driver.
// Targets DEV `perf` (API 7687, CDP 9253) in a visible window. Never touches prod (7685) or QA (7686).
//
// Usage:
//   node scripts/dev-perf/load.mjs --out-dir <dir> [--instance perf --api-port 7687 --cdp-port 9253]
//   node scripts/dev-perf/load.mjs --out-dir <dir> --soak-minutes 30
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "./cdp.mjs";
import {
  captureCheckpoint,
  createPerfContext,
  ensureInstrumentedPage,
  ensurePerfFixtures,
  measureTyping,
} from "./load-metrics.mjs";
import {
  closeAllApps,
  dockAndFocus,
  dockBackFromOsWindow,
  ensureRichCanvasBoard,
  exerciseAudioStudio,
  exerciseCanvas,
  exerciseVideoStudio,
  launchAudioStudio,
  launchBrowserHeavy,
  launchVideoStudio,
  moveAndDockBackOsWindow,
  popOutToOsWindow,
  runOneWindowChurnCycle,
} from "./load-apps.mjs";

const args = process.argv.slice(2);
const opt = (name, fb) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fb; };
const hasFlag = (name) => args.includes(name);

const instance = opt("--instance", "perf");
const apiPort = Number(opt("--api-port", "7687"));
const cdpPort = Number(opt("--cdp-port", "9253"));
const outDir = opt("--out-dir", `target-check/dev-perf/run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const phasesArg = opt("--phases", "0,1,2,3,4,5");
const wantedPhases = new Set(phasesArg.split(",").map((s) => s.trim()).filter(Boolean));
const phase0Sec = Number(opt("--phase0-sec", "120"));
const phase1Sec = Number(opt("--phase1-sec", "300"));
const phase5Sec = Number(opt("--phase5-sec", "300"));
const windowCycles = Number(opt("--window-cycles", "10"));
const tabCycles = Number(opt("--tab-cycles", "50"));
const soakMinutes = Number(opt("--soak-minutes", "0"));
const traceDurationMs = Number(opt("--trace-ms", "10000"));
const videoPlaySec = Number(opt("--video-play-sec", "40"));
const audioPlaySec = Number(opt("--audio-play-sec", "18"));

const STROIKA_CWD = "C:/Developer/Stroika";
const STROIKA_MODEL = "blackstar/qwen4-35b-a3b";
const STROIKA_TEAM_TITLES = new Set(["Stroika", "PlayerBlackstar", "PlayerEight", "BuilderBlackstar", "BuilderEight"]);
const STROIKA_OWNER_GOAL = [
  "Play Stroika endlessly and keep improving it so you enjoy it more: play, improve, play, improve.",
  "Make it more convenient for agents and visually cooler. Make this thing exciting.",
].join(" ");

mkdirSync(outDir, { recursive: true });
const ctx = createPerfContext({ instance, apiPort, cdpPort });
const checkpoints = [];
const phase1TypingSamples = [];
const rotterdomTimeline = [];
const phase3Audit = [];
const phase4Audit = [];

async function listWorkspaces() {
  const res = await ctx.api("GET", "/api/workspaces");
  return Array.isArray(res.json) ? res.json : [];
}

async function listWorkspaceTabs(wsId) {
  const res = await ctx.api("GET", `/api/workspaces/${wsId}/tabs`);
  if (res.ok && Array.isArray(res.json)) return res.json;
  const all = await ctx.api("GET", "/api/tabs");
  const list = Array.isArray(all.json) ? all.json : all.json?.tabs || [];
  return list.filter((t) => !wsId || t.workspace_id === wsId);
}

async function activateTab(ctx, page, wsId, tabId) {
  await ctx.api("POST", `/api/workspaces/${wsId}/select`, { tab_id: tabId }).catch(() => {});
  await page.evaluate(`(() => {
    const item = document.querySelector('[data-testid="tab-item"][data-tab-id="${tabId}"]')
      || document.querySelector('[data-tab-id="${tabId}"]');
    if (item) {
      const btn = item.querySelector('button.sidebar-tab-activation') || item.querySelector('button') || item;
      btn.scrollIntoView({ block: 'nearest' });
      btn.click();
    }
  })()`).catch(() => {});
  await sleep(300);
}

function closeTab(tabId) {
  let res = ctx.perfCli(["tab", "close", "--tab", tabId, "--force"], { allowFail: true, timeout: 15000 });
  if (!res.ok && /unlink|coordinator/i.test(`${res.stderr} ${res.stdout}`)) {
    ctx.perfCli(["agent", "unlink", "--tab", tabId], { allowFail: true, timeout: 10000 });
    res = ctx.perfCli(["tab", "close", "--tab", tabId, "--force"], { allowFail: true, timeout: 15000 });
  }
  return res;
}

function closeWorkspace(wsId) {
  return ctx.perfCli(["workspace", "close", wsId, "--force"], { allowFail: true, timeout: 15000 });
}

async function resetPerfStateForPhase0() {
  // Never tear down the ongoing Stroika team or live Stroika app; only clean benchmark apps and temporary churn tabs.
  await closeAllApps(ctx, { preserveProtected: true });
  const workspaces = await listWorkspaces();
  let stroikaWs = workspaces.find((w) => w.name === "Stroika" || (w.cwd || "").toLowerCase().includes("stroika"));
  for (const ws of workspaces) {
    if (ws.protected) continue;
    if (stroikaWs && ws.id === stroikaWs.id) continue;
    closeWorkspace(ws.id);
  }
  if (!stroikaWs) {
    const created = ctx.perfCli(["workspace", "create", "Stroika", "--cwd", STROIKA_CWD, "--json"]);
    const parsed = JSON.parse(created.stdout);
    stroikaWs = parsed?.result || parsed;
  }
  const existingTabs = await listWorkspaceTabs(stroikaWs.id);
  let typingTab = existingTabs.find((t) => /^typing$/i.test(t.title || ""));
  for (const t of existingTabs) {
    if (typingTab && t.id === typingTab.id) continue;
    if (STROIKA_TEAM_TITLES.has(t.title || "")) continue;
    closeTab(t.id);
  }
  if (!typingTab) {
    const typingSpawn = ctx.perfCli([
      "agent", "spawn", "rotterdom",
      "--workspace", stroikaWs.id,
      "--cwd", STROIKA_CWD,
      "--model", STROIKA_MODEL,
      "--title", "Typing",
      "--description", "Empty bench composer for keystroke-to-frame measurements",
      "--json",
    ]);
    const tParsed = JSON.parse(typingSpawn.stdout);
    typingTab = { id: tParsed?.result?.tab_id || tParsed?.result?.id || tParsed?.tab_id || tParsed?.id };
  }
  await ctx.api("POST", `/api/workspaces/${stroikaWs.id}/select`, { tab_id: typingTab.id }).catch(() => {});
  await sleep(1000);
  return { wsId: stroikaWs.id, typingTabId: typingTab.id };
}

async function resolveExistingStroikaState() {
  const workspaces = await listWorkspaces();
  const stroikaWs = workspaces.find((w) => w.name === "Stroika" || (w.cwd || "").toLowerCase().includes("stroika"))
    || workspaces.find((w) => !w.protected)
    || workspaces[0];
  const tabs = await listWorkspaceTabs(stroikaWs.id);
  const typing = tabs.find((t) => /typing/i.test(t.title || "")) || tabs[0];
  return { wsId: stroikaWs.id, typingTabId: typing?.id || null };
}

function readRotterdomSessionMetrics(dataDir, sessionId) {
  const file = findRotterdomSessionFile(dataDir, sessionId);
  if (!file || !existsSync(file)) return null;
  let endpoint = null, model = null, turns = 0, compactions = 0, usedTokens = 0, windowTokens = 0;
  let outputTokens = 0, inputTokens = 0, uncachedInputTokens = 0, usageCalls = 0, lengthWarnings = 0, errors = 0;
  let firstUsageTs = Infinity, lastUsageTs = 0;
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.t === "profile" && rec.profile) {
        endpoint = rec.profile.endpoint || endpoint;
        model = rec.profile.model || model;
      } else if (rec.t === "turn") {
        turns++;
      } else if (rec.t === "state" && rec.occupancy) {
        usedTokens = rec.occupancy.usedTokens ?? usedTokens;
        windowTokens = rec.occupancy.windowTokens ?? windowTokens;
        compactions = Math.max(compactions, rec.occupancy.compactionEpoch ?? 0);
      } else if (rec.t === "compaction" && rec.compaction) {
        compactions = Math.max(compactions, rec.compaction.epoch ?? 1);
      } else if (rec.t === "usage" && rec.usage) {
        usageCalls++;
        const tok = rec.usage.tokens || rec.usage;
        inputTokens += tok.input ?? tok.promptTokens ?? 0;
        uncachedInputTokens += tok.uncached_input ?? 0;
        outputTokens += tok.output ?? tok.completionTokens ?? 0;
        const ts = Number(rec.usage.timestamp || 0);
        if (ts > 0) {
          if (ts < firstUsageTs) firstUsageTs = ts;
          if (ts > lastUsageTs) lastUsageTs = ts;
        }
      } else if (rec.t === "event" && rec.event) {
        const sub = String(rec.event.systemSubtype || "");
        const txt = String(rec.event.content || "").toLowerCase();
        if (sub === "compact_summary" || rec.event.timelineMarker?.kind === "context_compaction") compactions++;
        if (txt.includes("length") || txt.includes("truncated")) lengthWarnings++;
        if (sub === "error" || txt.includes("error")) errors++;
      }
    }
  } catch { /* ignore partial read while agent writes */ }
  const spanSec = lastUsageTs > firstUsageTs ? lastUsageTs - firstUsageTs : 0;
  return {
    endpoint, model, turns, compactions, usedTokens, windowTokens,
    inputTokens, uncachedInputTokens, outputTokens, usageCalls, spanSec,
    tokensPerSec: spanSec > 0 ? +(outputTokens / spanSec).toFixed(1) : null,
    lengthWarnings, errors, fileBytes: statSync(file).size,
  };
}

const lastProgressByTab = new Map();

function sampleRotterdomQuality(wsId, typingTabId, tabs) {
  const agents = [];
  const byEndpoint = {};
  const now = Date.now();
  for (const t of tabs) {
    if (t.id === typingTabId || t.agent_type !== "rotterdom") continue;
    const sess = readRotterdomSessionMetrics(ctx.dataDir, t.agent_session_id || t.id);
    const state = t.agent_state?.state || t.status || "unknown";
    const bytes = sess?.fileBytes ?? 0;
    const prev = lastProgressByTab.get(t.id);
    let stalledSec = 0;
    if (prev && prev.bytes === bytes && state === "working") {
      stalledSec = Math.round((now - prev.changedAt) / 1000);
    } else {
      lastProgressByTab.set(t.id, { bytes, changedAt: now });
    }
    const ep = sess?.endpoint || (t.title?.toLowerCase().includes("eight") ? "eight" : "blackstar");
    const entry = {
      id: t.id,
      title: t.title,
      role: t.role || null,
      endpoint: ep,
      model: sess?.model || t.agent_session_model || null,
      state,
      stalledSec,
      ...(sess || {}),
    };
    agents.push(entry);
    const agg = (byEndpoint[ep] ??= { agents: 0, working: 0, turns: 0, usageCalls: 0, inputTokens: 0, outputTokens: 0, spanSec: 0, compactions: 0, errors: 0, stallsOver90s: 0 });
    agg.agents++;
    if (state === "working") agg.working++;
    agg.turns += sess?.turns || 0;
    agg.usageCalls += sess?.usageCalls || 0;
    agg.inputTokens += sess?.inputTokens || 0;
    agg.outputTokens += sess?.outputTokens || 0;
    agg.spanSec = Math.max(agg.spanSec, sess?.spanSec || 0);
    agg.compactions += sess?.compactions || 0;
    agg.errors += sess?.errors || 0;
    if (stalledSec >= 90) agg.stallsOver90s++;
  }
  for (const agg of Object.values(byEndpoint)) {
    agg.tokensPerSec = agg.spanSec > 0 ? +(agg.outputTokens / agg.spanSec).toFixed(1) : null;
  }
  const snap = { ts: new Date().toISOString(), wsId, agentCount: agents.length, byEndpoint, agents };
  rotterdomTimeline.push(snap);
  writeFileSync(join(outDir, "rotterdom-quality.json"), JSON.stringify(rotterdomTimeline, null, 2));
  return snap;
}

function findRotterdomSessionFile(dataDir, tabId) {
  const direct = join(dataDir, "rotterdom", `session-${tabId}.jsonl`);
  if (existsSync(direct)) return direct;
  const roots = [
    join(dataDir, "rotterdom"),
    join(dataDir, "state/rotterdom"),
    join(dataDir, "storage/rotterdom"),
  ];
  for (const r of roots) {
    if (!existsSync(r)) continue;
    for (const ent of readdirSync(r)) {
      if (ent === `session-${tabId}.jsonl`) return join(r, ent);
    }
  }
  return null;
}

async function prepare500RowChatTab(ctx, page, wsId, typingTabId) {
  // Always spawn a dedicated temporary Churn500 tab so live Stroika team tabs are never closed!
  // Seed it with a real 500-turn Rotterdom transcript (preserving valid v3 header + profile).
  const sp = ctx.perfCli([
    "agent", "spawn", "rotterdom",
    "--workspace", wsId,
    "--cwd", STROIKA_CWD,
    "--model", STROIKA_MODEL,
    "--title", "Churn500",
    "--description", "500-row chat transcript for Phase 4 tab churn",
    "--json",
  ]);
  const parsed = JSON.parse(sp.stdout);
  const tabId = parsed?.result?.tab_id || parsed?.result?.id || parsed?.tab_id || parsed?.id;
  await activateTab(ctx, page, wsId, tabId);
  let sessionFile = null;
  for (let i = 0; i < 15; i++) {
    await sleep(400);
    sessionFile = findRotterdomSessionFile(ctx.dataDir, tabId);
    if (sessionFile) break;
  }
  closeTab(tabId);
  await sleep(900);

  let seededRows = 0;
  if (sessionFile && existsSync(sessionFile)) {
    const existing = readFileSync(sessionFile, "utf8");
    const existingTurns = (existing.match(/"t":"turn"/g) || []).length;
    const needed = Math.max(0, 500 - existingTurns);
    const lines = [];
    for (let i = 0; i < needed; i++) {
      const seq = existingTurns + i;
      const role = i % 2 === 0 ? "user" : "assistant";
      const content = role === "user"
        ? `Check Stroika quest subsystem step #${seq + 1}: inspect agent navigation state and report latency.`
        : `Step #${seq + 1} summary:\n- Verified actor pathing grid node \`N-${seq + 1}\` (0 leaks)\n- Frame budget \`${(8 + (seq % 7)).toFixed(1)} ms\`\n\`\`\`ts\nexport const tick_${seq + 1} = (x: number) => x + ${seq + 1};\n\`\`\``;
      lines.push(JSON.stringify({ t: "turn", turn: { role, content, sourceId: `row_${tabId}_${seq}`, rowSeq: seq } }));
    }
    if (lines.length) {
      const prefix = existing.endsWith("\n") ? "" : "\n";
      lines.push(JSON.stringify({ t: "state", run: 1, nextRow: existingTurns + needed }));
      appendFileSync(sessionFile, `${prefix}${lines.join("\n")}\n`, "utf8");
    }
    seededRows = existingTurns + needed;
  }
  return { tabId, sessionFile, seededRows };
}

function buildMarkdownSummary(summary) {
  const lines = [
    `# Domios Load Plan Report (${summary.runId})`,
    "",
    `- Target: DEV \`${summary.instance}\` (API ${summary.apiPort}, CDP ${summary.cdpPort})`,
    `- Build: \`${summary.health?.build || "unknown"}\` (\`${summary.health?.build_sha || "unknown"}\`)`,
    `- Phases run: \`${summary.phases.join(",")}\``,
    "",
    "## Checkpoints",
    "",
    "| Checkpoint | JS Heap (MiB) | Live DOM | Detached DOM | Listeners (doc) | MO / RO / IO | Iframes | WV2 Procs (R/G/B) | Renderer Priv (MiB) | GPU Priv (MiB) | Typing p50/p95 (ms) | 10s LT>50 / >100 / max | Commits | GPU fps |",
    "|---|---:|---:|---:|---:|---|---:|---|---:|---:|---|---|---:|---:|",
  ];
  for (const c of summary.checkpoints) {
    const o = c.observers;
    const obs = o ? `${o.mutation.activeInstances}/${o.resize.activeInstances}/${o.intersection.activeInstances}` : "n/a";
    const w = c.webview2;
    const wv = `${w.totalProcs} (${w.renderer.count}/${w.gpu.count}/${w.browser.count})`;
    const ty = c.typing?.ok ? `${c.typing.p50}/${c.typing.p95}` : "skip";
    const t = c.trace10s;
    lines.push(
      `| ${c.label} | ${c.jsHeapUsedMiB} | ${c.liveDomNodes} | ${c.detachedDomNodes} | ${c.jsEventListeners} (${c.documentListeners}) | ${obs} | ${c.iframes} | ${wv} | ${w.renderer.privMiB} | ${w.gpu.privMiB} | ${ty} | ${t.longTasksOver50ms}/${t.longTasksOver100ms}/${t.longestTaskMs}ms | ${t.reactCommits} | ${t.gpuPresentsPerSec} |`,
    );
  }
  if (summary.verdict) {
    const v = summary.verdict;
    lines.push(
      "",
      "## Leak Verdict & Pass Gates (`M5 - M0`)",
      "",
      `- **Renderer Private RAM delta (\`M5 - M0\`)**: \`${v.rendererPrivDeltaMiB} MiB\` (gate: <= +30 MiB) -> **${v.passRendererPriv ? "PASS" : "FAIL"}**`,
      `- **Extra WebView2 processes (\`M5 - M0\`)**: \`${v.wv2ProcsDelta}\` (renderer delta: \`${v.rendererProcsDelta}\`, gate: 0) -> **${v.passNoExtraWv2 ? "PASS" : "FAIL"}**`,
      `- **JS Heap delta (\`M5 - M0\`)**: \`${v.jsHeapDeltaMiB} MiB\``,
      `- **Detached DOM delta (\`M5 - M0\`)**: \`${v.detachedDomDelta}\``,
      `- **JSEventListeners delta (\`M5 - M0\`)**: \`${v.listenersDelta}\` (document delta: \`${v.docListenersDelta}\`)`,
      `- **Phase 3 window-churn slope**: \`${v.phase3PrivPerCycleMiB ?? "n/a"} MiB/cycle\`, \`${v.phase3ListenersPerCycle ?? "n/a"} listeners/cycle\``,
      `- **Phase 4 tab-churn slope**: \`${v.phase4PrivPerCycleMiB ?? "n/a"} MiB/cycle\`, \`${v.phase4ListenersPerCycle ?? "n/a"} listeners/cycle\``,
      `- **Peak typing p95 (Phase 1+2)**: \`${v.peakTypingP95Ms ?? "n/a"} ms\` (gate: <= 50 ms), max LT during typing: \`${v.maxTypingLongTaskMs ?? "n/a"} ms\` (gate: <= 100 ms)`,
      `- **Idle GPU presents/s (M5)**: \`${v.idleGpuFps ?? "n/a"} fps\``,
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const health = (await ctx.api("GET", "/api/health")).json;
  console.log(`=== DEV ${instance} health: build=${health.build} sha=${health.build_sha} ===`);
  const fixtures = ensurePerfFixtures(ctx.dataDir);
  console.log(`Fixtures ready: ${fixtures.images.length} images, glb=${existsSync(fixtures.glbPath)}, md=${existsSync(fixtures.mdPath)}`);

  const cpLogPath = join(outDir, "checkpoints.jsonl");
  if (!wantedPhases.has("0") && existsSync(cpLogPath)) {
    for (const line of readFileSync(cpLogPath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { checkpoints.push(JSON.parse(line)); } catch { /* skip */ }
    }
    console.log(`Loaded ${checkpoints.length} prior checkpoint(s) from ${cpLogPath}`);
  } else if (wantedPhases.has("0") && existsSync(cpLogPath)) {
    writeFileSync(cpLogPath, "", "utf8");
  }

  let { wsId, typingTabId } = wantedPhases.has("0")
    ? await resetPerfStateForPhase0()
    : await resolveExistingStroikaState();

  const page = await ensureInstrumentedPage(cdpPort, "?ws=");
  if (typingTabId) await activateTab(ctx, page, wsId, typingTabId);

  const recordM = async (label, opts = {}) => {
    if (typingTabId && !opts.keepActiveTab) await activateTab(ctx, page, wsId, typingTabId);
    const cp = await captureCheckpoint(ctx, page, label, { outDir, traceDurationMs, ...opts });
    checkpoints.push(cp);
    return cp;
  };

  // --- Phase 0: Baseline (2 min idle, 1 empty chat) -> M0 ---
  if (wantedPhases.has("0")) {
    console.log(`\n=== PHASE 0: Baseline (${phase0Sec}s idle, 1 empty chat in Stroika) ===`);
    await sleep(phase0Sec * 1000);
    await recordM("M0", { saveSnapshot: true, saveTrace: true, note: "Fresh perf baseline, 1 empty chat" });
  }

  // --- Phase 1: Live 5+ Rotterdom Qwen agents (blackstar + eight) streaming on Stroika -> M1 ---
  let orchTabId = null;
  if (wantedPhases.has("1")) {
    const existingTabs = await listWorkspaceTabs(wsId);
    const liveTeam = existingTabs.filter((t) => t.id !== typingTabId && t.agent_type === "rotterdom");
    console.log(`\n=== PHASE 1: Monitoring ongoing Stroika Qwen team (${liveTeam.length} agents across blackstar+eight, ${phase1Sec}s) ===`);
    if (liveTeam.length === 0 && !hasFlag("--skip-rotterdom-spawn")) {
      const sp = ctx.perfCli([
        "agent", "spawn", "rotterdom",
        "--role", "orchestrator",
        "--can-spawn",
        "--workspace", wsId,
        "--cwd", STROIKA_CWD,
        "--model", STROIKA_MODEL,
        "--title", "Stroika",
        "--description", "Stroika Domios Workspace App orchestrator (Qwen)",
        "--task", STROIKA_OWNER_GOAL,
        "--json",
      ]);
      const parsed = JSON.parse(sp.stdout);
      orchTabId = parsed?.result?.tab_id || parsed?.result?.id || parsed?.tab_id || parsed?.id;
      console.log(`PHASE1_STARTED wsId=${wsId} orchTabId=${orchTabId} typingTabId=${typingTabId}`);
    }
    const endAt = Date.now() + phase1Sec * 1000;
    let tick = 0;
    while (Date.now() < endAt) {
      await sleep(Math.min(30000, Math.max(1000, endAt - Date.now())));
      tick++;
      const tabs = await listWorkspaceTabs(wsId);
      const qSnap = sampleRotterdomQuality(wsId, typingTabId, tabs);
      await activateTab(ctx, page, wsId, typingTabId);
      const tRes = await measureTyping(page);
      phase1TypingSamples.push({ tick, ts: new Date().toISOString(), agentCount: qSnap.agentCount, byEndpoint: qSnap.byEndpoint, typing: tRes });
      const epStr = Object.entries(qSnap.byEndpoint)
        .map(([k, v]) => `${k}:${v.working}/${v.agents}w,${v.turns}t,${v.tokensPerSec ?? "?"}tok/s,cmp=${v.compactions},err=${v.errors}`)
        .join(" ");
      console.log(`[P1 t=${tick * 30}s] agents=${qSnap.agentCount} [${epStr}] typing=${tRes.ok ? `p50=${tRes.p50}/p95=${tRes.p95}/max=${tRes.max}ms LT100=${tRes.longTasksOver100ms}` : "err"}`);
    }
    await recordM("M1", { saveSnapshot: true, saveTrace: true, note: "End of Phase 1 (5 Rotterdom Qwen agents across blackstar+eight streaming)" });
  }

  // --- Phase 2: Real-content Apps while Qwen chats stream -> M2a..M2e ---
  const appState = {};
  let canvasBoardId = null;
  if (wantedPhases.has("2")) {
    console.log("\n=== PHASE 2: Apps with REAL content while Qwen chats stream ===");

    // 2a. Video Studio (copied domios-city-ep01-r11h-promo-124)
    console.log("--- 2a. Video Studio ---");
    appState["video-studio"] = await launchVideoStudio(ctx, wsId);
    const vsEx = await exerciseVideoStudio(page, appState["video-studio"], { playSec: videoPlaySec, scrubs: 20 });
    console.log("VS exercise:", JSON.stringify(vsEx));
    await recordM("M2a_video", { note: `Video Studio real project (${appState["video-studio"].clips} clips)` });

    // 2b. Audio Studio (real solar-drift project)
    console.log("--- 2b. Audio Studio ---");
    appState["audio-studio"] = await launchAudioStudio(ctx, wsId);
    const ausEx = await exerciseAudioStudio(ctx, page, appState["audio-studio"], { playSec: audioPlaySec });
    console.log("AUS exercise:", JSON.stringify(ausEx));
    await recordM("M2b_audio", { note: `Audio Studio solar-drift (${ausEx.actionDetail})` });

    // 2c. Canvas (30 images + 5 HTML + 1 doc + 1 .glb)
    console.log("--- 2c. Canvas ---");
    appState.canvas = await ensureRichCanvasBoard(ctx, fixtures);
    canvasBoardId = appState.canvas.boardId;
    const cvEx = await exerciseCanvas(page, appState.canvas.appId, { gestures: 20 });
    console.log("Canvas:", JSON.stringify({ ...appState.canvas, exercise: cvEx }));
    await recordM("M2c_canvas", { note: `Canvas (${appState.canvas.imagesAdded} imgs, ${appState.canvas.htmlAdded} html, glb=${appState.canvas.glbAdded})` });

    // 2d. Browser (4 heavy real pages)
    console.log("--- 2d. Browser ---");
    appState.browser = await launchBrowserHeavy(ctx, { visitAll: true, ownerTabId: typingTabId });
    console.log("Browser visited:", JSON.stringify(appState.browser.visited));
    await recordM("M2d_browser", { note: `Browser (${appState.browser.visited.filter((v) => v.ok).length}/4 heavy pages)` });

    // 2e. Tear 3 apps into separate OS windows + open live-transcript if available -> M2e
    console.log("--- 2e. Separate OS windows + Live Transcript ---");
    const lt = await ctx.api("POST", "/api/apps/launch", { slug: "live-transcript", scope: { kind: "general" }, workspace_id: wsId });
    if (lt.ok && lt.json?.app_id) appState["live-transcript"] = { appId: lt.json.app_id, slug: "live-transcript", title: "Live Transcript" };
    const detachedIds = [];
    for (const [idx, key] of ["canvas", "video-studio", "audio-studio"].entries()) {
      const a = appState[key];
      if (!a?.appId) continue;
      await dockAndFocus(ctx, a.appId, "right");
      const popped = await popOutToOsWindow(ctx, page, a.appId);
      if (popped.ok) {
        await moveAndDockBackOsWindow(ctx, page, a, wsId, { dx: 80 + idx * 90, dy: 60 + idx * 50, dockBack: false });
        detachedIds.push(a.appId);
      }
      console.log(`Popped ${key}:`, JSON.stringify(popped));
    }
    const tabsNow = await listWorkspaceTabs(wsId);
    sampleRotterdomQuality(wsId, typingTabId, tabsNow);
    await recordM("M2e_all_os_windows", {
      saveSnapshot: true,
      saveTrace: true,
      note: `All apps open + ${detachedIds.length} detached OS windows while Qwen chats stream`,
    });

    // Optional 30-minute steady-state plateau soak right here (Phase 1+2 steady state!)
    if (soakMinutes > 0) {
      console.log(`\n=== STEADY-STATE SOAK (${soakMinutes} minutes, sampling every 5m) ===`);
      const intervals = Math.max(1, Math.round(soakMinutes / 5));
      for (let i = 1; i <= intervals; i++) {
        await sleep(5 * 60 * 1000);
        const min = i * 5;
        sampleRotterdomQuality(wsId, typingTabId, await listWorkspaceTabs(wsId));
        await recordM(`S${min}m`, {
          saveSnapshot: min === 15 || min === soakMinutes,
          saveTrace: min === soakMinutes,
          note: `Steady-state soak t+${min}m`,
        });
      }
    }

    // Re-dock detached OS windows before Phase 3
    for (const id of detachedIds) {
      await dockBackFromOsWindow(ctx, id);
    }
  }

  // --- Phase 3: Window churn (10 cycles over every app) ---
  if (wantedPhases.has("3")) {
    console.log(`\n=== PHASE 3: Window churn (${windowCycles} cycles) ===`);
    if (!canvasBoardId) {
      appState.canvas = await ensureRichCanvasBoard(ctx, fixtures);
      canvasBoardId = appState.canvas.boardId;
    }
    for (let c = 1; c <= windowCycles; c++) {
      const cycleRes = await runOneWindowChurnCycle(ctx, page, appState, c, wsId, canvasBoardId, typingTabId);
      const targets = await ctx.listCdpTargets();
      phase3Audit.push({ cycle: c, ts: new Date().toISOString(), ops: cycleRes, cdpPages: targets.filter((t) => t.type === "page").length });
      console.log(`[P3 cycle ${c}/${windowCycles}] ${cycleRes.map((r) => `${r.app}:pop=${r.popped}/mv=${r.moved}/dk=${r.redocked}/fl=${r.floated}`).join(" | ")}`);
      if (c % 2 === 0 || c === windowCycles) {
        await recordM(`M3_c${c}`, { note: `Phase 3 window churn cycle ${c}` });
      }
    }
  }

  // --- Phase 4: Tab churn (50 open/close cycles of 500-row chat tab + 100 switches across 6 chats) ---
  if (wantedPhases.has("4")) {
    console.log(`\n=== PHASE 4: Tab churn (${tabCycles} cycles of 500-row chat + 100 tab switches) ===`);
    const seeded = await prepare500RowChatTab(ctx, page, wsId, typingTabId);
    console.log("Seeded 500-row churn tab:", JSON.stringify(seeded));
    let switchPool = (await listWorkspaceTabs(wsId)).map((t) => t.id);
    while (switchPool.length < 6) {
      const sp = ctx.perfCli([
        "agent", "spawn", "rotterdom",
        "--workspace", wsId,
        "--cwd", STROIKA_CWD,
        "--model", STROIKA_MODEL,
        "--title", `ChatPad${switchPool.length + 1}`,
        "--description", "Phase 4 tab-switch pool chat",
        "--json",
      ]);
      const p = JSON.parse(sp.stdout);
      const id = p?.result?.tab_id || p?.result?.id || p?.tab_id || p?.id;
      if (id) switchPool.push(id);
      else break;
    }

    let switchesDone = 0;
    for (let c = 1; c <= tabCycles; c++) {
      // Reopen 500-row chat tab from closed-tab ring (preserves session_id with 500 real turns)
      let reopenedId = null;
      try {
        const res = await ctx.api("POST", `/api/workspaces/${wsId}/reopen-closed`, { index: 0 });
        reopenedId = res.json?.tab_id || null;
      } catch { /* fallback below */ }
      if (!reopenedId) {
        const sp = ctx.perfCli([
          "agent", "spawn", "rotterdom",
          "--workspace", wsId, "--cwd", STROIKA_CWD, "--model", STROIKA_MODEL,
          "--title", `ChurnFallback${c}`, "--description", "Fallback churn tab", "--json",
        ], { allowFail: true });
        try {
          const p = JSON.parse(sp.stdout);
          reopenedId = p?.result?.tab_id || p?.result?.id || p?.tab_id || p?.id || null;
        } catch { /* ignore */ }
      }
      let renderedRows = 0;
      let renderedTextLen = 0;
      if (reopenedId) {
        await activateTab(ctx, page, wsId, reopenedId);
        await sleep(600);
        const rInfo = await page.evaluate(`(() => {
          const pane = document.querySelector('[data-testid="tab-session-chat"][data-tab-id="${reopenedId}"]');
          return {
            rows: pane ? pane.querySelectorAll('[data-message-id]').length : 0,
            len: pane ? (pane.textContent || '').length : 0,
          };
        })()`).catch(() => ({ rows: 0, len: 0 }));
        renderedRows = rInfo.rows;
        renderedTextLen = rInfo.len;
        closeTab(reopenedId);
        await sleep(350);
      }
      // 2 tab switches per cycle across the 6 chats = 100 switches total over 50 cycles
      for (let s = 0; s < 2 && switchPool.length > 0; s++) {
        const targetId = switchPool[(switchesDone++) % switchPool.length];
        await activateTab(ctx, page, wsId, targetId);
        await sleep(120);
      }
      phase4Audit.push({ cycle: c, reopenedId, renderedRows, renderedTextLen, switchesDone });
      if (c % 10 === 0 || c === tabCycles) {
        console.log(`[P4 cycle ${c}/${tabCycles}] renderedRows=${renderedRows} textLen=${renderedTextLen} switches=${switchesDone}`);
        await recordM(`M4_c${c}`, { note: `Phase 4 tab churn cycle ${c} (500-row chat, ${switchesDone} switches)` });
      }
    }
  }

  // --- Phase 5: Cool-down (5 min idle; close ONLY benchmark apps/churn tabs, keep ongoing Stroika team + app alive!) ---
  if (wantedPhases.has("5")) {
    console.log(`\n=== PHASE 5: Cool-down (${phase5Sec}s, closing benchmark apps while keeping ongoing Stroika team + app alive) ===`);
    sampleRotterdomQuality(wsId, typingTabId, await listWorkspaceTabs(wsId));
    await closeAllApps(ctx, { preserveProtected: true });
    const tabs = await listWorkspaceTabs(wsId);
    for (const t of tabs) {
      if (t.id === typingTabId || STROIKA_TEAM_TITLES.has(t.title || "")) continue;
      closeTab(t.id);
    }
    await sleep(1000);
    const remainingTabs = await listWorkspaceTabs(wsId);
    console.log(`[P5] Remaining tabs in Stroika (preserved team + Typing): ${remainingTabs.length} (${remainingTabs.map((t) => `${t.title}:${t.id}`).join(", ")})`);
    if (typingTabId) await activateTab(ctx, page, wsId, typingTabId);
    const step = 60;
    for (let elapsed = 0; elapsed < phase5Sec; elapsed += step) {
      const wait = Math.min(step, phase5Sec - elapsed);
      await sleep(wait * 1000);
      sampleRotterdomQuality(wsId, typingTabId, await listWorkspaceTabs(wsId));
      console.log(`[P5 cool-down] ${elapsed + wait}/${phase5Sec}s elapsed...`);
    }
    await recordM("M5", { saveSnapshot: true, saveTrace: true, note: "Cool-down M5 (benchmark apps closed; same Stroika team + app running as M0)" });
  }

  // Compute leak verdict and slopes
  const byLabel = (l) => checkpoints.find((c) => c.label === l);
  const m0 = byLabel("M0");
  const m5 = byLabel("M5");
  const p3Points = checkpoints.filter((c) => c.label.startsWith("M3_c"));
  const p4Points = checkpoints.filter((c) => c.label.startsWith("M4_c"));
  const slope = (arr, fieldFn, cycleStep) => {
    if (arr.length < 2) return null;
    const first = fieldFn(arr[0]);
    const last = fieldFn(arr.at(-1));
    const spanCycles = (arr.length - 1) * cycleStep;
    return spanCycles > 0 ? +((last - first) / spanCycles).toFixed(3) : null;
  };
  const typingCandidates = [
    ...checkpoints.filter((c) => c.label.startsWith("M1") || c.label.startsWith("M2")).map((c) => c.typing).filter((t) => t?.ok),
    ...phase1TypingSamples.map((s) => s.typing).filter((t) => t?.ok),
  ];

  const verdict = m0 && m5 ? {
    rendererPrivDeltaMiB: +(m5.webview2.renderer.privMiB - m0.webview2.renderer.privMiB).toFixed(1),
    passRendererPriv: (m5.webview2.renderer.privMiB - m0.webview2.renderer.privMiB) <= 30,
    wv2ProcsDelta: m5.webview2.totalProcs - m0.webview2.totalProcs,
    rendererProcsDelta: m5.webview2.renderer.count - m0.webview2.renderer.count,
    passNoExtraWv2: m5.webview2.totalProcs <= m0.webview2.totalProcs && m5.webview2.renderer.count <= m0.webview2.renderer.count,
    jsHeapDeltaMiB: +(m5.jsHeapUsedMiB - m0.jsHeapUsedMiB).toFixed(2),
    detachedDomDelta: m5.detachedDomNodes - m0.detachedDomNodes,
    listenersDelta: m5.jsEventListeners - m0.jsEventListeners,
    docListenersDelta: m5.documentListeners - m0.documentListeners,
    phase3PrivPerCycleMiB: slope(p3Points, (c) => c.webview2.renderer.privMiB, 2),
    phase3ListenersPerCycle: slope(p3Points, (c) => c.jsEventListeners, 2),
    phase4PrivPerCycleMiB: slope(p4Points, (c) => c.webview2.renderer.privMiB, 10),
    phase4ListenersPerCycle: slope(p4Points, (c) => c.jsEventListeners, 10),
    peakTypingP95Ms: typingCandidates.length ? Math.max(...typingCandidates.map((t) => t.p95)) : null,
    maxTypingLongTaskMs: typingCandidates.length ? Math.max(...typingCandidates.map((t) => t.longestTaskMs || 0)) : null,
    idleGpuFps: m5.trace10s?.gpuPresentsPerSec ?? null,
  } : null;

  const summary = {
    runId: new Date().toISOString(),
    instance,
    apiPort,
    cdpPort,
    health,
    phases: [...wantedPhases],
    checkpoints,
    phase1TypingSamples,
    phase3Audit,
    phase4Audit,
    verdict,
  };
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  const md = buildMarkdownSummary(summary);
  writeFileSync(join(outDir, "summary.md"), md);
  console.log(`\n${md}`);
  page.close();
}

main().catch((err) => {
  console.error("LOAD DRIVER FAILED:", err);
  process.exit(1);
});

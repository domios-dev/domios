import assert from "node:assert/strict";
import test from "node:test";
import {
  computeReservedEmbedHeight,
  resetEmbedParamValidationCache,
  resolveEmbedHeightBounds,
  sanitizeEmbedSnapshot,
  validateEmbedParams,
  validateEmbedParamsMemoized,
  type AppEmbedSpec,
} from "./chatEmbedParams";
import { createChatEmbedManager, DEFAULT_MAX_LIVE_EMBEDS } from "./chatEmbedManager";
import {
  formatHumanEmbedSummary,
  resolveEmbedHeaderStatus,
  resolveEmbedPlaceholderContent,
} from "./chatEmbedPresentation";
import { createEmbedActionController, type EmbedOpenAppRequest } from "./chatEmbedActionModel";
import {
  buildChatEmbedUrl,
  embedBoardId,
  resolveChatEmbed,
  type EmbedAppsCatalogSnapshot,
} from "./chatEmbedResolver";

const CANVAS_BOARD_VIEW: AppEmbedSpec = {
  id: "board",
  title: "Board preview",
  route: "/embed/board",
  params: {
    type: "object",
    required: ["boardId"],
    properties: {
      boardId: { type: "string", minLength: 1, maxLength: 128 },
      view: { type: "string", minLength: 1, maxLength: 80 },
    },
    additionalProperties: false,
  },
  height: { min: 180, max: 480, default: 320 },
  open_object: "boardId",
};

const FIXTURE_SPARKLINE_VIEW: AppEmbedSpec = {
  id: "sparkline",
  title: "Latency sparkline",
  route: "/embed/sparkline",
  live: true,
  throttle_ms: 500,
  params: {
    type: "object",
    required: ["series"],
    properties: {
      series: { type: "string", minLength: 1 },
      window: { type: "string", enum: ["1h", "24h", "7d"] },
      points: { type: "integer", minimum: 10, maximum: 500 },
    },
    additionalProperties: false,
  },
  height: { min: 120, max: 300, default: 180 },
  open_object: "series",
};

test("chatEmbedParams validates bounded schemas, clamps heights, memoizes per block, and sanitizes snapshots", () => {
  assert.deepEqual(validateEmbedParams(CANVAS_BOARD_VIEW.params, { boardId: "brd_1", view: "hero" }), {
    ok: true,
    errors: [],
  });

  const missing = validateEmbedParams(CANVAS_BOARD_VIEW.params, {});
  assert.equal(missing.ok, false);
  assert.ok(missing.errors[0]?.includes("boardId"));

  const badEnum = validateEmbedParams(FIXTURE_SPARKLINE_VIEW.params, {
    series: "p95",
    window: "30d",
    points: 3.5,
    extra: true,
  });
  assert.equal(badEnum.ok, false);
  assert.ok(badEnum.errors.some((e) => e.includes("window")));
  assert.ok(badEnum.errors.some((e) => e.includes("points")));
  assert.ok(badEnum.errors.some((e) => e.includes("extra")));

  const bounds = resolveEmbedHeightBounds({ min: 140, max: 360, default: 240 });
  assert.equal(computeReservedEmbedHeight(bounds, null, null), 240);
  assert.equal(computeReservedEmbedHeight(bounds, 500, null), 360);
  assert.equal(computeReservedEmbedHeight(bounds, 50, null), 140);
  assert.equal(computeReservedEmbedHeight(bounds, 180, 290), 290);

  // Memoization: schema validation runs once per (segment id + raw attr string, schema).
  resetEmbedParamValidationCache();
  let getterReads = 0;
  const schema: Record<string, unknown> = {
    type: "object",
    required: ["boardId"],
    properties: { boardId: { type: "string", minLength: 1 } },
    additionalProperties: false,
  };
  const params: Record<string, unknown> = {};
  Object.defineProperty(params, "boardId", {
    enumerable: true,
    get() {
      getterReads += 1;
      return "board-1";
    },
  });
  const cacheKey = 'msg-1:ds:0\0<ds-app app="canvas" view="board" params=\'{"boardId":"board-1"}\' />';
  const first = validateEmbedParamsMemoized(cacheKey, schema, params);
  const second = validateEmbedParamsMemoized(cacheKey, schema, params);
  assert.equal(first.ok, true);
  assert.equal(second, first);
  assert.equal(getterReads, 1);

  // Snapshot sanitization: allows same-origin images, blocks cross-origin and SVG data URIs.
  const ok = sanitizeEmbedSnapshot(
    { status: "Stage 2 · 48%", progress: 48.24, thumbnailUrl: "/apps/app_1/api/thumb.jpg" },
    "http://127.0.0.1:41234",
    1000,
  );
  assert.deepEqual(ok, {
    status: "Stage 2 · 48%",
    progress: 48.2,
    thumbnailUrl: "http://127.0.0.1:41234/apps/app_1/api/thumb.jpg",
    updatedAt: 1000,
  });

  const badThumb = sanitizeEmbedSnapshot(
    { status: "Tick", thumbnailUrl: "https://evil.example/pixel.png" },
    "http://127.0.0.1:41234",
    1000,
  );
  assert.equal(badThumb?.thumbnailUrl, undefined);

  const svgData = sanitizeEmbedSnapshot(
    { status: "Tick", thumbnailUrl: "data:image/svg+xml,<svg/>" },
    "http://127.0.0.1:41234",
    1000,
  );
  assert.equal(svgData?.thumbnailUrl, undefined);
});

test("resolveEmbedHeaderStatus omits Active/Idle slot states and shows status only when loading or owner action is needed", () => {
  const base = {
    hasHost: true,
    resolvedStatus: "ready" as const,
    readOnly: false,
    canLaunch: true,
    isLive: true,
    bridgeReady: true,
    evictionReason: null,
  };

  // Live & ready: no status badge at all (no Active/Live).
  assert.equal(resolveEmbedHeaderStatus(base), null);

  // Live & still booting iframe: brief Loading… status.
  assert.deepEqual(resolveEmbedHeaderStatus({ ...base, bridgeReady: false }), {
    tone: "muted",
    label: "Loading…",
  });

  // Catalog loading: Loading…
  assert.deepEqual(resolveEmbedHeaderStatus({ ...base, resolvedStatus: "loading", isLive: false }), {
    tone: "muted",
    label: "Loading…",
  });

  // Placeholder states (cap overflow, offscreen, scrolling, background tab): never Idle/Snapshot.
  for (const evictionReason of ["cap_lru", "offscreen", "scrolling", "background_tab", null] as const) {
    assert.equal(
      resolveEmbedHeaderStatus({ ...base, isLive: false, bridgeReady: false, evictionReason }),
      null,
      `evictionReason=${String(evictionReason)} must not show a header badge`,
    );
  }

  // Ready timeout: Couldn't load · Retry.
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, isLive: false, bridgeReady: false, evictionReason: "ready_timeout" }),
    { tone: "warn", label: "Couldn't load", action: { kind: "retry", label: "Retry" } },
  );

  // Stopped app: App stopped · Launch when interactive, App stopped when read-only.
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, resolvedStatus: "stopped", isLive: false, bridgeReady: false }),
    { tone: "muted", label: "App stopped", action: { kind: "launch", label: "Launch" } },
  );
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, resolvedStatus: "stopped", readOnly: true, isLive: false, bridgeReady: false }),
    { tone: "muted", label: "App stopped" },
  );

  // Error states needing owner attention.
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, resolvedStatus: "backend_unavailable", isLive: false }),
    { tone: "warn", label: "Couldn't load" },
  );
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, resolvedStatus: "unknown_view", isLive: false }),
    { tone: "warn", label: "Couldn't load" },
  );
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, resolvedStatus: "invalid_params", isLive: false }),
    { tone: "warn", label: "Couldn't load" },
  );
  assert.deepEqual(
    resolveEmbedHeaderStatus({ ...base, resolvedStatus: "not_installed", isLive: false }),
    { tone: "muted", label: "Not installed" },
  );

  // Standalone preview without host: no badge.
  assert.equal(resolveEmbedHeaderStatus({ ...base, hasHost: false }), null);
});

test("formatHumanEmbedSummary and resolveEmbedPlaceholderContent never leak raw params and prefer frozen snapshots", () => {
  // Real Video Studio params: extracts clean human label "Shot S05", strips raw slugs & jobId.
  assert.equal(
    formatHumanEmbedSummary({ project: "domios-demo", jobId: "gen_s05", shotId: "S05" }),
    "Shot S05",
  );
  assert.equal(
    formatHumanEmbedSummary({ project: "domios-demo", shotId: "S01", takes: ["t1", "t2"] }),
    "Shot S01",
  );

  // Human display strings like "Night Skyline" render cleanly.
  assert.equal(
    formatHumanEmbedSummary({ title: "Night Skyline" }),
    "Night Skyline",
  );
  assert.equal(
    formatHumanEmbedSummary({ project: "Night Skyline", shotId: "S05" }),
    "Night Skyline · Shot S05",
  );

  // Opaque IDs / slugs / technical keys fall back to omitting (never "key: value").
  assert.equal(formatHumanEmbedSummary({ boardId: "brd_42" }), "");
  assert.equal(formatHumanEmbedSummary({ project: "domios-demo", jobId: "gen_s05" }), "");
  assert.equal(formatHumanEmbedSummary({ project: "domios-demo", ids: ["S01", "S03"] }), "");
  assert.equal(formatHumanEmbedSummary({ project: "domios-demo", startSec: 0, endSec: 18 }), "");
  assert.equal(formatHumanEmbedSummary({ series: "p95", window: "1h" }), "");

  // Manifest-supplied display summary (template or static) and schema property title take precedence.
  assert.equal(
    formatHumanEmbedSummary(
      { project: "domios-demo", shotId: "S05" },
      { summary: "Shot {shotId} · Night Skyline" },
    ),
    "Shot S05 · Night Skyline",
  );
  // Incomplete manifest template falls back safely without leaking raw "{missing}".
  assert.equal(
    formatHumanEmbedSummary(
      { shotId: "S05" },
      { summary: "Project {projectTitle} · {shotId}" },
    ),
    "Shot S05",
  );
  assert.equal(
    formatHumanEmbedSummary(
      { scene: "S02" },
      { params: { type: "object", properties: { scene: { type: "string", title: "Scene" } } } },
    ),
    "Scene S02",
  );

  // Placeholder content decision: calm card without snapshot, quiet "Show" only when capped.
  const calmOverflow = resolveEmbedPlaceholderContent({
    viewTitle: "Render progress",
    snapshot: null,
    humanSummary: "Shot S05",
    capped: true,
  });
  assert.deepEqual(calmOverflow, {
    mode: "calm",
    title: "Render progress",
    status: null,
    summary: "Shot S05",
    progress: null,
    thumbnailUrl: null,
    showActionLabel: "Show",
  });

  // Opaque-only params omit summary cleanly (no raw params, no internal copy).
  const calmOmitted = resolveEmbedPlaceholderContent({
    viewTitle: "Shots",
    snapshot: null,
    humanSummary: "",
    capped: false,
  });
  assert.deepEqual(calmOmitted, {
    mode: "calm",
    title: "Shots",
    status: null,
    summary: null,
    progress: null,
    thumbnailUrl: null,
    showActionLabel: null,
  });

  // Frozen snapshot from embedState takes precedence over calm fallback.
  const frozen = resolveEmbedPlaceholderContent({
    viewTitle: "Render progress",
    snapshot: {
      status: "Rendering · 64%",
      summary: "Night Skyline · ~1m left",
      progress: 64,
      thumbnailUrl: "http://127.0.0.1:49000/apps/app_1/thumb.jpg",
      updatedAt: 1000,
    },
    humanSummary: "Shot S05",
    capped: true,
  });
  assert.deepEqual(frozen, {
    mode: "snapshot",
    title: "Render progress",
    status: "Rendering · 64%",
    summary: "Night Skyline · ~1m left",
    progress: 64,
    thumbnailUrl: "http://127.0.0.1:49000/apps/app_1/thumb.jpg",
    showActionLabel: "Show",
  });
});

test("chatEmbedManager enforces default global cap=6 across tabs, LRU unload, and 0px height delta on reload", () => {
  assert.equal(DEFAULT_MAX_LIVE_EMBEDS, 6);
  const manager = createChatEmbedManager();
  const bounds = resolveEmbedHeightBounds({ min: 160, max: 400, default: 240 });

  manager.setTabActive("tab-a", true);
  manager.setTabActive("tab-b", true);

  // 3-4 (up to 6) stacked embeds are all live simultaneously; the 7th overflows with cap_lru.
  for (let i = 1; i <= 7; i += 1) {
    manager.register({ slotKey: `tab-a:e${i}`, tabId: "tab-a", bounds });
    manager.setVisible(`tab-a:e${i}`, true);
  }

  assert.equal(manager.getStats().liveCount, 6);
  assert.equal(manager.getSlot("tab-a:e4")?.lifecycle, "live");
  assert.equal(manager.getSlot("tab-a:e6")?.lifecycle, "live");
  assert.equal(manager.getSlot("tab-a:e7")?.lifecycle, "placeholder");
  assert.equal(manager.getSlot("tab-a:e7")?.evictionReason, "cap_lru");

  // One-time initial resize locks and remembers height; subsequent resizes are ignored.
  assert.equal(manager.acceptResize("tab-a:e1", 310), true);
  assert.equal(manager.getSlot("tab-a:e1")?.reservedHeightPx, 310);
  assert.equal(manager.acceptResize("tab-a:e1", 380), false);
  assert.equal(manager.getSlot("tab-a:e1")?.reservedHeightPx, 310);

  // Explicit Show click on capped e7 promotes it and LRU-evicts oldest (e1).
  manager.requestLoad("tab-a:e7");
  assert.equal(manager.getStats().liveCount, 6);
  assert.equal(manager.getSlot("tab-a:e7")?.lifecycle, "live");
  assert.equal(manager.getSlot("tab-a:e1")?.lifecycle, "placeholder");
  assert.equal(manager.getSlot("tab-a:e1")?.evictionReason, "cap_lru");
  assert.equal(manager.getSlot("tab-a:e1")?.reservedHeightPx, 310);

  // Switching away from tab-a immediately unloads all tab-a iframes.
  manager.setTabActive("tab-a", false);
  assert.equal(manager.getStats().liveCount, 0);
  assert.equal(manager.getSlot("tab-a:e7")?.evictionReason, "background_tab");

  // Tab-b uses freed global budget.
  manager.register({ slotKey: "tab-b:b1", tabId: "tab-b", bounds });
  manager.setVisible("tab-b:b1", true);
  assert.equal(manager.getStats().liveCount, 1);

  // Returning to tab-a reloads e1 at exact remembered 310px height (0px jump).
  manager.setTabActive("tab-b", false);
  manager.setTabActive("tab-a", true);
  for (let i = 2; i <= 7; i += 1) {
    manager.setVisible(`tab-a:e${i}`, false);
  }
  manager.setVisible("tab-a:e1", true);
  assert.equal(manager.getSlot("tab-a:e1")?.lifecycle, "live");
  assert.equal(manager.getSlot("tab-a:e1")?.reservedHeightPx, 310);
});

test("chatEmbedManager mounts nothing during active scroll (no timers) and mounts on scroll-idle", () => {
  const manager = createChatEmbedManager({ maxLive: 3 });
  const bounds = resolveEmbedHeightBounds({ min: 140, max: 320, default: 200 });

  manager.setTabActive("tab-scroll", true);
  manager.setTabScrolling("tab-scroll", true);

  for (let i = 0; i < 12; i += 1) {
    manager.register({ slotKey: `tab-scroll:m${i}`, tabId: "tab-scroll", bounds });
    manager.setVisible(`tab-scroll:m${i}`, true);
    if (i >= 2) manager.setVisible(`tab-scroll:m${i - 2}`, false);
  }
  assert.equal(manager.getStats().mountCount, 0);
  assert.equal(manager.getStats().liveCount, 0);

  manager.setTabScrolling("tab-scroll", false);
  assert.equal(manager.getStats().liveCount, 2);
  assert.equal(manager.getSlot("tab-scroll:m10")?.lifecycle, "live");
  assert.equal(manager.getSlot("tab-scroll:m11")?.lifecycle, "live");
});

test("chatEmbedManager throttles 10 ticking live-progress embeds, freezes offscreen, and bounds remembered heights", () => {
  let clock = 10_000;
  const manager = createChatEmbedManager({ maxLive: 3, maxRememberedHeights: 16, now: () => clock });
  const bounds = resolveEmbedHeightBounds({ min: 140, max: 280, default: 180 });
  const origin = "http://127.0.0.1:45100";

  manager.setTabActive("tab-live", true);
  for (let i = 0; i < 10; i += 1) {
    manager.register({ slotKey: `tab-live:job-${i}`, tabId: "tab-live", bounds, live: true, throttleMs: 500 });
  }
  manager.setVisible("tab-live:job-0", true);
  manager.setVisible("tab-live:job-1", true);
  manager.setVisible("tab-live:job-2", true);
  assert.equal(manager.getStats().liveCount, 3);

  for (let tick = 0; tick < 24; tick += 1) {
    for (let i = 0; i < 10; i += 1) {
      manager.publishSnapshot(`tab-live:job-${i}`, { status: `Job ${i} · ${tick * 4}%`, progress: tick * 4 }, origin);
    }
    clock += 50;
  }

  const stats = manager.getStats();
  assert.ok(stats.acceptedSnapshotCount <= 9);
  assert.ok(stats.throttledSnapshotCount > 50);
  assert.equal(stats.droppedOffscreenSnapshotCount, 7 * 24);
  assert.equal(manager.getSlot("tab-live:job-0")?.reservedHeightPx, 180);

  const lastStatus = manager.getSlot("tab-live:job-0")?.snapshot?.status;
  manager.setVisible("tab-live:job-0", false);
  assert.equal(manager.getSlot("tab-live:job-0")?.lifecycle, "placeholder");
  assert.equal(manager.getSlot("tab-live:job-0")?.frozen, true);
  assert.equal(manager.getSlot("tab-live:job-0")?.snapshot?.status, lastStatus);
  assert.equal(manager.getSlot("tab-live:job-0")?.reservedHeightPx, 180);

  clock += 1000;
  assert.equal(
    manager.publishSnapshot("tab-live:job-0", { status: "Should be frozen", progress: 99 }, origin),
    "frozen_offscreen",
  );
  assert.equal(manager.getSlot("tab-live:job-0")?.snapshot?.status, lastStatus);

  // Bounded remembered height cache.
  for (let i = 0; i < 30; i += 1) {
    const key = `t:slot-${i}`;
    manager.register({ slotKey: key, tabId: "t", bounds });
    manager.setVisible(key, true);
    manager.acceptResize(key, 200 + (i % 40));
    manager.setVisible(key, false);
    manager.unregister(key);
  }
  assert.ok(manager.getStats().rememberedHeightCount <= 16);
});

test("chatEmbedManager tears down on ready() timeout, frees live slot, never auto-retries, and supports manual Retry", () => {
  const manager = createChatEmbedManager({ maxLive: 2 });
  const bounds = resolveEmbedHeightBounds({ min: 140, max: 320, default: 200 });
  manager.setTabActive("t1", true);

  manager.register({ slotKey: "t1:hung", tabId: "t1", bounds });
  manager.register({ slotKey: "t1:healthy", tabId: "t1", bounds });
  manager.register({ slotKey: "t1:waiting", tabId: "t1", bounds });
  manager.setVisible("t1:hung", true);
  manager.setVisible("t1:healthy", true);
  manager.setVisible("t1:waiting", true);

  assert.equal(manager.getSlot("t1:hung")?.lifecycle, "live");
  assert.equal(manager.getSlot("t1:healthy")?.lifecycle, "live");
  assert.equal(manager.getSlot("t1:waiting")?.lifecycle, "placeholder");

  manager.markReady("t1:healthy");
  assert.equal(manager.markReadyTimeout("t1:healthy"), false);
  assert.equal(manager.markReadyTimeout("t1:hung"), true);

  assert.equal(manager.getSlot("t1:hung")?.lifecycle, "placeholder");
  assert.equal(manager.getSlot("t1:hung")?.evictionReason, "ready_timeout");
  assert.equal(manager.getSlot("t1:waiting")?.lifecycle, "live");
  assert.equal(manager.getStats().readyTimeoutCount, 1);

  // Scroll/focus changes never auto-retry a timed-out embed.
  manager.setVisible("t1:waiting", false);
  manager.setVisible("t1:hung", false);
  manager.setVisible("t1:hung", true);
  manager.setTabActive("t1", false);
  manager.setTabActive("t1", true);
  assert.equal(manager.getSlot("t1:hung")?.lifecycle, "placeholder");
  assert.equal(manager.getSlot("t1:hung")?.evictionReason, "ready_timeout");

  // Explicit user Retry reloads once.
  manager.retryLoad("t1:hung");
  assert.equal(manager.getSlot("t1:hung")?.lifecycle, "live");
  assert.equal(manager.getSlot("t1:hung")?.evictionReason, null);
});

test("chatEmbedActionModel enforces one-in-flight guard (no timers), gesture gate, and read-only authority", async () => {
  let resolveSend!: () => void;
  let sendCalls = 0;
  let immediateResolve = false;
  const sendTrackedMessage = async (_text: string) => {
    sendCalls += 1;
    if (immediateResolve) return;
    await new Promise<void>((resolve) => { resolveSend = resolve; });
  };
  const openCalls: EmbedOpenAppRequest[] = [];
  const openAppLink = async (req: EmbedOpenAppRequest) => {
    openCalls.push(req);
    return { ok: true as const, slug: req.slug, appId: "app_1" };
  };
  const controller = createEmbedActionController({ sendTrackedMessage, openAppLink });
  const ctx = { appSlug: "canvas", appTitle: "Canvas", viewId: "board", readOnly: false };
  const goodIntent = { shown: true, frameFocused: true, activated: true };

  const ro = await controller.handleBridgeAction(
    { ...ctx, readOnly: true },
    { type: "domios:action", action: "approve", payload: { label: "Approve" } },
    goodIntent,
  );
  assert.equal(ro.ok, false);
  if (!ro.ok) assert.equal(ro.error, "read_only");

  const noGesture = await controller.handleBridgeAction(
    ctx,
    { type: "domios:action", action: "approve", payload: { label: "Approve" } },
    { shown: true, frameFocused: true, activated: false },
  );
  assert.equal(noGesture.ok, false);
  if (!noGesture.ok) assert.equal(noGesture.error, "gesture_required");

  const firstPromise = controller.handleBridgeAction(
    ctx,
    { type: "domios:action", action: "approve", payload: { label: "Approve S03", shotId: "S03" } },
    goodIntent,
  );
  assert.equal(controller.isActionInFlight(), true);

  const second = await controller.handleBridgeAction(
    ctx,
    { type: "domios:action", action: "redo", payload: { label: "Redo S03" } },
    goodIntent,
  );
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.error, "in_flight");

  resolveSend();
  const first = await firstPromise;
  assert.equal(first.ok, true);
  assert.equal(controller.isActionInFlight(), false);
  assert.equal(sendCalls, 1);

  immediateResolve = true;
  const third = await controller.handleBridgeAction(
    ctx,
    { type: "domios:action", action: "redo", payload: { label: "Redo S03" } },
    goodIntent,
  );
  assert.equal(third.ok, true);

  const opened = await controller.handleBridgeOpenApp(
    { readOnly: false },
    { type: "domios:open-app", id: 1, slug: "canvas", object: "brd_1" },
    goodIntent,
  );
  assert.equal(opened.ok, true);
  assert.deepEqual(openCalls, [{ slug: "canvas", object: "brd_1" }]);
});

test("chatEmbedResolver resolves two distinct apps generically, enforces scopes, fallbacks, and Mesh URL proxy", () => {
  const catalog: EmbedAppsCatalogSnapshot = {
    loaded: true,
    remoteAppOrigins: {},
    active: [
      {
        app_id: "app_canvas_1",
        slug: "canvas",
        title: "Canvas",
        scope: { kind: "general" },
        embeds: [CANVAS_BOARD_VIEW],
        serve_url: "http://127.0.0.1:49000/apps/app_canvas_1/index.html",
        frame_url: "http://127.0.0.1:49000/apps/app_canvas_1/index.html",
        revision: 3,
      },
      {
        app_id: "app_metrics_team",
        slug: "metrics-widget",
        title: "Metrics Widget",
        scope: { kind: "team", team_id: "team-1" },
        embeds: [FIXTURE_SPARKLINE_VIEW],
        serve_url: "http://127.0.0.1:49000/apps/app_metrics_team/index.html",
        frame_url: "http://127.0.0.1:49000/apps/app_metrics_team/index.html",
        revision: 2,
      },
    ],
    saved: [
      {
        slug: "stopped-app",
        title: "Stopped Studio",
        scope: { kind: "team", team_id: "team-1" },
        installed_scopes: [{ kind: "team", team_id: "team-1" }],
        embeds: [FIXTURE_SPARKLINE_VIEW],
      },
    ],
  };

  const canvasRes = resolveChatEmbed({
    appSlug: "canvas",
    viewId: "board",
    params: { boardId: "brd_demo" },
    tabScope: { tabId: "tab-1", teamId: "team-1" },
    catalog,
  });
  assert.equal(canvasRes.status, "ready");
  if (canvasRes.status === "ready") {
    assert.ok(canvasRes.iframeUrl.includes("/apps/app_canvas_1/embed/board?"));
    assert.ok(canvasRes.iframeUrl.includes("embed=board"));
    assert.equal(canvasRes.openObject, "brd_demo");
  }

  const metricsRes = resolveChatEmbed({
    appSlug: "metrics-widget",
    viewId: "sparkline",
    params: { series: "cpu", window: "1h" },
    tabScope: { tabId: "tab-1", teamId: "team-1" },
    catalog,
  });
  assert.equal(metricsRes.status, "ready");
  if (metricsRes.status === "ready") {
    assert.ok(metricsRes.iframeUrl.includes("/apps/app_metrics_team/embed/sparkline?"));
    assert.equal(metricsRes.view.live, true);
    assert.equal(metricsRes.openObject, "cpu");
  }

  const foreign = resolveChatEmbed({
    appSlug: "metrics-widget",
    viewId: "sparkline",
    params: { series: "cpu" },
    tabScope: { tabId: "tab-other", teamId: "team-2" },
    catalog,
  });
  assert.equal(foreign.status, "not_installed");

  const stopped = resolveChatEmbed({
    appSlug: "stopped-app",
    viewId: "sparkline",
    params: { series: "latency" },
    tabScope: { tabId: "tab-1", teamId: "team-1" },
    catalog,
  });
  assert.equal(stopped.status, "stopped");
  if (stopped.status === "stopped") {
    assert.deepEqual(stopped.launchScope, { kind: "team", team_id: "team-1" });
  }

  const bad = resolveChatEmbed({
    appSlug: "canvas",
    viewId: "board",
    params: {},
    tabScope: { tabId: "tab-1", teamId: "team-1" },
    catalog,
  });
  assert.equal(bad.status, "invalid_params");

  const meshUrl = buildChatEmbedUrl(
    catalog.active[0],
    CANVAS_BOARD_VIEW,
    { boardId: "brd_9" },
    "peer-alpha",
    "http://127.0.0.1:49999",
  );
  assert.ok(meshUrl?.iframeUrl.includes("http://127.0.0.1:49999/mesh-apps/peer-alpha/app_canvas_1/embed/board?"));

  // A local embed frames the app's own browser site, never the process-facing serve_url.
  const ownSite = "http://app-canvas-1.localhost:49000";
  const localUrl = buildChatEmbedUrl(
    { ...catalog.active[0], frame_url: `${ownSite}/apps/app_canvas_1/index.html` },
    CANVAS_BOARD_VIEW,
    { boardId: "brd_9" },
    null,
    null,
  );
  assert.equal(localUrl?.targetOrigin, ownSite);
  assert.ok(localUrl?.iframeUrl.startsWith(`${ownSite}/apps/app_canvas_1/embed/board?`));
});

test("a board embed runs only on the instance of the board's owner scope", () => {
  const instance = (app_id: string, scope: { kind: "general" } | { kind: "tab"; tab_id: string }) => ({
    app_id, slug: "canvas", title: "Canvas", scope, embeds: [CANVAS_BOARD_VIEW],
    serve_url: `http://127.0.0.1:4100/apps/${app_id}/index.html`, frame_url: `http://127.0.0.1:4100/apps/${app_id}/index.html`, revision: 1,
  });
  const resolve = (ownerScope: { kind: "tab"; tab_id: string } | null, active: ReturnType<typeof instance>[]) =>
    resolveChatEmbed({
      appSlug: "canvas", viewId: "board", params: { boardId: "b" }, tabScope: { tabId: "viewer" }, ownerScope,
      catalog: { active, saved: [{ slug: "canvas", title: "Canvas", embeds: [CANVAS_BOARD_VIEW] }], remoteAppOrigins: {}, loaded: true },
    });
  const general = instance("general", { kind: "general" });
  const owner = { kind: "tab" as const, tab_id: "author" };

  const running = resolve(owner, [general, instance("owned", owner)]);
  assert.equal(running.status === "ready" && running.instance.app_id, "owned");
  const stopped = resolve(owner, [general]);
  assert.deepEqual(stopped.status === "stopped" && stopped.launchScope, owner);
  assert.equal(resolve(null, [general]).status, "loading");
  assert.equal(embedBoardId("canvas", "board", { boardId: "b" }), "b");
  assert.equal(embedBoardId("other", "board", { boardId: "b" }), null);
});

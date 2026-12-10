// Run: npx tsx src/components/Apps/workspaceAppBridgeOpenApp.test.ts
import assert from "node:assert/strict";
import {
  APP_REVEAL_COOLDOWN_MS,
  createAppRevealGate,
  type AppRevealIntent,
} from "./workspaceAppBridgeModel";
import {
  applyOpenAppPlacementAndFocus,
  buildDomiosOpenAppResultMessage,
  handleAppOpenAppRequest,
} from "./workspaceAppBridgeOpenApp";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { workspaceAppsSelectionStore } from "../../lib/workspaceAppsSelection";
import {
  drainPendingAppLinkMessages,
  enqueuePendingAppLinkMessage,
  hasDeliveredAppMessage,
  markAppMessageDelivered,
  resetWorkspaceAppsDeepLinkForTest,
  resolveOpenLinkPlacement,
} from "../../lib/workspaceAppsDeepLink";
import type { ActiveAppInstance, OpenAppLinkRequest, OpenAppLinkSuccess } from "../../lib/workspaceAppsTypes";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  resetWorkspaceAppsDeepLinkForTest();
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`  ✗ ${name}:`, error);
    failed += 1;
  }
}

const VALID_GESTURE: AppRevealIntent = {
  shown: true,
  frameFocused: true,
  activated: true,
};

function sampleInstance(appId = "app_b1", slug = "audio-studio"): ActiveAppInstance {
  return {
    app_id: appId,
    slug,
    workspace_id: "ws-1",
    title: "Audio Studio",
    saved: true,
    source: { kind: "dir", path: "/tmp/audio-studio", entry: "index.html" },
    serve_url: `http://127.0.0.1:4123/apps/${appId}/index.html`, frame_url: `http://127.0.0.1:4123/apps/${appId}/index.html`,
    controller_tab_id: null,
    scope: { kind: "team", team_id: "team-1" },
    revision: 1,
    created_at: 1,
  };
}

console.log("workspaceAppBridgeOpenApp:");

await test("refuses openApp without owner gesture (activation, focus, or visibility) before touching daemon", async () => {
  const calls: OpenAppLinkRequest[] = [];
  let openedCount = 0;

  for (const intent of [
    { shown: true, frameFocused: true, activated: false },
    { shown: true, frameFocused: false, activated: true },
    { shown: false, frameFocused: true, activated: true },
    { shown: false, frameFocused: false, activated: false },
  ]) {
    const result = await handleAppOpenAppRequest({
      callerAppId: "app_a1",
      rawSlug: "audio-studio",
      rawObject: "proj_x",
      intent,
      gate: createAppRevealGate(),
      isCurrent: () => true,
      openLink: async (req) => {
        calls.push(req);
        return {
          ok: true,
          instance: sampleInstance(),
          app_id: "app_b1",
          slug: "audio-studio",
          reused: false,
          handle: "open",
          object: "proj_x",
          delivery_id: "lnk_1",
        };
      },
      onOpened: () => {
        openedCount += 1;
      },
    });
    assert.deepEqual(result, {
      ok: false,
      error: "gesture_required",
      message: "Opening another app requires a direct user gesture in the app",
    });
  }

  assert.deepEqual(calls, []);
  assert.equal(openedCount, 0);
});

await test("propagates app_not_available with installHint and builds wire frame cleanly", async () => {
  let openedCount = 0;
  const result = await handleAppOpenAppRequest({
    callerAppId: "app_a1",
    rawSlug: "missing-app",
    rawObject: "proj_x",
    intent: VALID_GESTURE,
    gate: createAppRevealGate(),
    isCurrent: () => true,
    openLink: async () => ({
      ok: false,
      error: "app_not_available",
      install_hint: "domios app install missing-app --scope team --team team-1",
      message: "App 'missing-app' is not installed or visible in this scope.",
    }),
    onOpened: () => {
      openedCount += 1;
    },
  });

  assert.deepEqual(result, {
    ok: false,
    error: "app_not_available",
    message: "App 'missing-app' is not installed or visible in this scope.",
    installHint: "domios app install missing-app --scope team --team team-1",
  });
  assert.equal(openedCount, 0);

  const wire = buildDomiosOpenAppResultMessage(7, result);
  assert.deepEqual(wire, {
    protocol: "domios.app/1",
    type: "domios:open-app-result",
    id: 7,
    ok: false,
    error: "app_not_available",
    message: "App 'missing-app' is not installed or visible in this scope.",
    installHint: "domios app install missing-app --scope team --team team-1",
  });
});

await test("opens on fresh gesture, reuses after cooldown, and aborts if caller frame becomes stale", async () => {
  let now = 5000;
  const gate = createAppRevealGate(() => now);
  const requests: OpenAppLinkRequest[] = [];
  const opened: OpenAppLinkSuccess[] = [];

  const first = await handleAppOpenAppRequest({
    callerAppId: "app_a1",
    rawSlug: "audio-studio",
    rawObject: "x",
    payload: { gain: 2 },
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => true,
    openLink: async (req) => {
      requests.push(req);
      return {
        ok: true,
        instance: sampleInstance("app_b1"),
        app_id: "app_b1",
        slug: "audio-studio",
        reused: false,
        handle: "open",
        object: req.object,
        delivery_id: "lnk_1",
      };
    },
    onOpened: (res) => opened.push(res),
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.appId, "app_b1");
    assert.equal(first.reused, false);
    assert.equal(first.handle, "open");
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].caller_app_id, "app_a1");
  assert.deepEqual(requests[0].payload, { gain: 2 });
  assert.equal(opened.length, 1);

  const immediate = await handleAppOpenAppRequest({
    callerAppId: "app_a1",
    rawSlug: "audio-studio",
    rawObject: "y",
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => true,
    openLink: async () => {
      throw new Error("should not call daemon during cooldown");
    },
  });
  assert.equal(immediate.ok, false);
  if (!immediate.ok) assert.equal(immediate.error, "busy");

  now += APP_REVEAL_COOLDOWN_MS;
  const second = await handleAppOpenAppRequest({
    callerAppId: "app_a1",
    rawSlug: "audio-studio",
    rawObject: "y",
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => true,
    openLink: async (req) => ({
      ok: true,
      instance: sampleInstance("app_b1"),
      app_id: "app_b1",
      slug: "audio-studio",
      reused: true,
      handle: "open",
      object: req.object,
      delivery_id: "lnk_2",
    }),
    onOpened: (res) => opened.push(res),
  });
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.appId, "app_b1");
    assert.equal(second.reused, true);
  }
  assert.equal(opened.length, 2);

  now += APP_REVEAL_COOLDOWN_MS;
  let current = true;
  const stale = await handleAppOpenAppRequest({
    callerAppId: "app_a1",
    rawSlug: "audio-studio",
    rawObject: "z",
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => current,
    openLink: async (req) => {
      current = false;
      return {
        ok: true,
        instance: sampleInstance("app_b1"),
        app_id: "app_b1",
        slug: "audio-studio",
        reused: true,
        handle: "open",
        object: req.object,
        delivery_id: "lnk_3",
      };
    },
    onOpened: (res) => opened.push(res),
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error, "stale");
  assert.equal(opened.length, 2);
});

await test("placement keeps live mode, falls back to remembered slug placement, then full tab", () => {
  assert.equal(resolveOpenLinkPlacement({ currentMode: "docked", rememberedMode: "full" }), "keep");
  assert.equal(resolveOpenLinkPlacement({ currentMode: "floating", rememberedMode: "docked" }), "keep");
  assert.equal(resolveOpenLinkPlacement({ currentMode: "detached", rememberedMode: "full" }), "keep");
  assert.equal(resolveOpenLinkPlacement({ currentMode: undefined, rememberedMode: "docked" }), "docked");
  assert.equal(resolveOpenLinkPlacement({ currentMode: undefined, rememberedMode: "floating" }), "floating");
  assert.equal(resolveOpenLinkPlacement({ currentMode: undefined, rememberedMode: null }), "full");
});

await test("pending open-link queue delivers once per delivery_id and drops duplicates", () => {
  const msg = {
    delivery_id: "lnk_once",
    app_id: "app_b1",
    workspace_id: "ws-1",
    handle: "open",
    sender_tab_id: null,
    sender_tab_title: null,
    payload: { object: "x" },
  };
  assert.equal(enqueuePendingAppLinkMessage(null, msg), true);
  assert.equal(enqueuePendingAppLinkMessage(null, msg), false);

  const drained = drainPendingAppLinkMessages(null, "app_b1");
  assert.equal(drained.length, 1);
  assert.equal(drained[0].handle, "open");
  assert.equal(hasDeliveredAppMessage(null, "app_b1", "lnk_once"), true);

  assert.equal(enqueuePendingAppLinkMessage(null, msg), false);
  markAppMessageDelivered("peer-1", "app_remote", "lnk_remote");
  assert.equal(hasDeliveredAppMessage("peer-1", "app_remote", "lnk_remote"), true);
  assert.equal(hasDeliveredAppMessage(null, "app_remote", "lnk_remote"), false);
});

await test("applyOpenAppPlacementAndFocus respects focus:false without changing selection or firing activation", async () => {
  workspaceAppWindowStore.reset();
  workspaceAppsSelectionStore.resetForTest();
  const seqBefore = workspaceAppsSelectionStore.getActivationSeq();

  const remoteApp = sampleInstance("app_remote_bg", "browser");
  applyOpenAppPlacementAndFocus(remoteApp, "peer-1", { focus: false });
  assert.equal(workspaceAppsSelectionStore.get().activeAppId, null);
  assert.equal(workspaceAppsSelectionStore.getActivationSeq(), seqBefore);
  assert.equal(workspaceAppsSelectionStore.getAppPeer(remoteApp.app_id), "peer-1");

  const dockedApp = sampleInstance("app_docked_bg", "canvas");
  workspaceAppWindowStore.dockApp(dockedApp.app_id, dockedApp.workspace_id, "right");
  workspaceAppWindowStore.toggleAppHidden(dockedApp.app_id);
  applyOpenAppPlacementAndFocus(dockedApp, null, { focus: false });
  assert.equal(workspaceAppWindowStore.get().zones.right.hidden.includes(dockedApp.app_id), false);
  assert.equal(workspaceAppsSelectionStore.get().activeAppId, null);
  assert.equal(workspaceAppsSelectionStore.getActivationSeq(), seqBefore);

  const ownerApp = sampleInstance("app_owner_open", "canvas");
  applyOpenAppPlacementAndFocus(ownerApp, null, { focus: true });
  assert.equal(workspaceAppsSelectionStore.get().activeAppId, ownerApp.app_id);
  assert.equal(workspaceAppsSelectionStore.getActivationSeq(), seqBefore + 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) throw new Error(`${failed} workspaceAppBridgeOpenApp test(s) failed`);

// Run: npx tsx src/components/Apps/workspaceAppBridgeReveal.test.ts
import assert from "node:assert/strict";
import {
  APP_REVEAL_COOLDOWN_MS,
  createAppRevealGate,
  handleAppRevealRequest,
  hasAppRevealGesture,
  type AppRevealIntent,
} from "./workspaceAppBridgeModel";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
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

console.log("workspaceAppBridgeReveal:");

await test("refuses reveal when transient user activation, focus, or visibility is missing", async () => {
  const admitCalls: string[] = [];
  const revealCalls: string[] = [];

  for (const intent of [
    { shown: true, frameFocused: true, activated: false },
    { shown: true, frameFocused: false, activated: true },
    { shown: false, frameFocused: true, activated: true },
    { shown: false, frameFocused: false, activated: false },
  ]) {
    assert.equal(hasAppRevealGesture(intent), false);
    const result = await handleAppRevealRequest({
      appId: "app-1",
      rawPath: "clips/take1.mp4",
      isRemoteMesh: false,
      intent,
      gate: createAppRevealGate(),
      isCurrent: () => true,
      admitPath: async (_id, path) => {
        admitCalls.push(path);
        return { ok: true, path: "/app/clips/take1.mp4" };
      },
      revealNative: async (path) => {
        revealCalls.push(path);
      },
    });
    assert.deepEqual(result, {
      ok: false,
      error: "gesture_required",
      message: "Show in folder requires a direct user gesture in the app",
    });
  }

  assert.deepEqual(admitCalls, []);
  assert.deepEqual(revealCalls, []);
});

await test("refuses reveal over remote mesh with reveal_local_only without touching daemon or OS", async () => {
  let calledDaemon = false;
  let calledNative = false;
  const result = await handleAppRevealRequest({
    appId: "app-1",
    rawPath: "clips/take1.mp4",
    isRemoteMesh: true,
    intent: VALID_GESTURE,
    gate: createAppRevealGate(),
    isCurrent: () => true,
    admitPath: async () => {
      calledDaemon = true;
      return { ok: true, path: "/app/clips/take1.mp4" };
    },
    revealNative: async () => {
      calledNative = true;
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, "reveal_local_only");
  }
  assert.equal(calledDaemon, false);
  assert.equal(calledNative, false);
});

await test("propagates daemon path refusal and never invokes native reveal", async () => {
  let calledNative = false;
  const result = await handleAppRevealRequest({
    appId: "app-1",
    rawPath: "../secret.txt",
    isRemoteMesh: false,
    intent: VALID_GESTURE,
    gate: createAppRevealGate(),
    isCurrent: () => true,
    admitPath: async () => ({
      ok: false,
      error: "path_outside_roots",
      message: "Path resolves outside the app's allowed roots",
    }),
    revealNative: async () => {
      calledNative = true;
    },
  });

  assert.deepEqual(result, {
    ok: false,
    error: "path_outside_roots",
    message: "Path resolves outside the app's allowed roots",
  });
  assert.equal(calledNative, false);
});

await test("aborts before native reveal if frame becomes stale during admission", async () => {
  let current = true;
  let calledNative = false;
  const result = await handleAppRevealRequest({
    appId: "app-1",
    rawPath: "clips/take1.mp4",
    isRemoteMesh: false,
    intent: VALID_GESTURE,
    gate: createAppRevealGate(),
    isCurrent: () => current,
    admitPath: async () => {
      current = false;
      return { ok: true, path: "/app/clips/take1.mp4" };
    },
    revealNative: async () => {
      calledNative = true;
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, "stale");
  }
  assert.equal(calledNative, false);
});

await test("admits and reveals on fresh owner gesture and applies cooldown gate", async () => {
  let now = 1000;
  const gate = createAppRevealGate(() => now);
  const revealed: string[] = [];

  const first = await handleAppRevealRequest({
    appId: "app-1",
    rawPath: "clips/take1.mp4",
    isRemoteMesh: false,
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => true,
    admitPath: async () => ({ ok: true, path: "/app/clips/take1.mp4" }),
    revealNative: async (path) => {
      revealed.push(path);
    },
  });
  assert.deepEqual(first, { ok: true });
  assert.deepEqual(revealed, ["/app/clips/take1.mp4"]);

  const immediate = await handleAppRevealRequest({
    appId: "app-1",
    rawPath: "clips/take2.mp4",
    isRemoteMesh: false,
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => true,
    admitPath: async () => ({ ok: true, path: "/app/clips/take2.mp4" }),
    revealNative: async (path) => {
      revealed.push(path);
    },
  });
  assert.equal(immediate.ok, false);
  if (!immediate.ok) {
    assert.equal(immediate.error, "busy");
  }

  now += APP_REVEAL_COOLDOWN_MS;
  const afterCooldown = await handleAppRevealRequest({
    appId: "app-1",
    rawPath: "clips/take2.mp4",
    isRemoteMesh: false,
    intent: VALID_GESTURE,
    gate,
    isCurrent: () => true,
    admitPath: async () => ({ ok: true, path: "/app/clips/take2.mp4" }),
    revealNative: async (path) => {
      revealed.push(path);
    },
  });
  assert.deepEqual(afterCooldown, { ok: true });
  assert.deepEqual(revealed, ["/app/clips/take1.mp4", "/app/clips/take2.mp4"]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) throw new Error(`${failed} workspaceAppBridgeReveal test(s) failed`);

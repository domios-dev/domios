import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DIRECT_LOCAL_OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { mapRateLimitEvent } from "../sdk-host/messages.mjs";
import { createPlanUsageReader, mapPlanUsage } from "../sdk-host/planUsage.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

const METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";
const NOW = Date.parse("2030-01-01T00:00:00Z");
const LATER = "2030-01-03T00:00:00Z";
const PASSED = "2029-12-31T00:00:00Z";
const week = { resetsAt: Date.parse(LATER), windowMinutes: 10080 };
const reply = (rate_limits: unknown) => ({ rate_limits_available: true, rate_limits });

// Percentages are 0-100 as reported; unknown and already reset windows are left out.
assert.deepEqual(mapPlanUsage(reply({
  five_hour: { utilization: 1, resets_at: LATER },
  seven_day: { utilization: 0, resets_at: null },
  seven_day_opus: { utilization: null, resets_at: LATER },
  seven_day_sonnet: { utilization: 12, resets_at: LATER },
  model_scoped: [
    { display_name: "Fable", utilization: 0.5, resets_at: LATER },
    { display_name: "sonnet", utilization: 30, resets_at: LATER },
  ],
}), NOW), [
  { window: "primary", usedPercent: 1, resetsAt: Date.parse(LATER), windowMinutes: 300 },
  { window: "secondary", usedPercent: 0, windowMinutes: 10080 },
  { window: "model:Fable", usedPercent: 0.5, ...week },
  { window: "model:sonnet", usedPercent: 30, ...week },
]);
assert.deepEqual(mapPlanUsage(reply({ seven_day: { utilization: 100, resets_at: PASSED } }), NOW), []);
assert.deepEqual(mapPlanUsage({ rate_limits_available: false, rate_limits: null }, NOW), []);
assert.equal(mapPlanUsage({ rate_limits: {} }, NOW), null);
assert.equal(mapPlanUsage(reply("changed"), NOW), null);

// A per-model event never replaces the account's week, and a missing percentage is not a reading.
assert.equal(mapRateLimitEvent({ rateLimitType: "seven_day_opus", utilization: 0.9 })?.rateLimits[0].window, "model:Opus");
assert.deepEqual(mapRateLimitEvent({ rateLimitType: "seven_day", status: "allowed" })?.rateLimits, []);

{
  let clock = NOW;
  let answer: () => Promise<unknown> = async () => reply({ seven_day: { utilization: 5, resets_at: LATER } });
  const frames: any[] = [];
  const calls: unknown[] = [];
  let threadId: string | null = "thread";
  const refresh = createPlanUsageReader({ emit: (frame: any) => frames.push(frame), now: () => clock, timeoutMs: 5 });
  const queryHandle = { [METHOD]: (options: unknown) => { calls.push(options); return answer(); } };
  const read = (over = {}) => refresh({ queryHandle, applies: true, currentThreadId: () => threadId, ...over });

  await read({ applies: false });
  assert.equal(calls.length, 0);

  // One read in flight, then at most one a minute.
  let release = (_value: unknown) => {};
  answer = () => new Promise((resolve) => { release = resolve; });
  const first = read();
  clock += 120_000;
  await read();
  assert.deepEqual(calls, [{ skipBehaviors: true }]);
  release(reply({ seven_day: { utilization: 5, resets_at: LATER } }));
  await first;
  assert.equal(frames[0].method, "rateLimits/updated");
  assert.deepEqual(frames[0].params, { threadId: "thread", source: "plan", rateLimits: [{ window: "secondary", usedPercent: 5, ...week }] });

  answer = async () => { throw new Error("secret detail"); };
  await read();
  await read();
  assert.equal(calls.length, 2);
  clock += 59_999;
  await read();
  assert.equal(calls.length, 2);

  clock += 1;
  answer = () => new Promise(() => {});
  await read();
  clock += 60_000;
  await read({ queryHandle: {} });
  assert.deepEqual(frames.slice(1).map((frame) => [frame.method, frame.params.message]), [
    ["host/debug", "Plan usage: read failed"],
    ["host/debug", "Plan usage: timed out"],
    ["host/debug", "Plan usage: not supported by this SDK"],
  ]);

  // A reply that arrives after the session is gone reports nothing.
  clock += 60_000;
  answer = async () => { threadId = null; return reply({ seven_day: { utilization: 5, resets_at: LATER } }); };
  await read();
  assert.equal(frames.length, 4);
}

// A subscription turn completes, and the next one starts, while the read is still pending.
for (const [method, reads] of [["subscription", 1], ["api", 0]] as const) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-plan-usage-"));
  const executable = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  const account = method === "api"
    ? { apiKeySource: "user", tokenSource: "api_key" }
    : { subscriptionType: "max", tokenSource: "oauth", authMethod: "oauth" };
  let calls = 0;
  let queries = 0;
  const frames: { method?: string; params?: { source?: string } }[] = [];
  const manager = new ClaudeSdkSessionManager({
    nodeVersion: "v22.14.0",
    env: {
      HOME: dir,
      DOMIOS_CLAUDE_EXECUTABLE: executable,
      DOMIOS_RUNTIME_BILLING_METHOD: method,
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
    },
    emit: (frame: { method?: string; params?: { source?: string } }) => frames.push(frame),
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ prompt, options }: any) => {
          const probe = options?.persistSession === false;
          if (!probe) queries += 1;
          const query: any = (async function* () {
            if (probe) return;
            for await (const user of prompt) {
              const session_id = user.session_id;
              yield { type: "system", subtype: "init", session_id };
              yield { type: "user", session_id, uuid: user.uuid, message: user.message };
              yield { type: "rate_limit_event", session_id, rate_limit_info: {
                rateLimitType: "seven_day", utilization: 0.08, resetsAt: 1_900_000_000, status: "allowed",
              } };
              yield { type: "result", subtype: "success", session_id, result: "ok" };
            }
          })();
          query.initializationResult = async () => ({ commands: [] });
          query.accountInfo = async () => account;
          query.close = async () => {};
          query[METHOD] = () => { calls += 1; return new Promise(() => {}); };
          return query;
        },
      },
    }),
  });
  try {
    await manager.initialize({ cwd: dir });
    await manager.startSession({ cwd: dir });
    for (const sendId of ["one", "two"]) {
      const turn = await manager.startTurn({ prompt: sendId, sendId, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
      assert.equal(turn.status, "completed");
    }
    assert.equal(queries, 1);
    assert.equal(calls, reads);
    assert.deepEqual(frames.filter((frame) => frame.method === "rateLimits/updated").map((frame) => frame.params?.source), ["turn", "turn"]);
  } finally {
    await manager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log("Claude SDK host plan usage tests passed");

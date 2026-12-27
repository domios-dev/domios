import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { applyContextUsageSnapshot, createSessionRecord, createTurnStreamState, processTurnMessage } from "../sdk-host/stream.mjs";

const SID = "44444444-5555-4666-8777-888888888888";
const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const spent = { haiku: { inputTokens: 900, outputTokens: 60, costUSD: 0.01, contextWindow: 200_000 } };

const reply = (input: number) => ({ type: "assistant", message: { id: "m1", model: "haiku", usage: { ...zero, input_tokens: input }, content: [] } });
const synthetic = { type: "assistant", message: { id: "m2", model: "<synthetic>", usage: zero, content: [{ type: "text", text: "Total cost" }] } };
const compacted = (tokens: number) => ({ type: "system", subtype: "compact_boundary", uuid: "c1", compact_metadata: { post_tokens: tokens } });
const result = (usage: object) => ({ type: "result", subtype: "success", usage, modelUsage: spent, total_cost_usd: 0.01 });

{
  type Frame = { method: string; params: { used_tokens?: number; window_tokens?: number; compaction_threshold_tokens?: number } };
  const frames: Frame[] = [];
  const session = createSessionRecord({}, { sessionId: SID, cwd: ".", model: "haiku" });
  applyContextUsageSnapshot(session, {
    totalTokens: 45_500, rawMaxTokens: 683_000, autoCompactThreshold: 650_000, isAutoCompactEnabled: true,
  }, (frame: Frame) => frames.push(frame));
  assert.equal(frames[0]?.params.compaction_threshold_tokens, 650_000);
  assert.equal(frames[0]?.params.window_tokens, 0);
  const ctx = { session, emit: (frame: Frame) => frames.push(frame), secrets: [], setCommands() {}, onSessionUpdated() {} };
  const state = createTurnStreamState({ userText: "hi" });
  processTurnMessage(ctx, SID, "first-turn", { ...reply(45_500), session_id: SID }, state);
  const before = frames.filter((frame) => frame.method === "context/updated").at(-1)!.params;
  assert.equal(before.window_tokens, 0);
  assert.equal(before.used_tokens, 45_500);
  assert.equal(before.compaction_threshold_tokens, 650_000);
  processTurnMessage(ctx, SID, "first-turn", {
    ...result({ ...zero, input_tokens: 45_500 }), session_id: SID,
    modelUsage: { haiku: { ...spent.haiku, contextWindow: 1_000_000 } },
  }, state);
  const after = frames.filter((frame) => frame.method === "context/updated").at(-1)!.params;
  assert.equal(after.window_tokens, 1_000_000);
  assert.equal(after.compaction_threshold_tokens, before.compaction_threshold_tokens);
  assert.equal(Number(after.used_tokens) / Number(after.compaction_threshold_tokens), Number(before.used_tokens) / Number(before.compaction_threshold_tokens));
}

function turn(userText: string, messages: object[]) {
  const frames: any[] = [];
  const ctx = { emit: (frame: any) => frames.push(frame), session: { model: "haiku", lastContextWindow: 200_000 }, secrets: [], setCommands() {}, onSessionUpdated() {} };
  const state = createTurnStreamState({ userText } as any);
  for (const message of messages) processTurnMessage(ctx as any, SID, "t1", { session_id: SID, ...message } as any, state);
  return {
    context: frames.filter((frame) => frame.method === "context/updated").map((frame) => frame.params.used_tokens),
    usage: frames.find((frame) => frame.method === "usage/updated").params,
  };
}

const cost = turn("/cost", [synthetic, result(zero)]);
assert.deepEqual(cost.context, [], "a command no model answered leaves the last known context alone");
assert.equal("used_tokens" in cost.usage, false);
assert.deepEqual([cost.usage.usage.input_tokens, cost.usage.usage.output_tokens, cost.usage.totalCostUsd], [900, 60, 0.01], "totals and cost still arrive");

assert.deepEqual(turn("hello", [reply(5000), result({ ...zero, input_tokens: 5000 })]).context, [5000, 5000]);
assert.deepEqual(turn("hello", [reply(90), result({ ...zero, input_tokens: 90 })]).context.at(-1), 90, "its first answer sets a lower value");

assert.equal(turn("/compact", [compacted(1200), result(zero)]).context.at(-1), 1200, "a compaction lowers the meter");
assert.equal(turn("hello", [reply(150_000), compacted(1200), result({ ...zero, input_tokens: 150_000 })]).context.at(-1), 1200,
  "the end of the turn does not bring back the size from before the compaction");

// End-to-end: ClaudeSdkSessionManager populates lastAutoCompactWindow from Query.getContextUsage() and never guesses.
async function runCompactionProbe(getContextUsage: (() => Promise<unknown>) | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-context-usage-"));
  const executable = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  const frames: any[] = [];
  const manager = new ClaudeSdkSessionManager({
    nodeVersion: "v22.14.0",
    env: {
      HOME: dir,
      DOMIOS_CLAUDE_EXECUTABLE: executable,
      DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
    },
    emit: (frame: any) => frames.push(frame),
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ prompt, options }: any) => {
          const probe = options?.persistSession === false;
          const q: any = (async function* () {
            if (probe) return;
            for await (const user of prompt) {
              const session_id = user.session_id;
              yield { type: "system", subtype: "init", session_id, model: "claude-opus-5-5" };
              yield { type: "user", session_id, uuid: user.uuid, message: user.message };
              yield {
                type: "assistant",
                session_id,
                message: { id: "m1", model: "claude-opus-5-5", usage: { ...zero, input_tokens: 45_500 }, content: [{ type: "text", text: "ok" }] },
              };
              yield {
                type: "result",
                subtype: "success",
                session_id,
                usage: { ...zero, input_tokens: 45_500 },
                modelUsage: { "claude-opus-5-5": { inputTokens: 45_500, outputTokens: 100, costUSD: 0.05, contextWindow: 1_000_000 } },
                total_cost_usd: 0.05,
              };
            }
          })();
          q.initializationResult = async () => ({ commands: [] });
          q.accountInfo = async () => ({ subscriptionType: "max", tokenSource: "oauth", authMethod: "oauth" });
          q.close = async () => {};
          if (getContextUsage) q.getContextUsage = getContextUsage;
          return q;
        },
      },
    }),
  });
  try {
    await manager.initialize({ cwd: dir });
    await manager.startSession({ cwd: dir });
    const res = await manager.startTurn({ prompt: "hi", sendId: "s1", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(res.status, "completed");
    await Promise.resolve();
    await Promise.resolve();
    return {
      session: manager.session,
      contextUpdates: frames.filter((f) => f.method === "context/updated").map((f) => f.params),
      usageUpdates: frames.filter((f) => f.method === "usage/updated").map((f) => f.params),
    };
  } finally {
    await manager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 1. Owner configured autoCompactWindow 683000 -> Claude reports 650000 threshold -> emitted on context/updated & usage/updated.
const configured = await runCompactionProbe(async () => ({
  rawMaxTokens: 683_000,
  maxTokens: 683_000,
  autoCompactThreshold: 650_000,
  isAutoCompactEnabled: true,
}));
assert.equal(configured.session?.lastAutoCompactWindow, 683_000);
assert.equal(configured.contextUpdates.at(-1)?.compaction_threshold_tokens, 650_000);
assert.equal(configured.contextUpdates.at(-1)?.window_tokens, 1_000_000);
assert.equal(configured.usageUpdates.at(-1)?.compaction_threshold_tokens, 650_000);

// 2. Older CLI reporting only rawMaxTokens (default 400K) still derives threshold via COMPACTION_BUFFER_TOKENS.
const windowOnly = await runCompactionProbe(async () => ({
  rawMaxTokens: 400_000,
  isAutoCompactEnabled: true,
}));
assert.equal(windowOnly.session?.lastAutoCompactWindow, 400_000);
assert.equal(windowOnly.contextUpdates.at(-1)?.compaction_threshold_tokens, 367_000);

// 3. Auto-compact disabled or unsupported getContextUsage -> never guesses a threshold.
const disabled = await runCompactionProbe(async () => ({
  rawMaxTokens: 683_000,
  autoCompactThreshold: 650_000,
  isAutoCompactEnabled: false,
}));
assert.equal(disabled.session?.lastAutoCompactWindow, null);
assert.equal(disabled.contextUpdates.at(-1)?.compaction_threshold_tokens, 0);

const unsupported = await runCompactionProbe(null);
assert.equal(unsupported.session?.lastAutoCompactWindow, null);
assert.equal(unsupported.contextUpdates.at(-1)?.compaction_threshold_tokens, undefined);

// 4. Late getContextUsage() resolving after result emits a follow-up context/updated with the threshold.
let resolveLate!: (value: unknown) => void;
const latePromise = new Promise((resolve) => { resolveLate = resolve; });
const lateDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-context-late-"));
const lateExe = path.join(lateDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(lateExe, "#!/bin/sh\n", { mode: 0o755 });
const lateFrames: any[] = [];
const lateManager = new ClaudeSdkSessionManager({
  nodeVersion: "v22.14.0",
  env: {
    HOME: lateDir,
    DOMIOS_CLAUDE_EXECUTABLE: lateExe,
    DOMIOS_RUNTIME_BILLING_METHOD: "subscription",
    DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
  },
  emit: (frame: any) => lateFrames.push(frame),
  sdkLoader: async () => ({
    version: PINNED_SDK_VERSION,
    module: {
      query: ({ prompt, options }: any) => {
        const probe = options?.persistSession === false;
        const q: any = (async function* () {
          if (probe) return;
          for await (const user of prompt) {
            const session_id = user.session_id;
            yield { type: "system", subtype: "init", session_id, model: "claude-opus-5-5" };
            yield { type: "user", session_id, uuid: user.uuid, message: user.message };
            yield {
              type: "result",
              subtype: "success",
              session_id,
              usage: { ...zero, input_tokens: 45_500 },
              modelUsage: { "claude-opus-5-5": { inputTokens: 45_500, outputTokens: 100, costUSD: 0.05, contextWindow: 1_000_000 } },
              total_cost_usd: 0.05,
            };
          }
        })();
        q.initializationResult = async () => ({ commands: [] });
        q.accountInfo = async () => ({ subscriptionType: "max", tokenSource: "oauth", authMethod: "oauth" });
        q.getContextUsage = () => latePromise;
        q.close = async () => {};
        return q;
      },
    },
  }),
});
try {
  await lateManager.initialize({ cwd: lateDir });
  await lateManager.startSession({ cwd: lateDir });
  const res = await lateManager.startTurn({ prompt: "hi", sendId: "s1", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
  assert.equal(res.status, "completed");
  assert.equal(lateFrames.filter((f) => f.method === "context/updated").at(-1)?.params.compaction_threshold_tokens, undefined);
  resolveLate({ rawMaxTokens: 683_000, autoCompactThreshold: 650_000, isAutoCompactEnabled: true });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  const afterLate = lateFrames.filter((f) => f.method === "context/updated").at(-1)?.params;
  assert.equal(afterLate?.compaction_threshold_tokens, 650_000);
  assert.equal(afterLate?.used_tokens, 45_500);
  assert.equal(afterLate?.window_tokens, 1_000_000);
} finally {
  await lateManager.close();
  fs.rmSync(lateDir, { recursive: true, force: true });
}

console.log("sdk host context: passed");

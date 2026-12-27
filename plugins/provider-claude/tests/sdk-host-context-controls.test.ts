import assert from "node:assert/strict";
import { cleanup } from "./fixtures/live-turn";
import { settingsTurn } from "./fixtures/settings-turn";
import { resolveModelContextWindow } from "../sdk-host/sessionContext.mjs";

type Frame = { method: string; params: Record<string, unknown> };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function observeContext() {
  const frames: Frame[] = [];
  const waiting: Array<{ matches: (params: Frame["params"]) => boolean; resolve: (params: Frame["params"]) => void }> = [];
  return {
    onEvent(frame: Frame) {
      frames.push(frame);
      if (frame.method !== "context/updated") return;
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (waiting[index].matches(frame.params)) waiting.splice(index, 1)[0].resolve(frame.params);
      }
    },
    next(matches: (params: Frame["params"]) => boolean) {
      const existing = frames.find((frame) => frame.method === "context/updated" && matches(frame.params));
      return existing ? Promise.resolve(existing.params) : new Promise<Frame["params"]>((resolve) => waiting.push({ matches, resolve }));
    },
  };
}

const snapshot = (threshold: number) => ({ totalTokens: 32_000, rawMaxTokens: threshold + 33_000, autoCompactThreshold: threshold, isAutoCompactEnabled: true });
const usage = (input: number) => ({ input_tokens: input, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });

async function hostWithKnownModelWindow() {
  const observed = observeContext();
  const host = await settingsTurn({ managerOptions: { onEvent: observed.onEvent } });
  host.live.query.getContextUsage = async () => snapshot(650_000);
  host.live.emit({ type: "assistant", message: { id: "model-a-response", model: "model-a", usage: usage(60_000), content: [] } });
  host.live.emit({
    type: "result", subtype: "success", is_error: false,
    user_message_uuid: host.user.uuid, user_message_uuids: [host.user.uuid],
    usage: usage(60_000),
    modelUsage: { "model-a": { inputTokens: 60_000, outputTokens: 10, costUSD: 0.01, contextWindow: 1_000_000 } },
    total_cost_usd: 0.01,
  });
  assert.equal((await host.turn).error, null);
  await observed.next((params) => params.window_tokens === 1_000_000 && params.compaction_threshold_tokens === 650_000);
  return { ...host, observed };
}

try {
  for (const change of ["confirmed", "observed"]) {
    const host = await hostWithKnownModelWindow();
    try {
      const oldAnswer = deferred<ReturnType<typeof snapshot>>();
      const oldRequestStarted = deferred<void>();
      host.live.query.getContextUsage = () => { oldRequestStarted.resolve(); return oldAnswer.promise; };
      const oldRequest = host.mgr.reusableQuery.refreshContextUsage();
      await oldRequestStarted.promise;
      host.live.query.getContextUsage = async () => snapshot(180_000);

      if (change === "confirmed") {
        await host.set({ model: "model-b" });
        await host.observed.next((params) => params.window_tokens === 0 && params.compaction_threshold_tokens === 180_000);
      }
      const next = await host.begin();
      const firstMessage = host.observed.next((params) => params.used_tokens === 32_100);
      host.live.emit({ type: "stream_event", event: {
        type: "message_start", message: { id: "model-b-response", model: "model-b", usage: usage(32_100) },
      } });
      const first = await firstMessage;
      assert.equal(first.window_tokens, 0, `${change}: B's first event cannot publish A's 1M window`);
      assert.notEqual(first.compaction_threshold_tokens, 650_000, `${change}: B cannot publish A's threshold`);
      await host.observed.next((params) => params.window_tokens === 0 && params.compaction_threshold_tokens === 180_000);

      oldAnswer.resolve(snapshot(650_000));
      await oldRequest;
      assert.equal(host.session().lastContextWindow, 0);
      assert.equal(host.session().lastAutoCompactWindow, 213_000);
      assert.equal(host.session().lastCompactionThreshold, 180_000, `${change}: A's late reply is discarded`);
      await next.end({
        usage: usage(32_100),
        modelUsage: {
          "model-a": { inputTokens: 60_000, outputTokens: 10, costUSD: 0.01, contextWindow: 1_000_000 },
          "model-b": { inputTokens: 32_100, outputTokens: 10, costUSD: 0.01, contextWindow: 200_000 },
        },
      });
      assert.equal(host.session().lastContextWindow, 200_000, "the result uses B's own window rather than A's larger cumulative entry");
    } finally {
      await host.mgr.close();
    }
  }

  const rootModel = "claude-opus-5-6-20261215";
  const rootUsage = { inputTokens: 60_000, outputTokens: 10, costUSD: 0.01, contextWindow: 1_000_000 };
  const childUsage = { inputTokens: 100, outputTokens: 10, costUSD: 0.01, contextWindow: 200_000 };
  for (const test of [
    { alias: "opus", reported: null, modelUsage: { [rootModel]: rootUsage } },
    { alias: "claude-opus-5-6[1m]", reported: null, modelUsage: { [rootModel]: rootUsage, "claude-haiku-4-5": childUsage } },
    { alias: "opus", reported: rootModel, modelUsage: { [rootModel]: rootUsage, "claude-haiku-4-5": childUsage } },
  ]) {
    const observed = observeContext();
    const host = await settingsTurn({ managerOptions: { onEvent: observed.onEvent } });
    try {
      await host.set({ model: test.alias });
      if (test.reported) {
        const reported = observed.next((params) => params.used_tokens === 60_000);
        host.live.emit({ type: "assistant", message: { id: "aliased-response", model: test.reported, usage: usage(60_000), content: [] } });
        await reported;
        await host.set({ model: test.alias });
        host.live.emit({ type: "system", subtype: "init", parent_tool_use_id: "child-task", model: "claude-haiku-4-5" });
        host.live.emit({ type: "assistant", parent_tool_use_id: "child-task", message: {
          id: "child-response", model: "claude-haiku-4-5", usage: usage(100), content: [],
        } });
      }
      host.live.emit({
        type: "result", subtype: "success", is_error: false,
        user_message_uuid: host.user.uuid, user_message_uuids: [host.user.uuid],
        usage: usage(60_000), modelUsage: test.modelUsage,
      });
      assert.equal((await host.turn).error, null);
      assert.equal(host.session().lastContextWindow, 1_000_000, `${test.alias}: resolves the root window without selecting the child's smaller model`);
    } finally {
      await host.mgr.close();
    }
  }
  assert.equal(resolveModelContextWindow({
    "claude-opus-5-6-20261215": rootUsage,
    "claude-opus-5-6-20261115": childUsage,
  }, "claude-opus-5-6[1m]", null), undefined, "ambiguous normalized candidates leave the known model window unchanged");

  const host = await hostWithKnownModelWindow();
  try {
    host.live.query.getContextUsage = async () => ({ ...snapshot(650_000), isAutoCompactEnabled: false });
    await host.mgr.reusableQuery.refreshContextUsage();
    const cleared = await host.observed.next((params) => params.compaction_threshold_tokens === 0);
    assert.equal(cleared.window_tokens, 1_000_000);
    assert.equal(host.session().lastCompactionThreshold, 0);
    const next = await host.begin();
    const occupancy = host.observed.next((params) => params.used_tokens === 32_200);
    host.live.emit({ type: "stream_event", event: {
      type: "message_start", message: { id: "uncompacted-response", model: "model-a", usage: usage(32_200) },
    } });
    const reported = await occupancy;
    assert.equal(reported.window_tokens, 1_000_000);
    assert.equal(reported.compaction_threshold_tokens, 0, "the next real occupancy event preserves the explicit disabled state");
    await next.end();
  } finally {
    await host.mgr.close();
  }
} finally {
  cleanup();
}

console.log("sdk host context controls: passed");

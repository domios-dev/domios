import assert from "node:assert/strict";
import { createMidTurnInput } from "../sdk-host/midTurnInput.mjs";
import { createSessionRecord, createTurnStreamState, processTurnMessage } from "../sdk-host/stream.mjs";
import { advanceSessionUsage } from "../sdk-host/usageDelta.mjs";

const SID = "11111111-2222-4333-8444-555555555555";

interface WireUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_micros?: number;
}

/** Mirrors `projections.rs::accumulate_runtime_turn_usage` (dedupe by response_id via max, sum distinct turns). */
function accumulateRuntimeTurns(frames: Array<{ responseId: string; usage: WireUsage }>): WireUsage {
  const byResponse = new Map<string, WireUsage>();
  for (const frame of frames) {
    const prev = byResponse.get(frame.responseId);
    if (!prev) {
      byResponse.set(frame.responseId, { ...frame.usage });
    } else {
      byResponse.set(frame.responseId, {
        input_tokens: Math.max(prev.input_tokens, frame.usage.input_tokens),
        output_tokens: Math.max(prev.output_tokens, frame.usage.output_tokens),
        cache_read_tokens: Math.max(prev.cache_read_tokens ?? 0, frame.usage.cache_read_tokens ?? 0),
        cache_write_tokens: Math.max(prev.cache_write_tokens ?? 0, frame.usage.cache_write_tokens ?? 0),
        cost_micros: Math.max(prev.cost_micros ?? 0, frame.usage.cost_micros ?? 0),
      });
    }
  }
  const total: WireUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_micros: 0,
  };
  for (const turn of byResponse.values()) {
    total.input_tokens += turn.input_tokens;
    total.output_tokens += turn.output_tokens;
    total.cache_read_tokens! += turn.cache_read_tokens ?? 0;
    total.cache_write_tokens! += turn.cache_write_tokens ?? 0;
    total.cost_micros! += turn.cost_micros ?? 0;
  }
  return total;
}

function makeHarness({ persisted = false } = {}) {
  const frames: Array<{ method: string; params: Record<string, any> }> = [];
  const session = createSessionRecord(
    { billingMethod: "subscription", subscriptionScope: "owner" },
    { sessionId: SID, cwd: "/tmp/proj", model: "claude-opus-5-5", persisted },
  );
  const ctx = {
    emit: (frame: any) => frames.push(frame),
    session,
    secrets: [],
    setCommands() {},
    onSessionUpdated() {},
  };
  const runTurn = (turnId: string, messages: object[], opts: Record<string, unknown> = {}) => {
    const start = frames.length;
    const state = createTurnStreamState(opts as any);
    for (const msg of messages) {
      processTurnMessage(ctx as any, SID, turnId, { session_id: SID, ...msg } as any, state);
    }
    return frames.slice(start);
  };
  return {
    session,
    frames,
    runTurn,
    usageFrames: () =>
      frames
        .filter((f) => f.method === "usage/updated")
        .map((f) => ({ responseId: f.params.responseId as string, usage: f.params.usage as WireUsage, totalCostUsd: f.params.totalCostUsd as number | null })),
    contextFrames: () => frames.filter((f) => f.method === "context/updated").map((f) => f.params),
  };
}

// 1. Multi-turn cumulative progression: 5 turns on one reusable process must NOT O(N^2) re-sum cumulative counters.
{
  const h = makeHarness();
  const perTurn = [
    { rawInput: 2_000, output: 1_500, cacheRead: 100_000, cacheWrite: 20_000, costUsd: 0.45 },
    { rawInput: 1_800, output: 2_100, cacheRead: 150_000, cacheWrite: 15_000, costUsd: 0.52 },
    { rawInput: 1_500, output: 1_900, cacheRead: 220_000, cacheWrite: 18_000, costUsd: 0.61 },
    { rawInput: 2_200, output: 3_000, cacheRead: 280_000, cacheWrite: 12_000, costUsd: 0.74 },
    { rawInput: 1_100, output: 1_500, cacheRead: 310_000, cacheWrite: 10_000, costUsd: 0.68 },
  ];
  let cumIn = 0;
  let cumOut = 0;
  let cumCR = 0;
  let cumCW = 0;
  let cumCost = 0;

  perTurn.forEach((t, idx) => {
    cumIn += t.rawInput;
    cumOut += t.output;
    cumCR += t.cacheRead;
    cumCW += t.cacheWrite;
    cumCost = Math.round((cumCost + t.costUsd) * 1e6) / 1e6;
    h.runTurn(`t-${idx + 1}`, [
      {
        type: "assistant",
        message: {
          id: `m-${idx + 1}`,
          model: "claude-opus-5-5",
          usage: {
            input_tokens: t.rawInput,
            output_tokens: t.output,
            cache_read_input_tokens: t.cacheRead,
            cache_creation_input_tokens: t.cacheWrite,
          },
          content: [],
        },
      },
      {
        type: "result",
        subtype: "success",
        usage: {
          input_tokens: t.rawInput,
          output_tokens: t.output,
          cache_read_input_tokens: t.cacheRead,
          cache_creation_input_tokens: t.cacheWrite,
        },
        modelUsage: {
          "claude-opus-5-5": {
            inputTokens: cumIn,
            outputTokens: cumOut,
            cacheReadInputTokens: cumCR,
            cacheCreationInputTokens: cumCW,
            costUSD: cumCost,
            contextWindow: 1_000_000,
          },
        },
        total_cost_usd: cumCost,
      },
    ]);
  });

  const emitted = h.usageFrames();
  assert.equal(emitted.length, 5);
  assert.equal(emitted[4].usage.output_tokens, 1_500, "turn 5 emits only turn 5 output delta");
  assert.equal(emitted[4].usage.cost_micros, 680_000, "turn 5 emits only turn 5 cost delta");
  assert.equal(emitted[4].totalCostUsd, 0.68, "turn 5 totalCostUsd is turn 5 delta");

  const accumulated = accumulateRuntimeTurns(emitted);
  assert.equal(accumulated.input_tokens, cumIn + cumCR + cumCW, "summed input equals true cumulative total");
  assert.equal(accumulated.output_tokens, cumOut, "summed output equals 10,000, not O(N^2) inflated");
  assert.equal(accumulated.cache_read_tokens, cumCR, "summed cache reads equal 1,060,000");
  assert.equal(accumulated.cache_write_tokens, cumCW, "summed cache writes equal 75,000");
  assert.equal(accumulated.cost_micros, 3_000_000, "summed cost equals $3.00 exactly");
  assert.equal(h.contextFrames().at(-1)?.cost_micros, 3_000_000, "context/updated carries cumulative session cost");
}

// 2. Mid-turn held result: two results in one Domios turn share one baseline so max(resultA, resultA+B) = A+B.
{
  const h = makeHarness();
  // Turn 1 establishes baseline.
  h.runTurn("t-1", [
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200 },
      modelUsage: {
        opus: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 200, costUSD: 0.02, contextWindow: 1_000_000 },
      },
      total_cost_usd: 0.02,
    },
  ]);

  // Turn 2 has a mid-turn joined send, producing two results for turnId "t-2".
  const midTurn = createMidTurnInput();
  midTurn.write("u-joined", { sendId: "s-joined", userText: "also do B", attachments: [] }, () => true);
  h.runTurn(
    "t-2",
    [
      {
        type: "result",
        subtype: "success",
        user_message_uuid: "u-initial",
        usage: { input_tokens: 40, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
        modelUsage: {
          opus: { inputTokens: 140, outputTokens: 70, cacheReadInputTokens: 1_500, cacheCreationInputTokens: 300, costUSD: 0.03, contextWindow: 1_000_000 },
        },
        total_cost_usd: 0.03,
      },
      {
        type: "user",
        uuid: "u-joined",
        message: { role: "user", content: "also do B" },
      },
      {
        type: "result",
        subtype: "success",
        user_message_uuid: "u-joined",
        usage: { input_tokens: 60, output_tokens: 30, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 },
        modelUsage: {
          opus: { inputTokens: 200, outputTokens: 100, cacheReadInputTokens: 2_300, cacheCreationInputTokens: 350, costUSD: 0.05, contextWindow: 1_000_000 },
        },
        total_cost_usd: 0.05,
      },
    ],
    { expectedUserUuid: "u-initial", midTurn },
  );

  const accumulated = accumulateRuntimeTurns(h.usageFrames());
  assert.equal(accumulated.input_tokens, 200 + 2_300 + 350);
  assert.equal(accumulated.output_tokens, 100);
  assert.equal(accumulated.cache_read_tokens, 2_300);
  assert.equal(accumulated.cache_write_tokens, 350);
  assert.equal(accumulated.cost_micros, 50_000);
}

// 3. Process restart with restored counters vs fresh zeroed counters (both smaller and larger than previous).
{
  // 3a. Restored counters after idle-TTL restart: cumulative advances monotonically, zero double-count.
  let state = advanceSessionUsage(null, {
    usage: { input_tokens: 500, output_tokens: 200, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2_000 },
    modelUsage: { opus: { inputTokens: 500, outputTokens: 200, cacheReadInputTokens: 10_000, cacheCreationInputTokens: 2_000, costUSD: 0.10 } },
    totalCostUsd: 0.10,
  })!;
  const afterRestoredRestart = advanceSessionUsage(state.nextState, {
    usage: { input_tokens: 300, output_tokens: 150, cache_read_input_tokens: 12_000, cache_creation_input_tokens: 500 },
    modelUsage: { opus: { inputTokens: 800, outputTokens: 350, cacheReadInputTokens: 22_000, cacheCreationInputTokens: 2_500, costUSD: 0.18 } },
    totalCostUsd: 0.18,
  })!;
  assert.equal(afterRestoredRestart.turnDelta.output_tokens, 150);
  assert.equal(afterRestoredRestart.turnDelta.cache_read_tokens, 12_000);
  assert.equal(afterRestoredRestart.turnDelta.cost_micros, 80_000);
  assert.equal(afterRestoredRestart.sessionTotals.output_tokens, 350);
  assert.equal(afterRestoredRestart.sessionTotals.cost_micros, 180_000);

  // 3b. Fresh process starting from 0 where new turn < previous cumulative -> detected as reset.
  const afterSmallReset = advanceSessionUsage(afterRestoredRestart.nextState, {
    usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 300 },
    modelUsage: { opus: { inputTokens: 100, outputTokens: 40, cacheReadInputTokens: 5_000, cacheCreationInputTokens: 300, costUSD: 0.03 } },
    totalCostUsd: 0.03,
  })!;
  assert.equal(afterSmallReset.turnDelta.output_tokens, 40);
  assert.equal(afterSmallReset.turnDelta.cost_micros, 30_000);
  assert.equal(afterSmallReset.sessionTotals.output_tokens, 390);
  assert.equal(afterSmallReset.sessionTotals.cost_micros, 210_000);

  // 3c. Fresh process starting from 0 where new turn > previous cumulative -> floor check catches reset without undercounting!
  const tinyTurn1 = advanceSessionUsage(null, {
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
    modelUsage: { opus: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 50, costUSD: 0.001 } },
    totalCostUsd: 0.001,
  })!;
  const biggerTurnAfterReset = advanceSessionUsage(tinyTurn1.nextState, {
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 500 },
    modelUsage: { opus: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 2_000, cacheCreationInputTokens: 500, costUSD: 0.02 } },
    totalCostUsd: 0.02,
  })!;
  assert.equal(biggerTurnAfterReset.turnDelta.output_tokens, 50, "does not subtract Turn 1 when floor proves counter reset");
  assert.equal(biggerTurnAfterReset.turnDelta.cost_micros, 20_000);
  assert.equal(biggerTurnAfterReset.sessionTotals.output_tokens, 55);
  assert.equal(biggerTurnAfterReset.sessionTotals.cost_micros, 21_000);
}

// 4. Auto-compaction + multi-model subagent + subsequent /cost command (0 delta).
{
  const h = makeHarness();
  h.runTurn("t-1", [
    {
      type: "assistant",
      message: { id: "m-1", model: "claude-opus-5-5", usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 600_000, cache_creation_input_tokens: 40_000 }, content: [] },
    },
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 600_000, cache_creation_input_tokens: 40_000 },
      modelUsage: {
        "claude-opus-5-5": { inputTokens: 1_000, outputTokens: 500, cacheReadInputTokens: 600_000, cacheCreationInputTokens: 40_000, costUSD: 1.20, contextWindow: 1_000_000 },
      },
      total_cost_usd: 1.20,
    },
  ]);

  // Turn 2 triggers auto-compaction (context drops to 18K) and also runs a Haiku subagent.
  h.runTurn("t-2", [
    { type: "system", subtype: "compact_boundary", uuid: "cmp-1", compact_metadata: { post_tokens: 18_000 } },
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 400, output_tokens: 300, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 18_000 },
      modelUsage: {
        "claude-opus-5-5": { inputTokens: 1_600, outputTokens: 1_000, cacheReadInputTokens: 650_000, cacheCreationInputTokens: 58_000, costUSD: 1.55, contextWindow: 1_000_000 },
        "claude-haiku-4-5": { inputTokens: 5_000, outputTokens: 800, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01, contextWindow: 200_000 },
      },
      total_cost_usd: 1.56,
    },
  ]);

  // Turn 3 runs /cost (no model call, cumulative modelUsage unchanged).
  h.runTurn("t-3", [
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        "claude-opus-5-5": { inputTokens: 1_600, outputTokens: 1_000, cacheReadInputTokens: 650_000, cacheCreationInputTokens: 58_000, costUSD: 1.55, contextWindow: 1_000_000 },
        "claude-haiku-4-5": { inputTokens: 5_000, outputTokens: 800, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01, contextWindow: 200_000 },
      },
      total_cost_usd: 1.56,
    },
  ]);

  const emitted = h.usageFrames();
  assert.equal(emitted[2].usage.input_tokens, 0, "/cost emits 0 input delta");
  assert.equal(emitted[2].usage.output_tokens, 0, "/cost emits 0 output delta");
  assert.equal(emitted[2].usage.cost_micros, 0, "/cost emits 0 cost delta");

  const accumulated = accumulateRuntimeTurns(emitted);
  assert.equal(accumulated.input_tokens, 1_600 + 5_000 + 650_000 + 58_000);
  assert.equal(accumulated.output_tokens, 1_800);
  assert.equal(accumulated.cache_read_tokens, 650_000);
  assert.equal(accumulated.cache_write_tokens, 58_000);
  assert.equal(accumulated.cost_micros, 1_560_000);
  assert.equal(h.contextFrames().at(-1)?.used_tokens, 18_000, "context stayed at post-compaction size");
}

// 5. Fallback when modelUsage is absent: msg.usage is already per-turn, while total_cost_usd is cumulative.
{
  const t1 = advanceSessionUsage(null, {
    modelUsage: undefined,
    usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    totalCostUsd: 0.01,
  })!;
  const t2 = advanceSessionUsage(t1.nextState, {
    modelUsage: undefined,
    usage: { input_tokens: 80, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    totalCostUsd: 0.025,
  })!;
  assert.equal(t2.turnDelta.input_tokens, 80);
  assert.equal(t2.turnDelta.output_tokens, 30);
  assert.equal(t2.turnDelta.cost_micros, 15_000);
  assert.equal(t2.sessionTotals.input_tokens, 200);
  assert.equal(t2.sessionTotals.output_tokens, 70);
  assert.equal(t2.sessionTotals.cost_micros, 25_000);
}

// 6. Persisted session resume / SDK host respawn without baseline: never emit restored history as one turn's delta.
{
  const h = makeHarness({ persisted: true });
  // Turn 51 (first turn after session/resume or host respawn): Claude CLI restores 50 prior turns into modelUsage + total_cost_usd.
  h.runTurn("t-51", [
    {
      type: "assistant",
      message: {
        id: "m-51",
        model: "claude-opus-5-5",
        usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 20_000 },
        content: [],
      },
    },
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 20_000 },
      modelUsage: {
        "claude-opus-5-5": {
          inputTokens: 51_000,
          outputTokens: 80_500,
          cacheReadInputTokens: 20_400_000,
          cacheCreationInputTokens: 1_020_000,
          costUSD: 25.45,
          contextWindow: 1_000_000,
        },
      },
      total_cost_usd: 25.45,
    },
  ]);

  // Turn 52 (baseline now anchored): emits exact incremental delta including subagent + cost.
  h.runTurn("t-52", [
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1_200, output_tokens: 700, cache_read_input_tokens: 450_000, cache_creation_input_tokens: 10_000 },
      modelUsage: {
        "claude-opus-5-5": {
          inputTokens: 52_200,
          outputTokens: 81_200,
          cacheReadInputTokens: 20_850_000,
          cacheCreationInputTokens: 1_030_000,
          costUSD: 25.95,
          contextWindow: 1_000_000,
        },
      },
      total_cost_usd: 25.95,
    },
  ]);

  const emitted = h.usageFrames();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].usage.input_tokens, 1_000 + 400_000 + 20_000, "first resumed turn emits only msg.usage floor, never 20.4M restored history");
  assert.equal(emitted[0].usage.output_tokens, 500);
  assert.equal(emitted[0].usage.cost_micros, undefined, "first resumed turn omits historical total_cost_usd from turn delta");
  assert.equal(emitted[0].totalCostUsd, null);
  assert.equal(h.contextFrames().find((c) => c.cost_micros !== undefined)?.cost_micros, 25_450_000, "context/updated still carries restored cumulative session cost");

  assert.equal(emitted[1].usage.input_tokens, 1_200 + 450_000 + 10_000);
  assert.equal(emitted[1].usage.output_tokens, 700);
  assert.equal(emitted[1].usage.cost_micros, 500_000, "second resumed turn emits exact $0.50 cost delta");
  assert.equal(h.contextFrames().at(-1)?.cost_micros, 25_950_000);
}

// 7. Held mid-turn results without modelUsage: accumulate per-result msg.usage across R1 then R2 (not max(u1, u2)).
{
  const h = makeHarness();
  h.runTurn("t-1", [
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200 },
      total_cost_usd: 0.02,
    },
  ]);

  const midTurn = createMidTurnInput();
  midTurn.write("u-joined", { sendId: "s-joined", userText: "also do B", attachments: [] }, () => true);
  h.runTurn(
    "t-2",
    [
      {
        type: "result",
        subtype: "success",
        user_message_uuid: "u-initial",
        usage: { input_tokens: 80, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
        total_cost_usd: 0.03,
      },
      {
        type: "user",
        uuid: "u-joined",
        message: { role: "user", content: "also do B" },
      },
      {
        type: "result",
        subtype: "success",
        user_message_uuid: "u-joined",
        usage: { input_tokens: 60, output_tokens: 30, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 },
        total_cost_usd: 0.05,
      },
    ],
    { expectedUserUuid: "u-initial", midTurn },
  );

  const emitted = h.usageFrames();
  assert.equal(emitted.length, 3);
  assert.equal(emitted[1].usage.output_tokens, 40, "held R1 emits u1");
  assert.equal(emitted[2].usage.output_tokens, 70, "settling R2 emits u1 + u2 so max(u1, u1+u2) = u1+u2");
  assert.equal(emitted[2].usage.input_tokens, (80 + 500 + 100) + (60 + 400 + 50));
  assert.equal(emitted[2].usage.cost_micros, 30_000, "settling R2 emits combined turn cost delta");

  const accumulated = accumulateRuntimeTurns(emitted);
  assert.equal(accumulated.output_tokens, 50 + 40 + 30);
  assert.equal(accumulated.input_tokens, (100 + 1_000 + 200) + (80 + 500 + 100) + (60 + 400 + 50));
  assert.equal(accumulated.cost_micros, 50_000);
  assert.equal(h.contextFrames().at(-1)?.cost_micros, 50_000);
}

console.log("PASS sdk-host-usage: cumulative-to-delta accounting across turns, restarts, compactions, and held results");
